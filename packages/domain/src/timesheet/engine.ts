// Punches to timesheet days. Pure: the same input always gives the same days, so a locked period
// can be recalculated by its own saved rules. Never guesses a missing punch.
import type {
  BreakRule, DayException, DayInput, DayResult, DayStatus, EmployeeInput, EmployeeResult, Pairing, PunchIn, Rules, Shift, WeekResult,
} from "./types";
import { BLOCKING } from "./types";

/* ---------------- wall-clock arithmetic in seconds (UTC fields only, no zones) ---------------- */

const p2 = (n: number) => String(n).padStart(2, "0");
export const daySec = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 1000;
export const toSec = (t: string) => daySec(t) + (+t.slice(11, 13)) * 3600 + (+t.slice(14, 16)) * 60 + (+(t.slice(17, 19) || 0));
const hm = (s: string) => (+s.slice(0, 2)) * 3600 + (+s.slice(3, 5)) * 60;
export function fmt(sec: number): string {
  const d = new Date(sec * 1000);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
}
export const addDays = (d: string, n: number) => fmt(daySec(d) + n * 86400).slice(0, 10);
const dow = (d: string) => new Date(daySec(d) * 1000).getUTCDay();
const mins = (sec: number) => Math.floor(Math.max(0, sec) / 60);

/* ---------------- slots: one per shift worked on a day, or one per day without a shift ---------------- */

interface Slot {
  day: number;                  // index into the expanded day list
  shift: Shift | null;
  start: number; end: number;   // nominal
  before: number; after: number;
  lo: number; hi: number;       // window [lo, hi)
  punches: PunchIn[];
  outside: PunchIn[];
  tie: boolean;
}

function nominal(date: string, shift: Shift | null, rules: Rules) {
  if (!shift) {
    const start = daySec(date) + hm(rules.dayChangeTime);
    return { start, end: start + 86400, before: 0, after: 0 };
  }
  const start = daySec(date) + hm(shift.start);
  let end = daySec(date) + hm(shift.end);
  if (shift.crossesMidnight || end <= start) end += 86400;
  return { start, end, before: shift.earlyWindowMinutes * 60, after: shift.lateWindowMinutes * 60 };
}

function buildSlots(days: DayInput[], punches: { p: PunchIn; s: number }[]): Slot[] {
  const slots: Slot[] = [];
  days.forEach((d, i) => {
    const plan = d.plan;
    if (plan.kind === "none" || (plan.kind === "fixed" && plan.shifts.length === 0) || (plan.kind === "auto" && plan.candidates.length === 0)) {
      slots.push({ day: i, shift: null, ...nominal(d.date, null, d.rules), lo: 0, hi: 0, punches: [], outside: [], tie: false });
      return;
    }
    if (plan.kind === "fixed") {
      const ordered = [...plan.shifts].sort((a, b) => nominal(d.date, a, d.rules).start - nominal(d.date, b, d.rules).start);
      for (const sh of ordered) slots.push({ day: i, shift: sh, ...nominal(d.date, sh, d.rules), lo: 0, hi: 0, punches: [], outside: [], tie: false });
      return;
    }
    // auto: the candidate whose start is nearest the first punch of the day. Punches in the first half of the
    // previous shift's late window are its out-punches, not this day's first punch.
    const prev = slots.length ? slots[slots.length - 1]! : null;
    const searchFrom = prev ? prev.end + prev.after / 2 : -Infinity;
    const cands = plan.candidates.map((c) => ({ c, n: nominal(d.date, c, d.rules) }));
    const lo = Math.min(...cands.map((x) => x.n.start - x.n.before));
    const hi = Math.max(...cands.map((x) => x.n.end + x.n.after));
    const first = punches.find((x) => x.s >= Math.max(lo, searchFrom) && x.s < hi);
    // no punch: keep the previous day's shift when it is a candidate, so an empty day does not take a neighbour's punches
    let pick = (prev?.shift && cands.find((x) => x.c.id === prev.shift!.id)) || cands[0]!, tie = false;
    if (first) {
      const ranked = cands.map((x) => ({ ...x, dist: Math.abs(first.s - x.n.start) })).sort((a, b) => a.dist - b.dist || a.n.start - b.n.start);
      pick = ranked[0]!;
      tie = ranked.length > 1 && ranked[1]!.dist === ranked[0]!.dist;
    }
    slots.push({ day: i, shift: pick.c, ...pick.n, lo: 0, hi: 0, punches: [], outside: [], tie });
  });
  // windows: shift window, cut halfway where two neighbouring windows overlap
  slots.forEach((s, i) => {
    s.lo = s.start - s.before;
    s.hi = s.end + s.after;
    const prev = slots[i - 1], next = slots[i + 1];
    if (prev && prev.end + prev.after > s.lo) s.lo = Math.max(s.lo, Math.floor((prev.end + s.start) / 2));
    if (next && s.hi > next.start - next.before) s.hi = Math.min(s.hi, Math.floor((s.end + next.start) / 2));
  });
  // each punch to the slot whose window holds it. A punch between windows belongs to the work day the
  // day-change time gives it (a 22:05 punch after a 06:00-14:00 shift is the same day's), flagged for HR.
  for (const x of punches) {
    const inside = slots.find((s) => x.s >= s.lo && x.s < s.hi);
    if (inside) { inside.punches.push(x.p); continue; }
    if (!slots.length || x.s < slots[0]!.lo || x.s >= slots[slots.length - 1]!.hi) continue; // outside the days we look at
    const rules = days[0]!.rules;
    const workDay = fmt(x.s - hm(rules.dayChangeTime)).slice(0, 10);
    const sameDay = slots.filter((s) => days[s.day]!.date === workDay);
    let best: Slot | undefined = sameDay[sameDay.length - 1];
    if (!best) {
      let dist = Infinity;
      for (const s of slots) { const d = x.s < s.lo ? s.lo - x.s : x.s - s.hi; if (d >= 0 && d < dist) { dist = d; best = s; } }
    }
    best!.punches.push(x.p);
    best!.outside.push(x.p);
  }
  return slots;
}

/* ---------------- one slot ---------------- */

interface SlotResult {
  shift: Shift | null;
  punches: PunchIn[];
  repeats: number;
  first: number | null; last: number | null;
  worked: number; breakTaken: number; payable: number; scheduled: number;
  late: number; early: number;
  missing: boolean;
  exceptions: DayException[];
  full: number; half: number; // thresholds, seconds
}

function dedupe(ps: PunchIn[], gapMin: number) {
  const sorted = [...ps].sort((a, b) => toSec(a.at) - toSec(b.at));
  const kept: PunchIn[] = [];
  let repeats = 0;
  for (const p of sorted) {
    const last = kept[kept.length - 1];
    if (last && !p.added && !last.added && toSec(p.at) - toSec(last.at) < gapMin * 60) { repeats++; continue; }
    kept.push(p);
  }
  return { kept, repeats };
}

function pairingOf(ps: PunchIn[]): Pairing | "mixed" {
  const set = new Set(ps.filter((p) => !p.added).map((p) => p.pairing));
  if (set.size === 0) return ps[0]?.pairing ?? "first_last";
  return set.size === 1 ? [...set][0]! : "mixed";
}

/** Intervals worked, or null when a punch is missing. */
function intervals(ps: PunchIn[], method: Pairing): { iv: [number, number][]; missing: boolean; mismatch: boolean } {
  const t = ps.map((p) => toSec(p.at));
  if (method === "first_last") return t.length < 2 ? { iv: [], missing: true, mismatch: false } : { iv: [[t[0]!, t[t.length - 1]!]], missing: false, mismatch: false };
  if (method === "alternate") {
    if (t.length % 2 === 1) return { iv: [], missing: true, mismatch: false };
    const iv: [number, number][] = [];
    for (let i = 0; i < t.length; i += 2) iv.push([t[i]!, t[i + 1]!]);
    return { iv, missing: false, mismatch: false };
  }
  // direction: in, out, in, out ... anything else is a mismatch
  const iv: [number, number][] = [];
  let open: number | null = null, mismatch = false;
  ps.forEach((p, i) => {
    const d = p.direction;
    if (d === "in") { if (open !== null) mismatch = true; open = t[i]!; }
    else if (d === "out") { if (open === null) mismatch = true; else { iv.push([open, t[i]!]); open = null; } }
    else mismatch = true;
  });
  if (mismatch) return { iv: [], missing: false, mismatch: true };
  return { iv, missing: open !== null, mismatch: false };
}

function breakWindow(b: BreakRule, date: string, shift: Shift): [number, number] | null {
  if (b.kind !== "fixed" || !b.start || !b.end) return null;
  const shiftStart = daySec(date) + hm(shift.start);
  let s = daySec(date) + hm(b.start), e = daySec(date) + hm(b.end);
  if (shift.crossesMidnight && s < shiftStart) { s += 86400; e += 86400; }
  if (e <= s) e += 86400;
  return [s, e];
}
const allowance = (b: BreakRule) => (b.kind === "fixed" && b.start && b.end ? (((hm(b.end) - hm(b.start)) + 86400) % 86400) : (b.minutes ?? 0) * 60);
const overlap = (a: [number, number], b: [number, number]) => Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]));

function evaluate(slot: Slot, date: string, rules: Rules): SlotResult {
  const shift = slot.shift;
  const { kept, repeats } = dedupe(slot.punches, rules.repeatGapMinutes);
  const ex: DayException[] = [];
  const full = (shift ? shift.fullDayMinutes : rules.noShiftFullDayMinutes) * 60;
  const half = (shift ? shift.halfDayMinutes : rules.noShiftHalfDayMinutes) * 60;
  const breaks = shift?.breaks ?? [];
  const scheduled = shift ? (slot.end - slot.start) - breaks.filter((b) => !b.paid).reduce((a, b) => a + allowance(b), 0) : full;
  const base: SlotResult = { shift, punches: kept, repeats, first: null, last: null, worked: 0, breakTaken: 0, payable: 0, scheduled, late: 0, early: 0, missing: false, exceptions: ex, full, half };
  if (!kept.length) return base;
  if (slot.outside.length) ex.push({ code: "punch_outside_shift", detail: { punches: slot.outside.length } });
  if (slot.tie) ex.push({ code: "auto_shift_tie" });

  const t = kept.map((p) => toSec(p.at));
  base.first = t[0]!; base.last = t[t.length - 1]!;
  let method = pairingOf(kept);
  if (method === "mixed") { ex.push({ code: "mixed_pairing" }); return base; }
  const measured = breaks.filter((b) => b.mode === "measured");
  if (measured.length && method === "first_last") { ex.push({ code: "break_needs_alternate" }); return base; }

  const { iv, missing, mismatch } = intervals(kept, method);
  if (mismatch) { ex.push({ code: "direction_mismatch" }); return base; }
  if (missing) { base.missing = true; return base; }

  const span = base.last - base.first;
  const worked = iv.reduce((a, [s, e]) => a + (e - s), 0);
  let credit = 0, debit = 0, taken = 0;

  // measured breaks: each gap between worked intervals goes to the fixed break it overlaps most, else to an allowance break
  if (measured.length) {
    const gaps: [number, number][] = [];
    for (let i = 1; i < iv.length; i++) gaps.push([iv[i - 1]![1], iv[i]![0]]);
    const takenBy = new Map<BreakRule, number>(measured.map((b) => [b, 0]));
    const allowanceBreaks = measured.filter((b) => b.kind === "allowance");
    let nextAllowance = 0;
    for (const g of gaps) {
      let best: BreakRule | null = null, most = 0;
      for (const b of measured) { const w = breakWindow(b, date, shift!); if (w) { const o = overlap(g, w); if (o > most) { most = o; best = b; } } }
      if (!best && allowanceBreaks.length) best = allowanceBreaks[Math.min(nextAllowance++, allowanceBreaks.length - 1)]!;
      if (best) takenBy.set(best, takenBy.get(best)! + (g[1] - g[0]));
      // a gap no break claims is simply time not worked
    }
    for (const [b, tk] of takenBy) {
      const a = allowance(b);
      let over = tk - a;
      if (over <= b.graceMinutes * 60) over = 0;
      taken += tk;
      if (b.paid) credit += Math.min(tk, a);
      if (over > 0) {
        if (b.extra === "ignore") credit += over;        // the extra time is not held against the employee
        if (b.extra === "exception") ex.push({ code: "long_break", detail: { break: b.name, minutes: mins(tk) } });
        // "deduct": the gap is already not worked time
      }
    }
  }
  // automatic breaks: deducted when the span reaches afterMinutes; with measured pairing, gaps already taken count towards it
  const gapsTaken = Math.max(0, span - worked);
  for (const b of breaks.filter((x) => x.mode === "auto")) {
    if (span < (b.afterMinutes ?? 0) * 60) continue;
    const w = breakWindow(b, date, shift!);
    let d = w ? overlap([base.first, base.last], w) : allowance(b);
    if (method !== "first_last") d = Math.max(0, d - gapsTaken);
    taken += method === "first_last" ? d : Math.max(d, 0);
    if (!b.paid) debit += d;
  }
  if (method !== "first_last" && !measured.length) taken += gapsTaken;

  base.worked = worked;
  base.breakTaken = taken;
  base.payable = Math.max(0, worked + credit - debit);
  if (span > rules.longDayMinutes * 60) ex.push({ code: "long_day", detail: { minutes: mins(span) } });
  if (shift) {
    if (base.first > slot.start + shift.graceLateMinutes * 60) base.late = base.first - slot.start;
    if (base.last < slot.end - shift.graceEarlyMinutes * 60) base.early = slot.end - base.last;
  }
  return base;
}

/* ---------------- days ---------------- */

const roundOt = (sec: number, o: Rules["overtime"]) => {
  const m = mins(sec);
  if (m < o.minMinutes) return 0;
  const unit = Math.max(1, o.roundingMinutes);
  return Math.floor(m / unit) * unit;
};

function emptyDay(date: string): DayResult {
  return {
    date, status: "absent", dayValue: 0, leaveValue: 0, leavePaid: null, shiftIds: [], firstIn: null, lastOut: null, punches: [], repeatsIgnored: 0,
    workedMinutes: 0, breakMinutes: 0, payableMinutes: 0, lateMinutes: 0, earlyMinutes: 0, otMinutes: 0, otApprovedMinutes: null, otKind: null,
    holiday: null, weeklyOff: false, exceptions: [], overridden: false,
  };
}

export function calculate(input: EmployeeInput): EmployeeResult {
  if (!input.days.length) return { employeeId: input.employeeId, days: [], weeks: [] };
  // one context day each side so night shifts and early punches land on the right day
  const first = input.days[0]!, last = input.days[input.days.length - 1]!;
  const days: DayInput[] = [input.before ?? { ...first, date: addDays(first.date, -1), override: null }, ...input.days, input.after ?? { ...last, date: addDays(last.date, 1), override: null }];
  // a shift chosen by HR for one day replaces the plan
  const punches = input.punches.map((p) => ({ p, s: toSec(p.at) })).sort((a, b) => a.s - b.s);
  const slots = buildSlots(days, punches);

  const out: DayResult[] = [];
  for (let i = 1; i < days.length - 1; i++) {
    const d = days[i]!, rules = d.rules;
    const r = emptyDay(d.date);
    const mine = slots.filter((s) => s.day === i);
    const results = mine.map((s) => evaluate(s, d.date, rules));
    const hasPunches = results.some((x) => x.punches.length);
    const allPunches = results.flatMap((x) => x.punches).sort((a, b) => toSec(a.at) - toSec(b.at));
    r.shiftIds = results.filter((x) => x.shift).map((x) => x.shift!.id);
    r.punches = allPunches.map((p) => p.at);
    r.repeatsIgnored = results.reduce((a, x) => a + x.repeats, 0);
    r.firstIn = allPunches.length ? allPunches[0]!.at : null;
    r.lastOut = allPunches.length > 1 ? allPunches[allPunches.length - 1]!.at : null;
    r.exceptions = results.flatMap((x) => x.exceptions);
    r.workedMinutes = results.reduce((a, x) => a + mins(x.worked), 0);
    r.breakMinutes = results.reduce((a, x) => a + mins(x.breakTaken), 0);
    r.payableMinutes = results.reduce((a, x) => a + mins(x.payable), 0);
    r.lateMinutes = results.reduce((a, x) => a + mins(x.late), 0);
    r.earlyMinutes = results.reduce((a, x) => a + mins(x.early), 0);
    r.holiday = d.holiday?.name ?? null;
    r.weeklyOff = rules.weeklyOffDays.includes(dow(d.date));
    const windowEnd = Math.max(...mine.map((s) => s.hi));
    const complete = d.completeUntil !== null && toSec(d.completeUntil) >= windowEnd;
    const missing = results.some((x) => x.missing);

    // 1. not employed
    if ((input.joinedOn && d.date < input.joinedOn) || (input.leftOn && d.date > input.leftOn)) {
      r.status = "not_employed";
      r.exceptions = hasPunches && input.leftOn && d.date > input.leftOn ? [{ code: "punch_after_leaving" }] : [];
      r.workedMinutes = r.payableMinutes = r.lateMinutes = r.earlyMinutes = r.breakMinutes = 0;
      out.push(r); continue;
    }
    // 2. data not complete yet: never "absent". A full day's leave needs no punches, so it is not held up.
    if (!complete && (!hasPunches || missing) && !(d.leave && !d.leave.half && !hasPunches)) {
      r.status = "waiting";
      r.exceptions = r.exceptions.filter((e) => e.code !== "missing_punch");
      out.push(finish(r, d)); continue;
    }
    if (missing) {
      if (rules.missingPunch === "exception") r.exceptions.push({ code: "missing_punch" });
      else { r.status = rules.missingPunch === "half_day" ? "half_day" : "absent"; r.dayValue = rules.missingPunch === "half_day" ? 0.5 : 0; }
      r.workedMinutes = r.payableMinutes = r.breakMinutes = r.lateMinutes = r.earlyMinutes = 0;
    }
    // 3. holiday and weekly off
    const offKind = d.holiday ? "holiday" : r.weeklyOff ? "off" : null;
    const offRule = d.holiday ? rules.holidayWork : rules.offDayWork;
    if (offKind && (!hasPunches || offRule === "overtime")) {
      r.status = d.holiday ? "holiday" : "weekly_off";
      if (hasPunches && !missing) { r.otMinutes = roundOt(r.payableMinutes * 60, rules.overtime); r.otKind = offKind; }
      r.lateMinutes = r.earlyMinutes = 0;
      out.push(finish(r, d)); continue;
    }
    // 4. leave
    if (d.leave) {
      r.leaveValue = d.leave.half ? 0.5 : 1;
      r.leavePaid = d.leave.paid;
      if (!d.leave.half) {
        r.status = "leave";
        if (hasPunches) r.exceptions.push({ code: "leave_with_punches" });
        out.push(finish(r, d)); continue;
      }
    }
    // 5. a working day
    if (!missing) {
      if (!hasPunches) { r.status = d.leave ? "leave" : "absent"; }
      else {
        const value = results.reduce((a, x) => a + (x.payable >= x.full ? 1 : x.payable >= x.half ? 0.5 : 0), 0);
        r.dayValue = d.leave ? Math.min(0.5, value) : value;
        r.status = d.leave ? "leave" : value >= results.length ? "present" : value > 0 ? "half_day" : "absent";
        const extra = results.reduce((a, x) => a + Math.max(0, x.payable - x.scheduled), 0);
        if (rules.overtime.basis === "daily") { r.otMinutes = roundOt(extra, rules.overtime); r.otKind = r.otMinutes ? (offKind ?? "normal") : null; }
      }
    }
    out.push(finish(r, d));
  }

  // weekly overtime: payable minutes on working days beyond the weekly threshold
  const weeks: WeekResult[] = [];
  for (const r of out) {
    const rules = input.days.find((d) => d.date === r.date)!.rules;
    const back = (dow(r.date) - (rules.weekStart % 7) + 7) % 7;
    const from = addDays(r.date, -back);
    let w = weeks.find((x) => x.from === from);
    if (!w) { w = { from, to: addDays(from, 6), payableMinutes: 0, otMinutes: 0 }; weeks.push(w); }
    if (r.otKind !== "off" && r.otKind !== "holiday") w.payableMinutes += r.status === "not_employed" ? 0 : r.payableMinutes;
  }
  for (const w of weeks) {
    const rules = input.days.find((d) => d.date >= w.from && d.date <= w.to)!.rules;
    if (rules.overtime.basis === "weekly") w.otMinutes = roundOt((w.payableMinutes - rules.overtime.weeklyThresholdMinutes) * 60, rules.overtime);
  }
  return { employeeId: input.employeeId, days: out, weeks };
}

/** HR's decisions for the day, then whether the day can be counted. */
function finish(r: DayResult, d: DayInput): DayResult {
  const o = d.override, limit = d.rules.overtime.maxDailyMinutes;
  const over = !!limit && r.otMinutes > limit && !o?.acceptExceptions && o?.otApprovedMinutes === undefined;
  if (over) r.exceptions.push({ code: "ot_over_limit", detail: { minutes: r.otMinutes, limit: limit! } });
  if (o?.acceptExceptions) r.exceptions = r.exceptions.filter((e) => BLOCKING.includes(e.code));
  if (o?.status) {
    r.status = o.status; r.dayValue = o.status === "present" ? 1 : o.status === "half_day" ? 0.5 : 0;
    r.exceptions = []; r.overridden = true;
  }
  if (r.exceptions.some((e) => BLOCKING.includes(e.code)) && r.status !== "not_employed") { r.status = "exception"; r.dayValue = 0; }
  if (r.otMinutes > 0) r.otApprovedMinutes = o?.otApprovedMinutes ?? (d.rules.overtime.requireApproval || over ? null : r.otMinutes);
  r.overridden = r.overridden || !!(o && (o.status || o.acceptExceptions || o.otApprovedMinutes !== undefined));
  return r;
}

export type { DayStatus };

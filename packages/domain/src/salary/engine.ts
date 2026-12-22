// Approved timesheet + salary terms -> payslip. Pure and exact: the same input always gives the same paisa,
// so a saved input explains a payslip for ever and re-prices a late punch by the rules of its own period.
import { FormulaError, Num, evaluate, namesIn, parseFormula, sum, type Ast } from "@tims/formula";
import { addDays, daySec } from "../timesheet/engine";
import type { DayResult } from "../timesheet/types";
import type {
  AdvanceDue, Component, LateChange, OneOff, PayLine, PayslipResult, Rounding, SalaryInput, SalaryIssue, SalaryTerms, Structure, Working,
} from "./types";

/** Figures that grow with attendance. They are zero for a stretch with no attendance. */
export const TIME_VARIABLES = [
  "paid_days", "present_days", "absent_days", "leave_days", "unpaid_leave_days", "weekly_off_days", "holiday_days", "employed_days",
  "worked_hours", "payable_hours", "regular_hours", "break_minutes", "late_minutes", "late_days", "early_minutes",
  "ot_hours", "ot_normal_hours", "ot_off_hours", "ot_holiday_hours", "piece_amount",
] as const;
/** Rates and calendar figures. `value` is the component's own number. */
export const FIXED_VARIABLES = [
  "salary", "daily_rate", "hourly_rate", "period_days", "month_days", "basis_days", "hours_per_day",
  "ot_rate_normal", "ot_rate_off", "ot_rate_holiday", "value",
] as const;
export const SALARY_VARIABLES: readonly string[] = [...TIME_VARIABLES, ...FIXED_VARIABLES];
const TIME = new Set<string>(TIME_VARIABLES);

const minutes = (m: number) => Num.frac(BigInt(m), 60n);
/** Day values are whole or half days, so doubling makes them whole numbers. */
const halves = (d: number) => Num.frac(BigInt(Math.round(d * 2)), 2n);
const daysBetween = (a: string, b: string) => Math.round((daySec(b) - daySec(a)) / 86400) + 1;
const monthLength = (d: string) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7), 0)).getUTCDate();

interface Segment { from: string; to: string; terms: SalaryTerms; days: DayResult[]; month: string }

/** The period cut wherever the salary changes, and at a month end when a day's pay depends on the month. */
function segments(input: SalaryInput, days: DayResult[]): Segment[] {
  const terms = [...input.terms].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1));
  const out: Segment[] = [];
  for (const d of days) {
    const t = terms.filter((x) => x.effectiveFrom <= d.date).at(-1);
    if (!t || d.status === "not_employed") continue;
    const month = input.frequency === "monthly" ? "period" : d.date.slice(0, 7);
    const last = out.at(-1);
    if (last && last.terms === t && last.month === month) { last.days.push(d); last.to = d.date; }
    else out.push({ from: d.date, to: d.date, terms: t, days: [d], month });
  }
  // a month end matters only when some rate or formula depends on the length of the month
  const merged: Segment[] = [];
  for (const s of out) {
    const last = merged.at(-1);
    if (last && last.terms === s.terms && !monthMatters(s.terms)) { last.days.push(...s.days); last.to = s.to; last.month = s.month; }
    else merged.push(s);
  }
  return merged;
}

function monthMatters(t: SalaryTerms): boolean {
  if (t.type === "monthly" && t.structure.dayBasis !== "fixed") return true;
  return t.structure.components.some((c) => /\b(month_days|basis_days)\b/i.test(c.formula));
}

function dayFacts(days: DayResult[], s: Structure): Map<string, Num> {
  const v = new Map<string, Num>(TIME_VARIABLES.map((k) => [k, Num.ZERO]));
  const add = (k: (typeof TIME_VARIABLES)[number], n: Num) => v.set(k, v.get(k)!.add(n));
  for (const d of days) {
    if (d.status === "not_employed") continue;
    add("employed_days", Num.ONE);
    const present = halves(d.dayValue), leave = halves(d.leaveValue);
    add("present_days", present);
    add("leave_days", leave);
    if (d.leaveValue && !d.leavePaid) add("unpaid_leave_days", leave);
    let paid = present.add(d.leavePaid ? leave : Num.ZERO);
    if (d.holiday) { add("holiday_days", Num.ONE); if (s.paidHoliday) paid = paid.add(Num.ONE); }
    else if (d.weeklyOff) { add("weekly_off_days", Num.ONE); if (s.paidWeeklyOff) paid = paid.add(Num.ONE); }
    else {
      const away = Num.ONE.sub(present).sub(leave);
      if (d.status !== "waiting" && !away.isNegative()) add("absent_days", away);
    }
    add("paid_days", paid);
    add("worked_hours", minutes(d.workedMinutes));
    add("payable_hours", minutes(d.payableMinutes));
    add("regular_hours", minutes(d.payableMinutes - d.otMinutes)); // overtime HR has not approved is not paid as ordinary time either
    add("break_minutes", Num.of(d.breakMinutes));
    add("late_minutes", Num.of(d.lateMinutes));
    if (d.lateMinutes > 0) add("late_days", Num.ONE);
    add("early_minutes", Num.of(d.earlyMinutes));
    const ot = minutes(d.otApprovedMinutes ?? 0);
    add("ot_hours", ot);
    add(d.otKind === "off" ? "ot_off_hours" : d.otKind === "holiday" ? "ot_holiday_hours" : "ot_normal_hours", ot);
  }
  return v;
}

function rates(input: SalaryInput, seg: Segment): Map<string, Num> {
  const { terms: t } = seg, s = t.structure;
  const periodDays = daysBetween(input.from, input.to);
  const monthDays = input.frequency === "monthly" ? periodDays : monthLength(seg.from);
  const basis = s.dayBasis === "fixed" ? Num.of(s.fixedDays)
    : s.dayBasis === "working" ? Num.of(input.workingDays[seg.month] ?? 0) : Num.of(monthDays);
  const hours = Num.of(s.hoursPerDay), amount = t.type === "piece" ? Num.ZERO : Num.of(t.amount);
  const div = (a: Num, b: Num) => (b.isZero() ? Num.ZERO : a.div(b));
  const daily = t.type === "monthly" ? div(amount, basis) : t.type === "hourly" ? amount.mul(hours) : amount;
  return new Map<string, Num>([
    ["salary", amount], ["daily_rate", daily], ["hourly_rate", t.type === "hourly" ? amount : div(daily, hours)],
    ["period_days", Num.of(periodDays)], ["month_days", Num.of(monthDays)], ["basis_days", basis], ["hours_per_day", hours],
    ["ot_rate_normal", Num.of(s.otRates.normal)], ["ot_rate_off", Num.of(s.otRates.off)], ["ot_rate_holiday", Num.of(s.otRates.holiday)],
    ...Object.entries(t.fields).map(([k, x]): [string, Num] => [k, Num.of(x)]),
  ]);
}

export function applyRounding(n: Num, r: Rounding): Num {
  return r === "paise" ? n.round(2) : r === "rupee" ? n.round(0) : n.round(0, r === "rupee_up" ? "up" : "down");
}

/** One run's share of a monthly amount. The shares of all runs add up to exactly the whole. */
export function share(total: Num, index: number, count: number, r: Rounding): Num {
  const upTo = (i: number) => (i >= count ? total : applyRounding(total.mul(Num.of(i)).div(Num.of(count)), r));
  return upTo(index).sub(upTo(index - 1));
}

const cache = new Map<string, Ast>();
function parsed(f: string): Ast {
  let a = cache.get(f);
  if (!a) { if (cache.size > 2000) cache.clear(); a = parseFormula(f); cache.set(f, a); }
  return a;
}

/** The component lines only: no one-offs, advances or adjustments. */
export function componentLines(input: SalaryInput): { lines: PayLine[]; issues: SalaryIssue[]; facts: Record<string, string> } {
  const issues: SalaryIssue[] = [];
  const skip = new Set(input.paidElsewhere);
  const days = input.days.filter((d) => d.date >= input.from && d.date <= input.to && !skip.has(d.date));
  const employed = days.filter((d) => d.status !== "not_employed");
  const segs = segments(input, days);
  if (!segs.length) {
    if (employed.length) issues.push({ code: "no_salary" });
    return { lines: [], issues, facts: {} };
  }
  const covered = segs.reduce((n, s) => n + s.days.length, 0);
  if (covered < employed.length) issues.push({ code: "days_without_salary", detail: { days: String(employed.length - covered) } });

  // attendance figures per segment, plus weekly overtime on the day its week ends and the piece amount on the last segment
  const facts = segs.map((s) => dayFacts(s.days, s.terms.structure));
  const bump = (m: Map<string, Num>, k: string, n: Num) => m.set(k, m.get(k)!.add(n));
  for (const w of input.weeks) {
    if (w.otMinutes <= 0) continue;
    const end = w.to > input.to ? input.to : w.to;
    const i = segs.findIndex((s) => end >= s.from && end <= s.to);
    const at = i >= 0 ? i : segs.length - 1;
    const ot = minutes(w.otMinutes);
    bump(facts[at]!, "regular_hours", ot.neg());
    if (input.weeklyOt.needsApproval && !input.weeklyOt.approved) { issues.push({ code: "weekly_ot_unapproved", detail: { from: w.from, hours: ot.toString() } }); continue; }
    bump(facts[at]!, "ot_hours", ot); bump(facts[at]!, "ot_normal_hours", ot);
  }
  if (segs.some((s) => s.terms.type === "piece")) {
    if (input.pieceAmount === null) issues.push({ code: "piece_missing" });
    else bump(facts.at(-1)!, "piece_amount", Num.of(input.pieceAmount));
  }
  const pendingOt = days.filter((d) => d.otMinutes > 0 && d.otApprovedMinutes === null).length;
  if (pendingOt) issues.push({ code: "ot_unapproved", detail: { days: String(pendingOt) } });
  const waiting = days.filter((d) => d.status === "waiting" && !d.weeklyOff && !d.holiday).length;
  if (waiting) issues.push({ code: "waiting_days", detail: { days: String(waiting) } });

  const rate = segs.map((s) => rates(input, s));
  const whole = new Map<string, Num>(TIME_VARIABLES.map((k) => [k, sum(facts.map((f) => f.get(k)!))]));
  const lines: PayLine[] = [];
  const done = new Map<string, Num>();                                // amounts later components may use
  const failed = (c: Component, e: unknown) => {
    if (!(e instanceof FormulaError)) throw e;
    issues.push({ code: "formula_error", detail: { component: c.name, error: e.code, ...(e.token ? { name: e.token } : {}) } });
    done.set(c.code, Num.ZERO);
  };
  const valueOf = (t: SalaryTerms, c: Component) => Num.of(t.values[c.code] ?? c.value ?? "0");
  const work = (from: string, to: string, c: Component, env: Map<string, Num>): { result: Num; working: Working } => {
    const ast = parsed(c.formula), result = evaluate(ast, env);
    const values = Object.fromEntries(namesIn(ast).map((x) => [x.name, env.get(x.name)!.toString()]));
    return { result, working: { from, to, formula: c.formula, values, result: result.fixed(4) } };
  };
  const push = (c: Component, raw: Num, working: Working[]) => {
    let amount = applyRounding(raw, c.rounding);
    const { index, count } = input.run;
    if (input.frequency !== "monthly") {
      if (c.timing === "split") amount = share(amount, index, count, c.rounding);
      else if ((c.timing === "first_run" && index !== 1) || (c.timing === "last_run" && index !== count)) amount = Num.ZERO;
    }
    done.set(c.code, amount);
    lines.push({ kind: "component", code: c.code, name: c.name, type: c.type, amount: amount.fixed(2), show: c.showOnPayslip, working });
  };

  const last = segs.length - 1, lastTerms = segs[last]!.terms;
  const inParts = new Map<string, { raw: Num; working: Working[]; c: Component }>();
  if (segs.length > 1) {
    // Price each stretch at its own rate where the formula follows attendance (nothing worked, nothing paid) and
    // uses only components priced the same way.
    segs.forEach((s, i) => {
      const env = new Map([...rate[i]!, ...facts[i]!]);
      const local = new Set<string>();
      for (const c of s.terms.structure.components) {
        try {
          const names = namesIn(parsed(c.formula)).map((x) => x.name);
          const own = new Set(s.terms.structure.components.map((x) => x.code));
          const follows = names.some((n) => TIME.has(n) || local.has(n)) && names.every((n) => !own.has(n) || local.has(n));
          if (!follows) continue;
          env.set("value", valueOf(s.terms, c));
          const none = new Map([...env].map(([k, v]): [string, Num] => [k, TIME.has(k) || local.has(k) ? Num.ZERO : v]));
          if (!evaluate(parsed(c.formula), none).isZero()) continue;
          const w = work(s.from, s.to, c, env);
          env.set(c.code, w.result); local.add(c.code);
          const p = inParts.get(c.code) ?? { raw: Num.ZERO, working: [], c };
          p.raw = p.raw.add(w.result); p.working.push(w.working); p.c = c;
          inParts.set(c.code, p);
        } catch (e) {
          // reported once below, or here when only an earlier structure has this component
          if (!(e instanceof FormulaError)) throw e;
          if (!lastTerms.structure.components.some((x) => x.code === c.code)) failed(c, e);
        }
      }
    });
    // components that only an earlier structure had
    const now = new Set(lastTerms.structure.components.map((c) => c.code));
    for (const [code, p] of inParts) if (!now.has(code)) push(p.c, p.raw, p.working);
  }

  const env = new Map([...rate[last]!, ...whole]);
  for (const c of lastTerms.structure.components) {
    try {
      const p = inParts.get(c.code);
      if (p && p.working.at(-1)!.from === segs[last]!.from) { push(c, p.raw, p.working); }
      else {
        env.set("value", valueOf(lastTerms, c));
        for (const [k, v] of done) env.set(k, v);
        const w = work(segs[0]!.from, segs[last]!.to, c, env);
        // it follows attendance but could not be priced in parts: the last rate was used for the whole period
        if (segs.length > 1 && namesIn(parsed(c.formula)).some((x) => TIME.has(x.name))) issues.push({ code: "salary_change_check", detail: { component: c.name } });
        push(c, w.result, [w.working]);
      }
    } catch (e) { failed(c, e); }
  }
  const shown = Object.fromEntries([...whole].map(([k, v]) => [k, v.toString()]));
  return { lines, issues, facts: { ...shown, salary: rate[last]!.get("salary")!.toString(), daily_rate: rate[last]!.get("daily_rate")!.toString(), period_days: rate[last]!.get("period_days")!.toString() } };
}

const total = (lines: PayLine[], type: PayLine["type"]) => sum(lines.filter((l) => l.type === type).map((l) => Num.of(l.amount)));

/**
 * What late punches change in a period that is already paid: that period is priced again from its own saved input,
 * one change at a time, and only each difference comes out. `earlier` are changes a previous run already paid.
 */
export function priceLateChanges(saved: SalaryInput, earlier: LateChange[], now: LateChange[]): PayLine[] {
  let cur = earlier.reduce(withChange, saved);
  let before = componentLines(cur).lines;
  const out: PayLine[] = [];
  for (const ch of now) {
    cur = withChange(cur, ch);
    const after = componentLines(cur).lines;
    const net = (ls: PayLine[]) => total(ls, "earning").sub(total(ls, "deduction"));
    const delta = net(after).sub(net(before));
    if (!delta.isZero()) {
      const parts: Working[] = after.flatMap((l) => {
        const b = before.find((x) => x.code === l.code);
        return l.type === "info" || b?.amount === l.amount ? [] : [{ from: ch.originalDay, to: ch.originalDay, formula: l.name,
          values: { before: b?.amount ?? "0.00", after: l.amount }, result: Num.of(l.amount).sub(Num.of(b?.amount ?? "0")).fixed(4) }];
      });
      out.push({ kind: "adjustment", code: ch.originalDay, name: ch.originalDay, type: delta.isNegative() ? "deduction" : "earning",
        amount: (delta.isNegative() ? delta.neg() : delta).fixed(2), show: true, working: parts });
    }
    before = after;
  }
  return out;
}

function withChange(i: SalaryInput, ch: LateChange): SalaryInput {
  return {
    ...i,
    days: ch.day ? i.days.map((d) => (d.date === ch.day!.date ? ch.day! : d)) : i.days,
    weeks: ch.week ? i.weeks.map((w) => (w.from === ch.week!.from ? ch.week! : w)) : i.weeks,
  };
}

/** The whole payslip. */
export function calculatePayslip(input: SalaryInput, extra: { oneOffs?: OneOff[]; advances?: AdvanceDue[]; adjustments?: PayLine[]; issues?: SalaryIssue[] } = {}): PayslipResult {
  const c = componentLines(input);
  const lines = [...c.lines, ...(extra.adjustments ?? [])];
  for (const o of extra.oneOffs ?? []) lines.push({ kind: "one_off", code: o.id, name: o.name, type: o.type, amount: Num.of(o.amount).fixed(2), show: true, working: [], note: o.reason });
  for (const a of extra.advances ?? []) {
    const due = Num.of(a.perRun), left = Num.of(a.balance);
    const take = a.skipped ? Num.ZERO : due.cmp(left) > 0 ? left : due;           // never more than is left
    if (take.cmp(Num.ZERO) > 0) lines.push({ kind: "advance", code: a.id, name: a.name, type: "deduction", amount: take.fixed(2), show: true, working: [],
      note: left.sub(take).fixed(2) });
  }
  const issues = [...c.issues, ...(extra.issues ?? [])];
  const notTaken = stopAtZero(lines);
  if (!notTaken.isZero()) issues.push({ code: "pay_stopped_at_zero", detail: { amount: notTaken.fixed(2) } });
  const gross = total(lines, "earning"), deductions = total(lines, "deduction"), net = gross.sub(deductions);
  // only a formula that gives a negative earning can still do this: a mistake to correct, not a deduction to limit
  if (net.isNegative()) issues.push({ code: "negative_pay", detail: { net: net.fixed(2) } });
  return { lines, gross: gross.fixed(2), deductions: deductions.fixed(2), net: net.fixed(2), facts: c.facts, issues };
}

/**
 * Pay never goes below zero: deductions are cut until they fit the earnings. Advances give way first, because their
 * balance stays and is recovered later; then one-offs, the structure's own deductions and corrections, last line first.
 * What is cut from those is not carried forward. Returns the amount not taken.
 */
function stopAtZero(lines: PayLine[]): Num {
  let over = total(lines, "deduction").sub(total(lines, "earning")), cut = Num.ZERO;
  for (const kind of ["advance", "one_off", "component", "adjustment"] as const) for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!, amount = Num.of(l.amount);
    if (over.cmp(Num.ZERO) <= 0) return cut;
    if (l.kind !== kind || l.type !== "deduction" || amount.cmp(Num.ZERO) <= 0) continue;
    const less = over.cmp(amount) > 0 ? amount : over;
    over = over.sub(less); cut = cut.add(less);
    if (kind === "advance" && less.cmp(amount) === 0) { lines.splice(i, 1); continue; }          // nothing recovered this time
    lines[i] = { ...l, amount: amount.sub(less).fixed(2), reducedFrom: l.amount, ...(kind === "advance" ? { note: Num.of(l.note!).add(less).fixed(2) } : {}) };
  }
  return cut;
}

/** Weeks that a period cuts in two, for employees on weekly overtime. */
export function cutWeeks(input: Pick<SalaryInput, "from" | "to" | "weeks">): string[] {
  return input.weeks.filter((w) => w.from < input.from || addDays(w.from, 6) > input.to).map((w) => w.from);
}

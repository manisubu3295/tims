// Phase 3 pass mark: every case below matches a result worked out by hand. The arithmetic is in the comments.
// Calendar: 2026-11-01 is a Sunday, 2026-11-02 a Monday, 2026-11-30 a Monday.
import { describe, expect, it } from "vitest";
import { calculate, DEFAULT_RULES, type BreakRule, type DayOverride, type DayPlan, type LeaveDay, type Pairing, type Rules, type Shift } from "../src";

const G = (o: Partial<Shift> = {}): Shift => ({
  id: "G", name: "General", start: "09:00", end: "18:00", crossesMidnight: false, graceLateMinutes: 10, graceEarlyMinutes: 10,
  fullDayMinutes: 480, halfDayMinutes: 240, earlyWindowMinutes: 180, lateWindowMinutes: 240, breaks: [], ...o,
});
const NIGHT = (o: Partial<Shift> = {}) => G({ id: "N", name: "Night", start: "22:00", end: "06:00", crossesMidnight: true, ...o });
const MORNING = (o: Partial<Shift> = {}) => G({ id: "M", name: "Morning", start: "06:00", end: "14:00", earlyWindowMinutes: 120, lateWindowMinutes: 120, ...o });
const EVENING = (o: Partial<Shift> = {}) => G({ id: "E", name: "Evening", start: "14:00", end: "22:00", earlyWindowMinutes: 120, lateWindowMinutes: 120, ...o });
const LUNCH_AUTO: BreakRule = { id: "L", name: "Lunch", kind: "fixed", start: "13:00", end: "14:00", paid: false, mode: "auto", afterMinutes: 300, graceMinutes: 0, extra: "ignore" };
const LUNCH_MEASURED = (o: Partial<BreakRule> = {}): BreakRule => ({ id: "LM", name: "Lunch", kind: "fixed", start: "13:00", end: "13:30", paid: false, mode: "measured", graceMinutes: 5, extra: "deduct", ...o });

type P = string | [string, { machine?: string; dir?: "in" | "out"; pairing?: Pairing }];
interface Case {
  from: string; to?: string; plan?: DayPlan | ((date: string) => DayPlan); rules?: Partial<Rules>; punches?: P[];
  completeUntil?: string | null; joinedOn?: string; leftOn?: string;
  holiday?: Record<string, string>; leave?: Record<string, LeaveDay>; override?: Record<string, DayOverride>;
}
function run(c: Case) {
  const dates: string[] = [];
  for (let d = new Date(`${c.from}T00:00:00Z`); d <= new Date(`${c.to ?? c.from}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) dates.push(d.toISOString().slice(0, 10));
  const rules = { ...DEFAULT_RULES, ...c.rules, overtime: { ...DEFAULT_RULES.overtime, ...c.rules?.overtime } };
  const r = calculate({
    employeeId: "e1", joinedOn: c.joinedOn ?? null, leftOn: c.leftOn ?? null,
    days: dates.map((date) => ({
      date, rules, plan: typeof c.plan === "function" ? c.plan(date) : c.plan ?? { kind: "fixed", shifts: [G({ breaks: [LUNCH_AUTO] })] },
      holiday: c.holiday?.[date] ? { name: c.holiday[date]! } : null, leave: c.leave?.[date] ?? null,
      completeUntil: c.completeUntil === undefined ? "2027-01-01 00:00:00" : c.completeUntil, override: c.override?.[date] ?? null,
    })),
    punches: (c.punches ?? []).map((p, i) => {
      const [at, o] = typeof p === "string" ? [p, {}] : p;
      return { id: String(i), at: at.length === 16 ? `${at}:00` : at, machineId: o.machine ?? "A", direction: o.dir ?? null, pairing: o.pairing ?? "first_last" };
    }),
  });
  return { days: r.days, day: (d: string) => r.days.find((x) => x.date === d)!, weeks: r.weeks };
}
const codes = (d: { exceptions: { code: string }[] }) => d.exceptions.map((e) => e.code);

describe("timesheet: hand-worked cases", () => {
  it("normal day (repeat punch ignored, lunch deducted automatically)", () => {
    // 08:55 to 18:05 = 9 h 10 min = 550. Lunch 13:00-14:00 unpaid, automatic after 300 min: -60 => payable 490.
    // Scheduled 540 - 60 = 480; extra 10 < 30 minimum => no overtime. 08:55 is before 09:10 => not late.
    const d = run({ from: "2026-11-02", punches: ["2026-11-02 08:55:00", "2026-11-02 08:55:40", "2026-11-02 18:05:00"] }).day("2026-11-02");
    expect(d).toMatchObject({ status: "present", dayValue: 1, workedMinutes: 550, breakMinutes: 60, payableMinutes: 490, otMinutes: 0, lateMinutes: 0, earlyMinutes: 0, repeatsIgnored: 1,
      firstIn: "2026-11-02 08:55:00", lastOut: "2026-11-02 18:05:00", shiftIds: ["G"] });
    expect(d.exceptions).toEqual([]);
  });

  it("night shift: both punches belong to the day the shift starts", () => {
    // 21:50 to 06:10 next day = 8 h 20 min = 500; full day 480; extra 20 < 30 => no overtime. The next night: no punches => absent.
    const r = run({ from: "2026-11-02", to: "2026-11-03", plan: { kind: "fixed", shifts: [NIGHT()] }, punches: ["2026-11-02 21:50", "2026-11-03 06:10"] });
    expect(r.day("2026-11-02")).toMatchObject({ status: "present", payableMinutes: 500, otMinutes: 0, earlyMinutes: 0, lateMinutes: 0 });
    expect(r.day("2026-11-03")).toMatchObject({ status: "absent", payableMinutes: 0 });
  });

  it("shift crossing midnight with an unpaid break after midnight", () => {
    // 21:58 to 06:03 = 485. Break 02:00-02:30 belongs to the next calendar day of the shift: -30 => payable 455.
    // Scheduled 480 - 30 = 450; extra 5 => no overtime. Full day needs 480 payable => half day (455 >= 240).
    const brk: BreakRule = { ...LUNCH_AUTO, id: "B", name: "Night break", start: "02:00", end: "02:30", afterMinutes: 300 };
    const d = run({ from: "2026-11-02", plan: { kind: "fixed", shifts: [NIGHT({ breaks: [brk] })] }, punches: ["2026-11-02 21:58", "2026-11-03 06:03"] }).day("2026-11-02");
    expect(d).toMatchObject({ workedMinutes: 485, breakMinutes: 30, payableMinutes: 455, status: "half_day", dayValue: 0.5, otMinutes: 0 });
  });

  it("month-end night shift stays on the 30th", () => {
    // 30 Nov 21:55 to 1 Dec 06:02 = 487 payable, on 30 Nov.
    const r = run({ from: "2026-11-30", to: "2026-12-01", plan: { kind: "fixed", shifts: [NIGHT()] }, punches: ["2026-11-30 21:55", "2026-12-01 06:02"] });
    expect(r.day("2026-11-30")).toMatchObject({ status: "present", payableMinutes: 487 });
    expect(r.day("2026-12-01")).toMatchObject({ status: "absent", punches: [] });
  });

  it("missing out-punch: exception by default, never a guessed time; or half day / absent by company choice", () => {
    const p = ["2026-11-02 09:02"];
    expect(run({ from: "2026-11-02", punches: p }).day("2026-11-02")).toMatchObject({ status: "exception", dayValue: 0, payableMinutes: 0, lastOut: null });
    expect(codes(run({ from: "2026-11-02", punches: p }).day("2026-11-02"))).toEqual(["missing_punch"]);
    expect(run({ from: "2026-11-02", punches: p, rules: { missingPunch: "half_day" } }).day("2026-11-02")).toMatchObject({ status: "half_day", dayValue: 0.5, exceptions: [] });
    expect(run({ from: "2026-11-02", punches: p, rules: { missingPunch: "absent" } }).day("2026-11-02")).toMatchObject({ status: "absent", dayValue: 0, exceptions: [] });
  });

  it("double punch with alternate in/out pairing and a measured unpaid lunch", () => {
    // 08:59:30 is within 2 min of 08:58 => ignored. Pairs: 08:58-13:01 = 243, 13:29-18:02 = 273 => worked 516.
    // Lunch taken 28 <= 30 allowed => nothing extra. Payable 516. Scheduled 540 - 30 = 510; extra 6 => no overtime.
    const alt = (t: string): P => [t, { pairing: "alternate" }];
    const d = run({ from: "2026-11-02", plan: { kind: "fixed", shifts: [G({ breaks: [LUNCH_MEASURED()] })] },
      punches: [alt("2026-11-02 08:58:00"), alt("2026-11-02 08:59:30"), alt("2026-11-02 13:01"), alt("2026-11-02 13:29"), alt("2026-11-02 18:02")] }).day("2026-11-02");
    expect(d).toMatchObject({ status: "present", repeatsIgnored: 1, workedMinutes: 516, breakMinutes: 28, payableMinutes: 516, otMinutes: 0 });
  });

  it("employee with no punches is absent once the data is complete", () => {
    expect(run({ from: "2026-11-02" }).day("2026-11-02")).toMatchObject({ status: "absent", dayValue: 0 });
  });

  it("machine with no data for two days: waiting, never absent", () => {
    // Data complete until Monday 23:59:59. Monday's window ends 22:00 => counted. Tuesday and Wednesday => waiting.
    const r = run({ from: "2026-11-02", to: "2026-11-04", completeUntil: "2026-11-02 23:59:59", punches: ["2026-11-02 09:00", "2026-11-02 18:00"] });
    expect(r.days.map((d) => d.status)).toEqual(["present", "waiting", "waiting"]);
    // nothing read yet at all
    expect(run({ from: "2026-11-02", completeUntil: null }).day("2026-11-02").status).toBe("waiting");
  });

  it("two shifts in one day: assigned double shift counts both; unassigned goes to exceptions", () => {
    const p = ["2026-11-02 05:55", "2026-11-02 13:58", "2026-11-02 14:02", "2026-11-02 22:05"];
    // Assigned Morning 06-14 and Evening 14-22: 05:55-13:58 = 483, 14:02-22:05 = 483 => two full shifts, 966 payable.
    const both = run({ from: "2026-11-02", plan: { kind: "fixed", shifts: [MORNING(), EVENING()] }, punches: p }).day("2026-11-02");
    expect(both).toMatchObject({ status: "present", dayValue: 2, payableMinutes: 966, otMinutes: 0, shiftIds: ["M", "E"] });
    // Only Morning assigned, first-and-last pairing: 05:55 to 22:05 = 970 > 16 h => long day, and 22:05 is outside the shift.
    const one = run({ from: "2026-11-02", plan: { kind: "fixed", shifts: [MORNING()] }, punches: p }).day("2026-11-02");
    expect(codes(one).sort()).toEqual(["long_day", "punch_outside_shift"]);
  });

  it("work on a weekly off: all of it is overtime (needs approval)", () => {
    // Sunday 09:00 to 13:10 = 250 (lunch not deducted: under 300). Overtime minimum 30, rounded down to 30 => 240.
    const d = run({ from: "2026-11-01", punches: ["2026-11-01 09:00", "2026-11-01 13:10"] }).day("2026-11-01");
    expect(d).toMatchObject({ status: "weekly_off", weeklyOff: true, payableMinutes: 250, otMinutes: 240, otKind: "off", otApprovedMinutes: null, dayValue: 0 });
    // company choice "extra day": counted as a working day instead (250 >= 240 => half day)
    expect(run({ from: "2026-11-01", rules: { offDayWork: "extra_day" }, punches: ["2026-11-01 09:00", "2026-11-01 13:10"] }).day("2026-11-01"))
      .toMatchObject({ status: "half_day", dayValue: 0.5, weeklyOff: true });
  });

  it("holiday: off without punches; worked hours become holiday overtime", () => {
    const hol = { "2026-11-02": "Test holiday" };
    expect(run({ from: "2026-11-02", holiday: hol }).day("2026-11-02")).toMatchObject({ status: "holiday", holiday: "Test holiday", dayValue: 0 });
    // 09:00 to 18:00 = 540 - lunch 60 = 480 => holiday overtime 480
    expect(run({ from: "2026-11-02", holiday: hol, punches: ["2026-11-02 09:00", "2026-11-02 18:00"] }).day("2026-11-02"))
      .toMatchObject({ status: "holiday", payableMinutes: 480, otMinutes: 480, otKind: "holiday" });
  });

  it("paid leave and unpaid half-day leave", () => {
    const r = run({ from: "2026-11-03", to: "2026-11-04",
      leave: { "2026-11-03": { typeId: "CL", name: "Casual", paid: true, half: false }, "2026-11-04": { typeId: "LOP", name: "Loss of pay", paid: false, half: true } },
      punches: ["2026-11-04 09:00", "2026-11-04 13:15"] });
    expect(r.day("2026-11-03")).toMatchObject({ status: "leave", leaveValue: 1, leavePaid: true, dayValue: 0 });
    // 09:00-13:15 = 255 >= half day 240 => worked half 0.5 plus unpaid leave half 0.5
    expect(r.day("2026-11-04")).toMatchObject({ status: "leave", leaveValue: 0.5, leavePaid: false, dayValue: 0.5, payableMinutes: 255 });
  });

  it("a full day's leave is not held up by missing machine data; a half day's is", () => {
    const leave = { "2026-11-03": { typeId: "CL", name: "Casual", paid: true, half: false } };
    expect(run({ from: "2026-11-03", completeUntil: null, leave }).day("2026-11-03")).toMatchObject({ status: "leave", leaveValue: 1 });
    const half = { "2026-11-03": { typeId: "CL", name: "Casual", paid: true, half: true } };
    expect(run({ from: "2026-11-03", completeUntil: null, leave: half }).day("2026-11-03").status).toBe("waiting");
  });

  it("leave and punches on the same day go to HR", () => {
    const d = run({ from: "2026-11-03", leave: { "2026-11-03": { typeId: "CL", name: "Casual", paid: true, half: false } }, punches: ["2026-11-03 09:00", "2026-11-03 18:00"] }).day("2026-11-03");
    expect(d.status).toBe("exception");
    expect(codes(d)).toEqual(["leave_with_punches"]);
  });

  it("the same enrolled number on two machines: punches merge, repeats across machines ignored", () => {
    // 08:57 (A), 08:58 (B, repeat), 18:01 (B): 08:57 to 18:01 = 544 - lunch 60 = 484
    const d = run({ from: "2026-11-02", punches: [["2026-11-02 08:57", { machine: "A" }], ["2026-11-02 08:58", { machine: "B" }], ["2026-11-02 18:01", { machine: "B" }]] }).day("2026-11-02");
    expect(d).toMatchObject({ status: "present", repeatsIgnored: 1, payableMinutes: 484 });
  });

  it("no shift: punches just before and after the day-change time (04:00)", () => {
    // Monday 22:00 to Tuesday 03:59 = 359 => Monday, half day (>= 240, < 480).
    // Tuesday 04:01 to 12:30 = 509 => Tuesday, full day.
    const r = run({ from: "2026-11-02", to: "2026-11-03", plan: { kind: "none" }, punches: ["2026-11-02 22:00", "2026-11-03 03:59", "2026-11-03 04:01", "2026-11-03 12:30"] });
    expect(r.day("2026-11-02")).toMatchObject({ status: "half_day", payableMinutes: 359, lastOut: "2026-11-03 03:59:00" });
    expect(r.day("2026-11-03")).toMatchObject({ status: "present", payableMinutes: 509, firstIn: "2026-11-03 04:01:00" });
  });

  it("automatic shift choice by the nearest first punch", () => {
    // Mon 08:52 => General (8 min from 09:00). Tue 21:45 => Night; its 06:05 out-punch is not Wednesday's first punch.
    // Wednesday: no punch => keeps Night, absent.
    const plan: DayPlan = { kind: "auto", candidates: [MORNING(), G(), NIGHT()] };
    const r = run({ from: "2026-11-02", to: "2026-11-04", plan, punches: ["2026-11-02 08:52", "2026-11-02 18:03", "2026-11-03 21:45", "2026-11-04 06:05"] });
    expect(r.day("2026-11-02")).toMatchObject({ shiftIds: ["G"], status: "present", payableMinutes: 551 });
    expect(r.day("2026-11-03")).toMatchObject({ shiftIds: ["N"], status: "present", payableMinutes: 500 });
    expect(r.day("2026-11-04")).toMatchObject({ shiftIds: ["N"], status: "absent", punches: [] });
  });

  it("employee joining mid-month is not absent before joining", () => {
    const r = run({ from: "2026-11-02", to: "2026-11-05", joinedOn: "2026-11-04", punches: ["2026-11-04 09:00", "2026-11-04 18:00"] });
    expect(r.days.map((d) => d.status)).toEqual(["not_employed", "not_employed", "present", "absent"]);
  });

  it("punches after the leaving date are flagged, not counted", () => {
    const d = run({ from: "2026-11-03", leftOn: "2026-11-02", punches: ["2026-11-03 09:00", "2026-11-03 18:00"] }).day("2026-11-03");
    expect(d).toMatchObject({ status: "not_employed", payableMinutes: 0 });
    expect(codes(d)).toEqual(["punch_after_leaving"]);
  });

  it("long break: deduct, ignore, or send to exceptions", () => {
    // Alternate: 09:00-13:00 = 240, 14:00-18:00 = 240 => worked 480. Lunch allowed 30 (+5 grace), taken 60 => 30 over.
    const alt = (t: string): P => [t, { pairing: "alternate" }];
    const p = [alt("2026-11-02 09:00"), alt("2026-11-02 13:00"), alt("2026-11-02 14:00"), alt("2026-11-02 18:00")];
    const with_ = (extra: BreakRule["extra"]) => run({ from: "2026-11-02", plan: { kind: "fixed", shifts: [G({ breaks: [LUNCH_MEASURED({ extra })] })] }, punches: p }).day("2026-11-02");
    expect(with_("deduct")).toMatchObject({ payableMinutes: 480, breakMinutes: 60, exceptions: [] });   // the extra 30 is not paid
    expect(with_("ignore")).toMatchObject({ payableMinutes: 510 });                                      // the extra 30 is not held against them
    const ex = with_("exception");
    expect(ex).toMatchObject({ payableMinutes: 480, status: "present" });
    expect(codes(ex)).toEqual(["long_break"]);
  });

  it("paid break measured from punches, within grace", () => {
    // Tea allowance 15 paid, grace 5. 09:00-11:00 = 120, 11:20-18:00 = 400 => worked 520. Taken 20: 5 over, within grace.
    // Paid credit min(20, 15) = 15 => payable 535.
    const tea: BreakRule = { id: "T", name: "Tea", kind: "allowance", minutes: 15, paid: true, mode: "measured", graceMinutes: 5, extra: "deduct" };
    const alt = (t: string): P => [t, { pairing: "alternate" }];
    const d = run({ from: "2026-11-02", plan: { kind: "fixed", shifts: [G({ breaks: [tea] })] },
      punches: [alt("2026-11-02 09:00"), alt("2026-11-02 11:00"), alt("2026-11-02 11:20"), alt("2026-11-02 18:00")] }).day("2026-11-02");
    expect(d).toMatchObject({ workedMinutes: 520, breakMinutes: 20, payableMinutes: 535, status: "present" });
  });

  it("automatic break deduction applies only after the set hours", () => {
    // 09:00-12:00 = 180 < 300 => no lunch deducted; 180 < half day 240 => absent with hours shown.
    expect(run({ from: "2026-11-02", punches: ["2026-11-02 09:00", "2026-11-02 12:00"] }).day("2026-11-02"))
      .toMatchObject({ payableMinutes: 180, breakMinutes: 0, status: "absent" });
  });

  it("measured breaks need alternate pairing: first-and-last goes to exceptions", () => {
    const d = run({ from: "2026-11-02", plan: { kind: "fixed", shifts: [G({ breaks: [LUNCH_MEASURED()] })] }, punches: ["2026-11-02 09:00", "2026-11-02 18:00"] }).day("2026-11-02");
    expect(codes(d)).toEqual(["break_needs_alternate"]);
  });

  it("late arrival and early exit beyond grace", () => {
    // 09:12 in: 12 > 10 grace => late 12. 17:40 out: 20 > 10 grace => early 20. 508 - 60 = 448 => half day.
    expect(run({ from: "2026-11-02", punches: ["2026-11-02 09:12", "2026-11-02 17:40"] }).day("2026-11-02"))
      .toMatchObject({ lateMinutes: 12, earlyMinutes: 20, payableMinutes: 448, status: "half_day" });
    // within grace: 09:09 and 17:51 => 0 and 0
    expect(run({ from: "2026-11-02", punches: ["2026-11-02 09:09", "2026-11-02 17:51"] }).day("2026-11-02")).toMatchObject({ lateMinutes: 0, earlyMinutes: 0 });
  });

  it("daily overtime: minimum, rounding and HR approval", () => {
    // 09:00-20:10 = 670 - 60 = 610; scheduled 480 => 130 extra => rounded down to 30s => 120, waiting for approval.
    const p = ["2026-11-02 09:00", "2026-11-02 20:10"];
    expect(run({ from: "2026-11-02", punches: p }).day("2026-11-02")).toMatchObject({ otMinutes: 120, otKind: "normal", otApprovedMinutes: null });
    expect(run({ from: "2026-11-02", punches: p, override: { "2026-11-02": { otApprovedMinutes: 90 } } }).day("2026-11-02")).toMatchObject({ otMinutes: 120, otApprovedMinutes: 90, overridden: true });
    expect(run({ from: "2026-11-02", punches: p, rules: { overtime: { ...DEFAULT_RULES.overtime, requireApproval: false } } }).day("2026-11-02")).toMatchObject({ otApprovedMinutes: 120 });
  });

  it("weekly overtime: hours beyond 48 in the week", () => {
    // Mon-Sat 09:00-18:30 = 570 - 60 = 510 each => 3060. 3060 - 2880 = 180 => weekly overtime 180; no daily overtime.
    const p = ["02", "03", "04", "05", "06", "07"].flatMap((d) => [`2026-11-${d} 09:00`, `2026-11-${d} 18:30`]);
    const r = run({ from: "2026-11-02", to: "2026-11-08", punches: p, rules: { overtime: { ...DEFAULT_RULES.overtime, basis: "weekly" } } });
    expect(r.days.every((d) => d.otMinutes === 0)).toBe(true);
    expect(r.weeks).toEqual([{ from: "2026-11-02", to: "2026-11-08", payableMinutes: 3060, otMinutes: 180 }]);
  });

  it("direction pairing: in, in, out is a mismatch for HR", () => {
    const d = (t: string, dir: "in" | "out"): P => [t, { dir, pairing: "direction" }];
    const r = run({ from: "2026-11-02", punches: [d("2026-11-02 09:00", "in"), d("2026-11-02 13:00", "in"), d("2026-11-02 18:00", "out")] }).day("2026-11-02");
    expect(r.status).toBe("exception");
    expect(codes(r)).toEqual(["direction_mismatch"]);
    // in, out, in, out => two intervals: 09:00-13:00 = 240, 13:30-18:00 = 270 => 510; automatic lunch already covered by the 30-min gap: 60 - 30 = 30 more
    const ok = run({ from: "2026-11-02", punches: [d("2026-11-02 09:00", "in"), d("2026-11-02 13:00", "out"), d("2026-11-02 13:30", "in"), d("2026-11-02 18:00", "out")] }).day("2026-11-02");
    expect(ok).toMatchObject({ workedMinutes: 510, payableMinutes: 480, breakMinutes: 60, status: "present" });
  });

  it("HR corrections: set the day, or accept a warning", () => {
    const fixed = run({ from: "2026-11-02", punches: ["2026-11-02 09:02"], override: { "2026-11-02": { status: "present" } } }).day("2026-11-02");
    expect(fixed).toMatchObject({ status: "present", dayValue: 1, exceptions: [], overridden: true });
    const alt = (t: string): P => [t, { pairing: "alternate" }];
    const accepted = run({ from: "2026-11-02", plan: { kind: "fixed", shifts: [G({ breaks: [LUNCH_MEASURED({ extra: "exception" })] })] },
      punches: [alt("2026-11-02 09:00"), alt("2026-11-02 13:00"), alt("2026-11-02 14:00"), alt("2026-11-02 18:00")], override: { "2026-11-02": { acceptExceptions: true } } }).day("2026-11-02");
    expect(accepted).toMatchObject({ status: "present", exceptions: [], overridden: true });
    // a blocking exception cannot simply be accepted
    const stillMissing = run({ from: "2026-11-02", punches: ["2026-11-02 09:02"], override: { "2026-11-02": { acceptExceptions: true } } }).day("2026-11-02");
    expect(stillMissing.status).toBe("exception");
  });

  it("is pure: the same input gives the same result", () => {
    const c: Case = { from: "2026-11-02", to: "2026-11-08", punches: ["2026-11-02 09:00", "2026-11-02 18:00", "2026-11-03 21:00"] };
    expect(JSON.stringify(run(c))).toBe(JSON.stringify(run(c)));
  });
});

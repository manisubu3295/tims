// Phase 4 cases. Every expected amount was worked out by hand; the working is beside it.
// Calendar: 1 Nov 2026 is a Sunday. Sundays are the weekly off. November has 30 days, December 31.
import { describe, it, expect } from "vitest";
import {
  DEFAULT_RULES, SALARY_VARIABLES, addDays, calculate, calculatePayslip, componentLines, cutWeeks, periodFor, periodsBetween, priceLateChanges, runInMonth, share, splitByMonth,
  type Component, type DayResult, type PayGroupRow, type SalaryInput, type SalaryTerms, type SalaryType, type Shift, type Structure,
} from "../src";
import { Num, checkFormulas } from "@tims/formula";

const comp = (code: string, formula: string, o: Partial<Component> = {}): Component =>
  ({ code, name: code, type: "earning", formula, value: null, rounding: "paise", timing: "every_run", showOnPayslip: true, ...o });
const OT = comp("ot", "hourly_rate * (ot_normal_hours * ot_rate_normal + ot_off_hours * ot_rate_off + ot_holiday_hours * ot_rate_holiday)");
const PER_DAY = comp("basic", "daily_rate * paid_days");
const structure = (components: Component[], o: Partial<Structure> = {}): Structure =>
  ({ id: "s", name: "S", components, dayBasis: "period", fixedDays: "26", hoursPerDay: "8", paidWeeklyOff: false, paidHoliday: false, otRates: { normal: "2", off: "2", holiday: "3" }, ...o });
const terms = (type: SalaryType, amount: string, s: Structure, effectiveFrom = "2026-01-01", o: Partial<SalaryTerms> = {}): SalaryTerms =>
  ({ effectiveFrom, type, amount, structure: s, values: {}, fields: {}, ...o });

function day(date: string, o: Partial<DayResult> = {}): DayResult {
  const off = new Date(`${date}T00:00:00Z`).getUTCDay() === 0;
  return {
    date, status: off ? "weekly_off" : "present", dayValue: off ? 0 : 1, leaveValue: 0, leavePaid: null, shiftIds: [], firstIn: null, lastOut: null, punches: [],
    repeatsIgnored: 0, workedMinutes: off ? 0 : 480, breakMinutes: 0, payableMinutes: off ? 0 : 480, lateMinutes: 0, earlyMinutes: 0, otMinutes: 0,
    otApprovedMinutes: null, otKind: null, holiday: null, weeklyOff: off, exceptions: [], overridden: false, ...o,
  };
}
const ABSENT: Partial<DayResult> = { status: "absent", dayValue: 0, workedMinutes: 0, payableMinutes: 0 };
const NOT_EMPLOYED: Partial<DayResult> = { ...ABSENT, status: "not_employed" };
function input(from: string, to: string, t: SalaryTerms[], change: Record<string, Partial<DayResult>> = {}, o: Partial<SalaryInput> = {}): SalaryInput {
  const days: DayResult[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(day(d, change[d]));
  return { employeeId: "e", from, to, frequency: "weekly", run: { index: 1, count: 4 }, terms: t, days, weeks: [], paidElsewhere: [],
    weeklyOt: { needsApproval: false, approved: false }, workingDays: {}, pieceAmount: null, ...o };
}
const WEEK = ["2026-11-02", "2026-11-08"] as const, NOV = ["2026-11-01", "2026-11-30"] as const;
const MONTHLY = { frequency: "monthly" as const, run: { index: 1, count: 1 } };
const amount = (r: { lines: { code: string; amount: string }[] }, code: string) => r.lines.find((l) => l.code === code)?.amount;
const codes = (r: { issues: { code: string }[] }) => r.issues.map((i) => i.code);

describe("each salary type, paid weekly and monthly", () => {
  it("daily wage, weekly: 5.5 days and 2 hours of overtime", () => {
    const s = structure([comp("basic", "ROUND(daily_rate * paid_days, 0)"), OT]);
    const r = calculatePayslip(input(...WEEK, [terms("daily", "612.50", s)], {
      "2026-11-04": { status: "half_day", dayValue: 0.5 }, "2026-11-05": { otMinutes: 120, otApprovedMinutes: 120, otKind: "normal", payableMinutes: 600 } }));
    expect(amount(r, "basic")).toBe("3369.00");                // 612.50 x 5.5 = 3368.75
    expect(amount(r, "ot")).toBe("306.25");                    // 612.50 / 8 = 76.5625, x 2 h x 2
    expect(r.net).toBe("3675.25");
    expect(r.lines[0]!.working[0]).toMatchObject({ formula: "ROUND(daily_rate * paid_days, 0)", values: { daily_rate: "612.5", paid_days: "5.5" } });
  });
  it("daily wage, monthly: November has 25 working days", () => {
    expect(calculatePayslip(input(...NOV, [terms("daily", "600", structure([PER_DAY]))], {}, MONTHLY)).net).toBe("15000.00");
  });
  it("hourly, weekly (48 h) and monthly (200 h)", () => {
    const t = [terms("hourly", "75", structure([comp("pay", "hourly_rate * regular_hours")]))];
    expect(calculatePayslip(input(...WEEK, t)).net).toBe("3600.00");
    expect(calculatePayslip(input(...NOV, t, {}, MONTHLY)).net).toBe("15000.00");
  });
  it("monthly salary, monthly: one day absent out of 30", () => {
    const t = [terms("monthly", "18000", structure([PER_DAY], { paidWeeklyOff: true }))];
    expect(calculatePayslip(input(...NOV, t, { "2026-11-10": ABSENT }, MONTHLY)).net).toBe("17400.00"); // 600 x 29
  });
  it("monthly salary, weekly: seven days at 1/30", () => {
    expect(calculatePayslip(input(...WEEK, [terms("monthly", "18000", structure([PER_DAY], { paidWeeklyOff: true }))])).net).toBe("4200.00");
  });
  it("monthly salary on a fixed 26 days and on actual working days", () => {
    expect(calculatePayslip(input(...NOV, [terms("monthly", "18200", structure([PER_DAY], { dayBasis: "fixed" }))], { "2026-11-10": ABSENT }, MONTHLY)).net).toBe("16800.00"); // 700 x 24
    expect(calculatePayslip(input(...NOV, [terms("monthly", "18000", structure([PER_DAY], { dayBasis: "working" }))], { "2026-11-10": ABSENT },
      { ...MONTHLY, workingDays: { period: 25 } })).net).toBe("17280.00"); // 720 x 24
  });
  it("piece work, weekly and monthly; not entered yet stops approval", () => {
    const t = [terms("piece", "0", structure([comp("pieces", "piece_amount")]))];
    expect(calculatePayslip(input(...WEEK, t, {}, { pieceAmount: "4321.50" })).net).toBe("4321.50");
    expect(calculatePayslip(input(...NOV, t, {}, { ...MONTHLY, pieceAmount: "20000" })).net).toBe("20000.00");
    expect(codes(calculatePayslip(input(...WEEK, t)))).toContain("piece_missing");
  });
});

describe("periods", () => {
  const g = (o: Partial<PayGroupRow>): PayGroupRow => ({ frequency: "weekly", weekStart: 1, monthStart: 1, ...o });
  it("a week crossing two months stays whole; each day is priced by its own month", () => {
    const r = calculatePayslip(input("2026-11-30", "2026-12-06", [terms("monthly", "18000", structure([PER_DAY], { paidWeeklyOff: true }))]));
    expect(r.net).toBe("4083.87");                             // 18000/30 x 1 + 18000/31 x 6 = 600 + 3483.8709...
    expect(r.lines[0]!.working).toHaveLength(2);
    // a daily wage does not depend on the month, so its week is one piece of working
    expect(calculatePayslip(input("2026-11-30", "2026-12-06", [terms("daily", "600", structure([PER_DAY]))])).lines[0]!.working).toHaveLength(1);
  });
  it("a month with five pay days, by the pay day and not the period end", () => {
    expect(runInMonth(g({}), { from: "2026-11-23", to: "2026-11-29" })).toEqual({ payDay: "2026-11-29", index: 5, count: 5 }); // Sundays 1 8 15 22 29
    expect(runInMonth(g({ payDayOffset: 3 }), { from: "2026-10-26", to: "2026-11-01" })).toEqual({ payDay: "2026-11-04", index: 1, count: 4 }); // Wednesdays 4 11 18 25
  });
  it("every two weeks, twice a month, 26th to 25th, custom dates", () => {
    expect(periodFor(g({ frequency: "biweekly", anchor: "2026-11-02" }), "2026-11-01")).toEqual({ from: "2026-10-19", to: "2026-11-01" });
    expect(periodFor(g({ frequency: "semi_monthly" }), "2026-02-20")).toEqual({ from: "2026-02-16", to: "2026-02-28" });
    expect(periodFor(g({ frequency: "monthly", monthStart: 26 }), "2026-12-25")).toEqual({ from: "2026-11-26", to: "2026-12-25" });
    const c = g({ frequency: "custom", customPeriods: [{ from: "2026-11-05", to: "2026-11-14" }] });
    expect(periodsBetween(c, "2026-11-01", "2026-11-30")).toEqual([{ from: "2026-11-05", to: "2026-11-14" }]);
    expect(() => periodFor(c, "2026-11-20")).toThrow("no_pay_period");
  });
  it("custom pay period: 5 to 14 November, nine working days", () => {
    expect(calculatePayslip(input("2026-11-05", "2026-11-14", [terms("daily", "600", structure([PER_DAY]))], {}, { frequency: "custom", run: { index: 1, count: 1 } })).net).toBe("5400.00");
  });
  it("a night shift crossing the week end is paid once, in the week it starts", () => {
    const night: Shift = { id: "n", name: "Night", start: "22:00", end: "06:00", crossesMidnight: true, graceLateMinutes: 10, graceEarlyMinutes: 10, fullDayMinutes: 480,
      halfDayMinutes: 240, earlyWindowMinutes: 180, lateWindowMinutes: 240, breaks: [] };
    const week = (from: string) => {
      const days = Array.from({ length: 7 }, (_, i) => ({ date: addDays(from, i), plan: { kind: "fixed" as const, shifts: [night] }, rules: DEFAULT_RULES, completeUntil: "2026-12-31 00:00:00" }));
      const punches = ["2026-11-07 22:00:00", "2026-11-08 06:00:00"].map((at, i) => ({ id: String(i), at, machineId: "m", direction: null, pairing: "first_last" as const }));
      const res = calculate({ employeeId: "e", joinedOn: null, leftOn: null, days, punches });
      return calculatePayslip(input(from, addDays(from, 6), [terms("daily", "600", structure([PER_DAY]))], {}, { days: res.days, weeks: res.weeks })).net;
    };
    expect(week("2026-11-01")).toBe("600.00");                 // Sunday to Saturday: starts Saturday 10 pm
    expect(week("2026-11-08")).toBe("0.00");
  });
});

describe("overtime and leave", () => {
  it("separate rates for a normal day, a weekly off and a holiday; unapproved overtime is not paid", () => {
    const t = [terms("daily", "800", structure([PER_DAY, OT], { paidHoliday: true }))];
    const r = calculatePayslip(input(...WEEK, t, {
      "2026-11-03": { otMinutes: 90, otApprovedMinutes: 60, otKind: "normal", payableMinutes: 570 },
      "2026-11-05": { status: "holiday", holiday: "Festival", dayValue: 0, otMinutes: 120, otApprovedMinutes: 120, otKind: "holiday", payableMinutes: 120 },
      "2026-11-06": { otMinutes: 60, otApprovedMinutes: null, otKind: "normal", payableMinutes: 540 },
      "2026-11-08": { otMinutes: 240, otApprovedMinutes: 240, otKind: "off", payableMinutes: 240 } }));
    expect(amount(r, "basic")).toBe("4800.00");                // 5 worked + 1 paid holiday
    expect(amount(r, "ot")).toBe("1600.00");                   // 100/h: 1 x 2 + 4 x 2 + 2 x 3 = 16
    expect(codes(r)).toEqual(["ot_unapproved"]);
  });
  it("weekly overtime: 52 hours against 48, only once HR has approved it", () => {
    const t = [terms("hourly", "75", structure([comp("pay", "hourly_rate * regular_hours"), OT]))];
    const long = Object.fromEntries(["02", "03", "04", "05"].map((d) => [`2026-11-${d}`, { payableMinutes: 540 }]));
    const weeks = [{ from: WEEK[0], to: WEEK[1], payableMinutes: 3120, otMinutes: 240 }];
    expect(calculatePayslip(input(...WEEK, t, long, { weeks, weeklyOt: { needsApproval: true, approved: true } })).net).toBe("4200.00"); // 48 x 75 + 4 x 150
    const waiting = calculatePayslip(input(...WEEK, t, long, { weeks, weeklyOt: { needsApproval: true, approved: false } }));
    expect(waiting.net).toBe("3600.00");
    expect(codes(waiting)).toEqual(["weekly_ot_unapproved"]);
  });
  it("finds weeks that a monthly period cuts in two", () => {
    const weeks = [["2026-10-26", "2026-11-01"], ["2026-11-02", "2026-11-08"], ["2026-11-30", "2026-12-06"]].map(([from, to]) => ({ from: from!, to: to!, payableMinutes: 0, otMinutes: 0 }));
    expect(cutWeeks({ from: NOV[0], to: NOV[1], weeks })).toEqual(["2026-10-26", "2026-11-30"]);
  });
  it("two days of unpaid leave, one of paid leave", () => {
    const t = [terms("monthly", "18000", structure([PER_DAY], { paidWeeklyOff: true }))];
    const leave = (paid: boolean): Partial<DayResult> => ({ ...ABSENT, status: "leave", leaveValue: 1, leavePaid: paid });
    const r = calculatePayslip(input(...NOV, t, { "2026-11-03": leave(false), "2026-11-04": leave(false), "2026-11-05": leave(true) }, MONTHLY));
    expect(r.net).toBe("16800.00");                            // 600 x 28
    expect(r.facts).toMatchObject({ leave_days: "3", unpaid_leave_days: "2", absent_days: "0", paid_days: "28" });
  });
});

describe("changes in the middle", () => {
  const S = structure([PER_DAY, comp("hra", "basic * 0.4"), comp("travel", "value", { value: "500" })], { paidWeeklyOff: true });
  it("joining on 16 November: 15 days", () => {
    const before = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [addDays("2026-11-01", i), NOT_EMPLOYED]));
    expect(amount(calculatePayslip(input(...NOV, [terms("monthly", "18000", S)], before, MONTHLY)), "basic")).toBe("9000.00");
  });
  it("salary raised on 16 November: each half at its own rate, fixed amounts only once", () => {
    const r = calculatePayslip(input(...NOV, [terms("monthly", "18000", S), terms("monthly", "21000", S, "2026-11-16")], {}, MONTHLY));
    expect(amount(r, "basic")).toBe("19500.00");               // 600 x 15 + 700 x 15
    expect(amount(r, "hra")).toBe("7800.00");
    expect(amount(r, "travel")).toBe("500.00");
    expect(r.issues).toEqual([]);
  });
  it("a formula that cannot be cut at the change is flagged for HR", () => {
    const odd = structure([comp("basic", "salary - daily_rate * absent_days")], { paidWeeklyOff: true });
    const r = calculatePayslip(input(...NOV, [terms("monthly", "18000", odd), terms("monthly", "21000", odd, "2026-11-16")], {}, MONTHLY));
    expect(codes(r)).toEqual(["salary_change_check"]);
    expect(r.net).toBe("21000.00");
  });
  it("changing pay group: days a weekly run already paid are not paid again", () => {
    const paidElsewhere = Array.from({ length: 15 }, (_, i) => addDays("2026-11-01", i));
    expect(amount(calculatePayslip(input(...NOV, [terms("monthly", "18000", S)], {}, { ...MONTHLY, paidElsewhere })), "basic")).toBe("9000.00");
  });
  it("no salary set, or set only from a later day", () => {
    expect(codes(calculatePayslip(input(...WEEK, [])))).toEqual(["no_salary"]);
    const r = calculatePayslip(input(...WEEK, [terms("daily", "600", structure([PER_DAY]), "2026-11-05")]));
    expect(r.net).toBe("1800.00");                             // Thu, Fri, Sat
    expect(r.issues).toEqual([{ code: "days_without_salary", detail: { days: "3" } }]);
  });
  it("one employee's own value replaces the component's", () => {
    expect(amount(calculatePayslip(input(...WEEK, [terms("daily", "600", S, "2026-01-01", { values: { travel: "750.25" } })])), "travel")).toBe("750.25");
  });
});

describe("deductions, advances and errors", () => {
  const ded = (o: Partial<Component>) => comp("fund", "value", { type: "deduction", value: "1000", ...o });
  it("a monthly deduction split across the month's runs adds up exactly", () => {
    expect([1, 2, 3].map((i) => share(Num.of("1000"), i, 3, "rupee").fixed(2))).toEqual(["333.00", "334.00", "333.00"]);
    expect([1, 2, 3].map((i) => share(Num.of("1000"), i, 3, "paise").fixed(2))).toEqual(["333.33", "333.34", "333.33"]);
    const s = structure([PER_DAY, ded({ timing: "split", rounding: "rupee" })]);
    const nets = [1, 2, 3, 4, 5].map((index) => calculatePayslip(input(...WEEK, [terms("daily", "600", s)], {}, { run: { index, count: 5 } })).deductions);
    expect(nets).toEqual(Array(5).fill("200.00"));
  });
  it("taken only in the first or the last run of the month", () => {
    const at = (timing: "first_run" | "last_run", index: number) => calculatePayslip(input(...WEEK, [terms("daily", "600", structure([PER_DAY, ded({ timing })]))], {}, { run: { index, count: 4 } })).deductions;
    expect([at("first_run", 1), at("first_run", 2), at("last_run", 3), at("last_run", 4)]).toEqual(["1000.00", "0.00", "0.00", "1000.00"]);
  });
  it("pay stops at zero: the deduction is cut to fit, and HR sees what was not taken", () => {
    const r = calculatePayslip(input(...WEEK, [terms("daily", "100", structure([PER_DAY, ded({})]))]));          // earns 600, fund 1000
    expect(r).toMatchObject({ gross: "600.00", deductions: "600.00", net: "0.00", issues: [{ code: "pay_stopped_at_zero", detail: { amount: "400.00" } }] });
    expect(r.lines.at(-1)).toMatchObject({ code: "fund", amount: "600.00", reducedFrom: "1000.00" });
  });
  it("absent all week with a fixed deduction: zero, not minus", () => {
    const off = Object.fromEntries(Array.from({ length: 6 }, (_, n) => [addDays(WEEK[0], n), ABSENT]));
    expect(calculatePayslip(input(...WEEK, [terms("daily", "600", structure([PER_DAY, ded({})]))], off))).toMatchObject({ gross: "0.00", deductions: "0.00", net: "0.00" });
  });
  it("an advance gives way first and keeps its balance", () => {
    const pay = (perRun: string) => calculatePayslip(input(...WEEK, [terms("daily", "200", structure([PER_DAY, ded({})]))]), { advances: [{ id: "a", name: "Advance", perRun, balance: "900", skipped: false }] });
    const part = pay("500");                                                                                      // 1200 - 1000 leaves 200 for the advance
    expect(part).toMatchObject({ net: "0.00", deductions: "1200.00" });
    expect(part.lines.at(-1)).toMatchObject({ kind: "advance", amount: "200.00", reducedFrom: "500.00", note: "700.00" });
    expect(amount(part, "fund")).toBe("1000.00");
    const none = calculatePayslip(input(...WEEK, [terms("daily", "100", structure([PER_DAY, ded({})]))]), { advances: [{ id: "a", name: "Advance", perRun: "500", balance: "900", skipped: false }] });
    expect(none.lines.some((l) => l.kind === "advance")).toBe(false);
    expect(none.issues).toEqual([{ code: "pay_stopped_at_zero", detail: { amount: "900.00" } }]);                 // 500 advance + 400 fund
  });
  it("a formula that gives a negative earning still blocks", () => {
    const r = calculatePayslip(input(...WEEK, [terms("daily", "100", structure([comp("bad", "0 - 50")]))]));
    expect([r.net, codes(r)]).toEqual(["-50.00", ["negative_pay"]]);
  });
  it("an advance of 1,000 at 400 a run: 400, 400, 200, then nothing; a skipped run takes nothing", () => {
    const run = (balance: string, skipped = false) => calculatePayslip(input(...WEEK, [terms("daily", "600", structure([PER_DAY]))]),
      { advances: [{ id: "a", name: "Advance", perRun: "400", balance, skipped }] }).deductions;
    expect([run("1000"), run("600"), run("200"), run("0"), run("600", true)]).toEqual(["400.00", "400.00", "200.00", "0.00", "0.00"]);
  });
  it("one-off lines carry their reason", () => {
    const r = calculatePayslip(input(...WEEK, [terms("daily", "600", structure([PER_DAY]))]), { oneOffs: [{ id: "x", type: "earning", name: "Festival gift", amount: "250.5", reason: "Pongal" }] });
    expect(r.net).toBe("3850.50");
    expect(r.lines.at(-1)).toMatchObject({ kind: "one_off", note: "Pongal" });
  });
  it("a formula that fails for one employee is an error, never a silent zero", () => {
    const r = calculatePayslip(input(...WEEK, [terms("daily", "600", structure([PER_DAY, comp("bad", "100 / late_minutes")]))]));
    expect(r.issues).toEqual([{ code: "formula_error", detail: { component: "bad", error: "division_by_zero" } }]);
  });
  it("circular formulas are refused before saving", () => {
    expect(checkFormulas([{ code: "a", formula: "b" }, { code: "b", formula: "a" }], SALARY_VARIABLES).map((p) => p.error)).toEqual(["circular", "circular"]);
  });
});

describe("late punches after a paid period", () => {
  const s = structure([comp("basic", "ROUND(daily_rate * paid_days, 0)"), comp("fund", "basic * 0.1", { type: "deduction" })]);
  const paid = input(...WEEK, [terms("daily", "612.50", s)], { "2026-11-04": ABSENT, "2026-11-05": ABSENT });
  const present = (d: string) => ({ originalDay: d, day: day(d) });
  it("only the difference is carried, by the old period's own rules, with the original date", () => {
    // before: 612.50 x 4 = 2450, less 10% = 2205. after: x 5 = 3062.50 -> 3063, less 306.30 = 2756.70
    expect(priceLateChanges(paid, [], [present("2026-11-04")])).toMatchObject([{ kind: "adjustment", code: "2026-11-04", type: "earning", amount: "551.70" }]);
  });
  it("a second change is measured from the first, so nothing is paid twice", () => {
    // 6 days = 3675, less 367.50 = 3307.50; minus the 2756.70 already reached
    expect(priceLateChanges(paid, [present("2026-11-04")], [present("2026-11-05")])).toMatchObject([{ code: "2026-11-05", amount: "550.80" }]);
  });
  it("a change that lowers pay is a deduction", () => {
    expect(priceLateChanges(paid, [], [{ originalDay: "2026-11-03", day: day("2026-11-03", { status: "half_day", dayValue: 0.5 }) }])[0]).toMatchObject({ type: "deduction", amount: "275.40" });
    // 3.5 days = 2143.75 -> 2144, less 214.40 = 1929.60; 2205 - 1929.60 = 275.40
  });
  it("is pure: the saved input gives the same payslip again", () => { expect(componentLines(structuredClone(paid))).toEqual(componentLines(paid)); });
});

describe("reports by calendar month", () => {
  const WED = ["2026-09-28", "2026-10-04"] as const;   // Monday 28 Sep to Sunday 4 Oct: 3 working days, then 3
  it("a week crossing two months is shared by paid days and adds up exactly", () => {
    const i = input(...WED, [], { "2026-10-03": ABSENT });                                 // 3 days in September, 2 in October
    expect(splitByMonth(i, { gross: "1000.01", deductions: "100.00" })).toEqual([
      { month: "2026-09", gross: "600.01", deductions: "60.00", net: "540.01" },           // 600.006 -> 600.01
      { month: "2026-10", gross: "400.00", deductions: "40.00", net: "360.00" }]);
  });
  it("days another run paid carry no share; with no paid days at all, employed days decide", () => {
    const i = input(...WED, [], {}, { paidElsewhere: ["2026-09-28", "2026-09-29", "2026-09-30"] });
    expect(splitByMonth(i, { gross: "300.00", deductions: "0.00" }).map((m) => m.net)).toEqual(["0.00", "300.00"]);
    const all = Object.fromEntries(Array.from({ length: 7 }, (_, n) => [addDays(WED[0], n), ABSENT]));
    expect(splitByMonth(input(...WED, [], all), { gross: "70.00", deductions: "0.00" }).map((m) => m.net)).toEqual(["30.00", "40.00"]);
  });
});

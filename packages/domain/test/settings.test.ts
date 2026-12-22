import { describe, expect, it } from "vitest";
import { assignmentFor, periodFor, periodsBetween, planFor, resolveRules, DEFAULT_RULES, type AssignmentRow, type Shift } from "../src";

const who = { id: "e1", site: "Factory 2", department: "Packing" };
const sh = (id: string): Shift => ({ id, name: id, start: "09:00", end: "18:00", crossesMidnight: false, graceLateMinutes: 10, graceEarlyMinutes: 10,
  fullDayMinutes: 480, halfDayMinutes: 240, earlyWindowMinutes: 180, lateWindowMinutes: 240, breaks: [] });
const shifts = new Map(["A", "B", "C"].map((id) => [id, sh(id)]));
const a = (o: Partial<AssignmentRow>): AssignmentRow => ({ id: "x", scope: "company", scopeValue: "", kind: "fixed", shiftIds: ["A"], rotationStart: null, effectiveFrom: "2026-01-01", effectiveTo: null, ...o });

describe("settings into engine input", () => {
  it("rules: most specific scope wins, each by its own effective date", () => {
    const rows = [
      { scope: "company" as const, scopeValue: "", effectiveFrom: "2026-01-01", rules: { repeatGapMinutes: 3 } },
      { scope: "company" as const, scopeValue: "", effectiveFrom: "2026-12-01", rules: { repeatGapMinutes: 5 } },
      { scope: "site" as const, scopeValue: "factory 2", effectiveFrom: "2026-01-01", rules: { dayChangeTime: "05:00" } },
      { scope: "department" as const, scopeValue: "Office", effectiveFrom: "2026-01-01", rules: { repeatGapMinutes: 9 } },
      { scope: "employee" as const, scopeValue: "e1", effectiveFrom: "2026-11-15", rules: { overtime: { minMinutes: 60 } as never } },
    ];
    const nov10 = resolveRules(rows, who, "2026-11-10");
    expect(nov10).toMatchObject({ repeatGapMinutes: 3, dayChangeTime: "05:00", missingPunch: DEFAULT_RULES.missingPunch });
    expect(nov10.overtime.minMinutes).toBe(DEFAULT_RULES.overtime.minMinutes);
    const dec2 = resolveRules(rows, who, "2026-12-02");
    expect(dec2.repeatGapMinutes).toBe(5);                                      // later company row in effect
    expect(dec2.overtime).toMatchObject({ minMinutes: 60, roundingMinutes: DEFAULT_RULES.overtime.roundingMinutes }); // partial overtime merged
  });

  it("assignments: employee beats department beats site beats company; effective dates respected", () => {
    const rows = [a({ shiftIds: ["A"] }), a({ scope: "site", scopeValue: "Factory 2", shiftIds: ["B"] }),
      a({ scope: "employee", scopeValue: "e1", shiftIds: ["C"], effectiveFrom: "2026-11-10", effectiveTo: "2026-11-20" })];
    expect(assignmentFor(rows, who, "2026-11-09")!.shiftIds).toEqual(["B"]);
    expect(assignmentFor(rows, who, "2026-11-15")!.shiftIds).toEqual(["C"]);
    expect(assignmentFor(rows, who, "2026-11-21")!.shiftIds).toEqual(["B"]);
    expect(assignmentFor(rows, { id: "e2", site: null, department: null }, "2026-11-15")!.shiftIds).toEqual(["A"]);
    expect(assignmentFor([], who, "2026-11-15")).toBeNull();
  });

  it("plans: fixed, double, automatic, weekly rotation, and HR's shift for one day", () => {
    expect(planFor(null, shifts, "2026-11-02")).toEqual({ kind: "none" });
    expect(planFor(a({ kind: "double", shiftIds: ["A", "B"] }), shifts, "2026-11-02")).toMatchObject({ kind: "fixed", shifts: [{ id: "A" }, { id: "B" }] });
    expect(planFor(a({ kind: "auto", shiftIds: ["A", "C"] }), shifts, "2026-11-02")).toMatchObject({ kind: "auto", candidates: [{ id: "A" }, { id: "C" }] });
    const rot = a({ kind: "rotation", shiftIds: ["A", "B", "C"], rotationStart: "2026-11-02" });
    const ids = ["2026-10-26", "2026-11-02", "2026-11-08", "2026-11-09", "2026-11-16", "2026-11-23"].map((d) => (planFor(rot, shifts, d) as { shifts: Shift[] }).shifts[0]!.id);
    expect(ids).toEqual(["C", "A", "A", "B", "C", "A"]);                    // a week before the start wraps to the last shift
    expect(planFor(a({ shiftIds: ["A"] }), shifts, "2026-11-02", "B")).toMatchObject({ kind: "fixed", shifts: [{ id: "B" }] });
  });

  it("pay periods: weekly from the week start, monthly including 26th to 25th", () => {
    const weekly = { frequency: "weekly" as const, weekStart: 1, monthStart: 1 };
    expect(periodFor(weekly, "2026-11-04")).toEqual({ from: "2026-11-02", to: "2026-11-08" });
    expect(periodFor(weekly, "2026-11-08")).toEqual({ from: "2026-11-02", to: "2026-11-08" });   // Sunday ends the week
    expect(periodFor({ ...weekly, weekStart: 7 }, "2026-11-04")).toEqual({ from: "2026-11-01", to: "2026-11-07" });
    expect(periodFor(weekly, "2026-12-01")).toEqual({ from: "2026-11-30", to: "2026-12-06" }); // a week crossing two months stays whole
    expect(periodFor({ frequency: "monthly", weekStart: 1, monthStart: 1 }, "2026-02-14")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(periodFor({ frequency: "monthly", weekStart: 1, monthStart: 26 }, "2026-12-27")).toEqual({ from: "2026-12-26", to: "2027-01-25" });
    expect(periodFor({ frequency: "monthly", weekStart: 1, monthStart: 26 }, "2027-01-10")).toEqual({ from: "2026-12-26", to: "2027-01-25" });
    expect(periodsBetween(weekly, "2026-11-04", "2026-11-17").map((p) => p.from)).toEqual(["2026-11-02", "2026-11-09", "2026-11-16"]);
  });
});

import { directionOf } from "../src";
describe("direction marks", () => {
  it("reads vendor marks and never guesses", () => {
    expect(["in", " IN ", "I", "0", "CheckIn", "C/In"].map(directionOf)).toEqual(["in", "in", "in", "in", "in", "in"]);
    expect(["out", "O", "1", "Check Out", "c/out"].map(directionOf)).toEqual(["out", "out", "out", "out", "out"]);
    expect(["", "2", "door", null].map(directionOf)).toEqual([null, null, null, null]);
  });
});

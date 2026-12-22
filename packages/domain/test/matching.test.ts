import { describe, expect, it } from "vitest";
import { decideMatch, generatedCode, isMissingName, punchesAfterLeaving, type Candidate, type ExistingEmployee } from "../src/matching";
import { coverage, inRange, isDay, presetRange } from "../src/ranges";

const A = "source-a", B = "source-b";
const person = (code: string | null, name = "Kavya"): Candidate => ({ code, name, status: "active", department: null, joinedOn: null, leftOn: null });
const lookup = (rows: Record<string, ExistingEmployee>) => (c: string) => rows[c.toLowerCase()];

describe("matching an enrolled number to an employee", () => {
  it("creates an employee when exactly one record fits and its code is new", () => {
    expect(decideMatch(A, [person("EMP101")], lookup({}), "S1-1")).toEqual({ state: "create", code: "EMP101", candidate: person("EMP101") });
  });
  it("links to the employee this same source created before (re-import)", () => {
    expect(decideMatch(A, [person("EMP101")], lookup({ emp101: { id: "e1", originSourceId: A } }), "S1-1")).toEqual({ state: "linked", employeeId: "e1" });
  });
  it("never joins across sources automatically: same code from another source is only a suggestion", () => {
    expect(decideMatch(B, [person("EMP101")], lookup({ emp101: { id: "e1", originSourceId: A } }), "S2-1")).toEqual({ state: "suggested", employeeId: "e1" });
    expect(decideMatch(B, [person("EMP101")], lookup({ emp101: { id: "e1", originSourceId: null } }), "S2-1")).toEqual({ state: "suggested", employeeId: "e1" });
  });
  it("does not match when two records share the number", () => {
    expect(decideMatch(A, [person("EMP141"), person("EMP142")], lookup({}), "S1-99")).toEqual({ state: "ambiguous", count: 2 });
  });
  it("leaves numbers with no record unmatched", () => {
    expect(decideMatch(A, [], lookup({}), "S1-77")).toEqual({ state: "unmatched" });
  });
  it("uses a per-source code when the source has none, so number 5 in two sources stays two people", () => {
    expect(generatedCode(2, "5")).toBe("S2-5");
    expect(decideMatch(B, [person(null)], lookup({ "5": { id: "e5", originSourceId: A } }), "S2-5")).toMatchObject({ state: "create", code: "S2-5" });
    expect(decideMatch(B, [person(null)], lookup({ "s2-5": { id: "e9", originSourceId: B } }), "S2-5")).toEqual({ state: "linked", employeeId: "e9" });
  });
  it("matches codes without regard to case or spaces", () => {
    expect(decideMatch(A, [person(" emp101 ")], lookup({ emp101: { id: "e1", originSourceId: A } }), "S1-1")).toEqual({ state: "linked", employeeId: "e1" });
  });
});

describe("names and leavers", () => {
  it("treats empty names and names equal to the code or number as missing", () => {
    expect(isMissingName("", "EMP107")).toBe(true);
    expect(isMissingName("EMP107", "EMP107")).toBe(true);
    expect(isMissingName("emp107 ", "EMP107")).toBe(true);
    expect(isMissingName("7", "S1-7", "7")).toBe(true);
    expect(isMissingName("Kavya", "EMP107")).toBe(false);
  });
  it("flags resigned employees who still punch", () => {
    expect(punchesAfterLeaving("left", "2026-10-31", "2026-11-05")).toBe(true);
    expect(punchesAfterLeaving("left", "2026-11-30", "2026-11-05")).toBe(false);
    expect(punchesAfterLeaving("left", null, "2026-11-05")).toBe(true);
    expect(punchesAfterLeaving("active", null, "2026-11-05")).toBe(false);
  });
});

describe("date ranges", () => {
  it("builds the presets from today's date (week starts Monday by default)", () => {
    // 2026-12-22 is a Tuesday
    expect(presetRange("today", "2026-12-22")).toEqual({ from: "2026-12-22", to: "2026-12-22" });
    expect(presetRange("this_week", "2026-12-22")).toEqual({ from: "2026-12-21", to: "2026-12-27" });
    expect(presetRange("last_week", "2026-12-22")).toEqual({ from: "2026-12-14", to: "2026-12-20" });
    expect(presetRange("this_week", "2026-12-22", 7)).toEqual({ from: "2026-12-20", to: "2026-12-26" });
    expect(presetRange("this_week", "2026-12-27")).toEqual({ from: "2026-12-21", to: "2026-12-27" }); // Sunday
    expect(presetRange("this_month", "2026-02-10")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(presetRange("last_month", "2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(presetRange("last_month", "2026-01-05")).toEqual({ from: "2025-12-01", to: "2025-12-31" });
    expect(presetRange("all", "2026-12-22")).toBeNull();
  });
  it("checks custom dates", () => {
    expect(isDay("2026-02-29")).toBe(false);
    expect(isDay("2028-02-29")).toBe(true);
    expect(isDay("2026-13-01")).toBe(false);
    expect(isDay("26-01-01")).toBe(false);
  });
  it("says when the source does not cover the whole range", () => {
    const f = "2026-11-03", l = "2026-12-04";
    expect(coverage({ from: "2026-11-01", to: "2026-11-30" }, f, l)).toEqual({ none: false, startsBefore: true, endsAfter: false });
    expect(coverage({ from: "2026-12-01", to: "2026-12-31" }, f, l)).toEqual({ none: false, startsBefore: false, endsAfter: true });
    expect(coverage({ from: "2027-01-01", to: "2027-01-31" }, f, l)).toEqual({ none: true, startsBefore: false, endsAfter: false });
    expect(coverage(null, f, l).none).toBe(false);
    expect(coverage(null, null, null).none).toBe(true);
  });
  it("includes both end days", () => {
    const r = { from: "2026-11-05", to: "2026-11-05" };
    expect(inRange("2026-11-05 00:00:00", r)).toBe(true);
    expect(inRange("2026-11-05 23:59:59", r)).toBe(true);
    expect(inRange("2026-11-06 00:00:00", r)).toBe(false);
  });
});

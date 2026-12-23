import { describe, expect, it } from "vitest";
import { buildTable, hideColumns, sortReport, type Report } from "../src/pages/Reports";

const t = (k: string) => k;
const row = (code: string, department: string | null, lateDays: number, attendance: number | null) => ({ code, name: code, department, people: 1, presentDays: 1, absentDays: 0, leaveDays: 0, paidDays: 1,
  lateDays, lateMinutes: 0, earlyMinutes: 0, payableMinutes: 480, otMinutes: 0, toCheck: 0, attendance, averageMinutes: 480 });
const report: Report = { kind: "summary", from: "2026-12-01", to: "2026-12-31", company: "X", generatedAt: "", rows: [row("E10", "Packing", 1, 90), row("E9", null, 3, null), row("E2", "Cutting", 2, 100)] };
const codes = (r: Report) => r.rows.map((x) => x.code);

describe("report order and columns", () => {
  it("codes sort as people read them, and numbers as numbers", () => {
    expect(codes(sortReport(report, "code", false))).toEqual(["E2", "E9", "E10"]);
    expect(codes(sortReport(report, "lateDays", true))).toEqual(["E9", "E2", "E10"]);
  });
  it("empty values come last in both directions", () => {
    expect(codes(sortReport(report, "attendance", false)).at(-1)).toBe("E9");
    expect(codes(sortReport(report, "attendance", true)).at(-1)).toBe("E9");
  });
  it("a hidden column leaves the headings and every row together", () => {
    const full = buildTable(report, t, "en-IN"), cut = hideColumns(full, ["department", "lateDays"]);
    expect(cut.columns.length).toBe(full.columns.length - 2);
    expect(cut.columns.some((c) => c.key === "department")).toBe(false);
    for (const r of cut.rows) expect(r.length).toBe(cut.columns.length);
    expect(cut.rows[0]![cut.columns.findIndex((c) => c.key === "attendance")]).toBe(90);
  });
  it("status colours stay beside their column", () => {
    const daily = buildTable({ ...report, kind: "daily", rows: [{ code: "E1", name: "A", department: null, date: "2026-12-01", shift: "", status: "absent", firstIn: null, lastOut: null, workedMinutes: 0, breakMinutes: 0, payableMinutes: 0, lateMinutes: 0, earlyMinutes: 0, otMinutes: 0, otApprovedMinutes: null, exceptions: [] }] }, t, "en-IN");
    for (const x of [daily, hideColumns(daily, ["shift", "firstIn"])]) expect(x.tones![0]![x.columns.findIndex((c) => c.key === "status")]).toBe("absent");
  });
});

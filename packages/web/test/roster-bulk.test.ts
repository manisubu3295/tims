import { describe, expect, it } from "vitest";
import { changes, painted, shortNames, withDraft, type RosterDay } from "../src/pages/Roster";
import { guessPunch } from "../src/pages/BulkFix";
import { buildTable, hideColumns, withDays, type Report } from "../src/pages/Reports";
import type { Shift } from "../src/api";

const day = (p: Partial<RosterDay> = {}): RosterDay => ({ date: "2026-11-02", employed: true, planned: false, off: false, shiftIds: ["a"], auto: false, corrected: false, usual: { off: false, shiftIds: ["a"] }, holiday: null, leave: null, locked: false, ...p });
describe("roster", () => {
  it("a planned day set back to usual shows the usual shift again", () => {
    const d = day({ planned: true, off: true, shiftIds: [] });
    expect(painted(d, "usual")).toEqual({ off: false, shiftIds: ["a"], planned: false });
    expect(changes(d, "off")).toBe(false); expect(changes(d, "usual")).toBe(true); expect(changes(day(), "usual")).toBe(false);
  });
  it("coverage counts unsaved changes, without losing anyone", () => {
    const rows = [{ employee: { id: "1", code: "1", name: "A", department: null }, days: [day()] }];
    const c = withDraft([{ date: "2026-11-02", shifts: { a: 3 }, off: 1, leave: 0, none: 0 }], rows, new Map([["1|2026-11-02", "b"]])).get("2026-11-02")!;
    expect([c.get("a"), c.get("b"), c.get("off")]).toEqual([2, 1, 1]);
  });
  it("short names tell shifts apart", () => {
    expect(shortNames(["General", "Night"])).toEqual(["G", "N"]);
    expect(new Set(shortNames(["Shift A", "Shift B", "Shift C"])).size).toBe(3);
  });
});
describe("correcting many days", () => {
  const shift = { id: "n", start: "22:00", end: "06:00", crossesMidnight: true } as Shift, m = new Map([["n", shift]]);
  const item = (at: string) => ({ employee: { id: "1", code: "1", name: "A" }, date: "2026-11-02", punches: [at], shiftIds: ["n"], exceptions: [] });
  it("suggests the other end of the shift, the next morning for a night shift", () => {
    expect(guessPunch(item("2026-11-02 21:58:00"), m)).toEqual({ time: "06:00", nextDay: true, direction: "out" });
    expect(guessPunch(item("2026-11-03 06:02:00"), m)).toEqual({ time: "22:00", nextDay: false, direction: "in" });
  });
  it("suggests nothing when the shift is not known", () => expect(guessPunch({ ...item("2026-11-02 21:58:00"), shiftIds: [] }, m).time).toBe(""));
});
describe("a day opened from a report", () => {
  it("stays with its own figure when a column is hidden", () => {
    const d = (date: string) => ({ date, status: "present", firstIn: null, lastOut: null, payableMinutes: 0 });
    const totals = { presentDays: 2, absentDays: 0, leaveDays: 0, weeklyOffs: 0, holidays: 0, paidDays: 2, otMinutes: 0, lateDays: 0 };
    const r = { kind: "muster", from: "2026-11-01", to: "2026-11-02", company: "", generatedAt: "", rows: [{ employeeId: "e", code: "1", name: "A", days: [d("2026-11-01"), d("2026-11-02")], totals }] } as Report;
    const full = withDays(r, buildTable(r, (k) => k, "en-IN")), cut = hideColumns(full, ["name"]);
    for (const x of [full, cut]) expect(x.cellDays![0]![x.columns.findIndex((c) => c.label === "2")]).toEqual({ employeeId: "e", date: "2026-11-02" });
    expect(cut.columns.length).toBeLessThan(full.columns.length);
    expect(full.cellDays![0]!.filter(Boolean)).toHaveLength(2);
  });
});

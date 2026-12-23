import { describe, it, expect } from "vitest";
import { leaveBalance, leaveCredit, type LeaveTerms, type LeaveYear } from "../src";

const always = { joinedOn: null, leftOn: null };
const T = (x: Partial<LeaveTerms>): LeaveTerms => ({ yearlyDays: 12, accrual: "yearly", carryMax: null, balanceFrom: null, ...x });
const years = (o: Record<number, Partial<LeaveYear>>) => new Map(Object.entries(o).map(([y, v]) => [Number(y), { taken: 0, adjusted: 0, ...v }]));

describe("leave balance", () => {
  it("as before: the whole allowance in January, nothing carried", () => {
    expect(leaveBalance(T({}), always, years({ 2025: { taken: 2 }, 2026: { taken: 4.5 } }), 2026, "2026-02-01")).toEqual({ carried: 0, credited: 12, adjusted: 0, taken: 4.5, left: 7.5 });
  });
  it("no allowance: only what was taken", () => {
    expect(leaveBalance(T({ yearlyDays: null }), always, years({ 2026: { taken: 3 } }), 2026, "2026-02-01")).toMatchObject({ taken: 3, left: null });
  });
  it("monthly: a twelfth from the first day of each month", () => {
    const m = T({ accrual: "monthly", yearlyDays: 15 });
    expect(leaveCredit(m, always, 2026, "2026-01-01")).toBe(1.25);
    expect(leaveCredit(m, always, 2026, "2026-11-30")).toBe(13.75);
    expect(leaveCredit(m, always, 2025, "2026-11-30")).toBe(15);
    expect(leaveCredit(m, always, 2027, "2026-11-30")).toBe(0);
  });
  it("monthly: joining and leaving months count when employed on the 15th", () => {
    const m = T({ accrual: "monthly" });
    expect(leaveCredit(m, { joinedOn: "2026-06-15", leftOn: null }, 2026, "2026-12-31")).toBe(7);
    expect(leaveCredit(m, { joinedOn: "2026-06-16", leftOn: null }, 2026, "2026-12-31")).toBe(6);
    expect(leaveCredit(m, { joinedOn: null, leftOn: "2026-03-14" }, 2026, "2026-12-31")).toBe(2);
  });
  it("carries unused days up to the limit, year after year", () => {
    const c = T({ carryMax: 6, balanceFrom: 2025 });
    expect(leaveBalance(c, always, years({ 2025: { taken: 4 } }), 2026, "2026-01-10")).toMatchObject({ carried: 6, left: 18 });
    expect(leaveBalance(c, always, years({ 2025: { taken: 10 } }), 2026, "2026-01-10")).toMatchObject({ carried: 2, left: 14 });
    expect(leaveBalance(c, always, years({ 2025: { taken: 10 }, 2026: { taken: 13 } }), 2027, "2027-01-10")).toMatchObject({ carried: 1, left: 13 });
  });
  it("never carries from years before balances were kept, nor a debt", () => {
    const c = T({ carryMax: 6, balanceFrom: 2026 });
    expect(leaveBalance(c, always, years({}), 2026, "2026-05-01").carried).toBe(0);
    expect(leaveBalance(c, always, years({ 2026: { taken: 14 } }), 2027, "2027-01-01")).toMatchObject({ carried: 0, left: 12 });
  });
  it("an opening balance counts, and is carried like any other day", () => {
    const c = T({ carryMax: 30, balanceFrom: 2026 });
    expect(leaveBalance(c, always, years({ 2026: { adjusted: 5, taken: 10 } }), 2026, "2026-12-01").left).toBe(7);
    expect(leaveBalance(c, always, years({ 2026: { adjusted: 5, taken: 10 } }), 2027, "2027-01-01").carried).toBe(7);
  });
});

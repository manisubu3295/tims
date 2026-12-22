// Turning stored settings into the engine's input: rules by scope and effective date, the shift plan for a day,
// and pay periods. Pure, so it is tested without a database.
import { addDays, daySec } from "./engine";
import type { DayPlan, Rules, Shift } from "./types";
import { DEFAULT_RULES } from "./types";

export type Scope = "company" | "site" | "department" | "employee";
export const SCOPES: readonly Scope[] = ["company", "site", "department", "employee"];
export interface Who { id: string; site: string | null; department: string | null }

const scopeValue = (scope: Scope, w: Who) => scope === "company" ? "" : scope === "site" ? w.site : scope === "department" ? w.department : w.id;
const matches = (scope: Scope, value: string, w: Who) => {
  const v = scopeValue(scope, w);
  return v !== null && v !== undefined && (scope === "company" || v.toLowerCase() === value.toLowerCase());
};

export interface RuleRow { scope: Scope; scopeValue: string; effectiveFrom: string; rules: Partial<Rules> }

/** Company, then site, then department, then employee: each the latest row in effect on `day`; later keys win. */
export function resolveRules(rows: RuleRow[], who: Who, day: string): Rules {
  let r: Rules = { ...DEFAULT_RULES, overtime: { ...DEFAULT_RULES.overtime } };
  for (const scope of SCOPES) {
    const row = rows.filter((x) => x.scope === scope && x.effectiveFrom <= day && matches(scope, x.scopeValue, who))
      .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))[0];
    if (row) r = { ...r, ...row.rules, overtime: { ...r.overtime, ...(row.rules.overtime ?? {}) } };
  }
  return r;
}

export interface AssignmentRow {
  id: string; scope: Scope; scopeValue: string; kind: "fixed" | "double" | "rotation" | "auto";
  shiftIds: string[]; rotationStart: string | null; effectiveFrom: string; effectiveTo: string | null;
}

/** The most specific assignment in effect on the day (employee > department > site > company); latest start wins. */
export function assignmentFor(rows: AssignmentRow[], who: Who, day: string): AssignmentRow | null {
  for (const scope of [...SCOPES].reverse()) {
    const hit = rows.filter((a) => a.scope === scope && a.effectiveFrom <= day && (!a.effectiveTo || a.effectiveTo >= day) && matches(scope, a.scopeValue, who))
      .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))[0];
    if (hit) return hit;
  }
  return null;
}

/** The day's plan. HR's "use this shift today" correction replaces everything else. */
export function planFor(a: AssignmentRow | null, shifts: Map<string, Shift>, day: string, overrideShiftId?: string | null): DayPlan {
  const get = (id: string) => shifts.get(id);
  if (overrideShiftId && get(overrideShiftId)) return { kind: "fixed", shifts: [get(overrideShiftId)!] };
  if (!a) return { kind: "none" };
  const list = a.shiftIds.map(get).filter((s): s is Shift => !!s);
  if (!list.length) return { kind: "none" };
  switch (a.kind) {
    case "fixed": return { kind: "fixed", shifts: [list[0]!] };
    case "double": return { kind: "fixed", shifts: list.slice(0, 2) };
    case "auto": return { kind: "auto", candidates: list };
    case "rotation": {
      const weeks = Math.floor((daySec(day) - daySec(a.rotationStart!)) / (7 * 86400));
      const i = ((weeks % list.length) + list.length) % list.length;
      return { kind: "fixed", shifts: [list[i]!] };
    }
  }
}

export interface PayGroupRow {
  frequency: "weekly" | "biweekly" | "semi_monthly" | "monthly" | "custom";
  weekStart: number;                                   // weekly: 1 = Monday
  monthStart: number;                                  // monthly: 26 = 26th to 25th
  anchor?: string | null;                              // every two weeks: the first day of any one period
  customPeriods?: { from: string; to: string }[];      // custom dates, entered by the Admin
  payDayOffset?: number;                               // pay day, in days after the period ends
}

/** Custom dates have no rule: a day outside every entered period belongs to none. */
export class NoPeriod extends Error { constructor() { super("no_pay_period"); } }

/** The pay period holding `day`. */
export function periodFor(g: PayGroupRow, day: string): { from: string; to: string } {
  const dow = new Date(daySec(day) * 1000).getUTCDay();             // 0 = Sunday
  if (g.frequency === "weekly") {
    const from = addDays(day, -((dow - (g.weekStart % 7) + 7) % 7));
    return { from, to: addDays(from, 6) };
  }
  if (g.frequency === "biweekly") {
    if (!g.anchor) throw new NoPeriod();
    const n = Math.round((daySec(day) - daySec(g.anchor)) / 86400);
    const from = addDays(day, -(((n % 14) + 14) % 14));
    return { from, to: addDays(from, 13) };
  }
  if (g.frequency === "custom") {
    const p = g.customPeriods?.find((x) => x.from <= day && x.to >= day);
    if (!p) throw new NoPeriod();
    return { from: p.from, to: p.to };
  }
  const [y, m, d] = [+day.slice(0, 4), +day.slice(5, 7), +day.slice(8, 10)];
  const iso = (x: Date) => x.toISOString().slice(0, 10);
  if (g.frequency === "semi_monthly") {
    return d <= 15 ? { from: iso(new Date(Date.UTC(y, m - 1, 1))), to: iso(new Date(Date.UTC(y, m - 1, 15))) }
      : { from: iso(new Date(Date.UTC(y, m - 1, 16))), to: iso(new Date(Date.UTC(y, m, 0))) };
  }
  const startMonth = d >= g.monthStart ? m : m - 1;                   // the month the period starts in
  return { from: iso(new Date(Date.UTC(y, startMonth - 1, g.monthStart))), to: iso(new Date(Date.UTC(y, startMonth, g.monthStart - 1))) };
}

/** Periods from the one holding `from` to the one holding `to`, in order. */
export function periodsBetween(g: PayGroupRow, from: string, to: string): { from: string; to: string }[] {
  if (g.frequency === "custom") {
    return (g.customPeriods ?? []).filter((p) => p.to >= from && p.from <= to).map((p) => ({ from: p.from, to: p.to })).sort((a, b) => (a.from < b.from ? -1 : 1));
  }
  const out: { from: string; to: string }[] = [];
  let p = periodFor(g, from);
  while (p.from <= to) { out.push(p); p = periodFor(g, addDays(p.to, 1)); }
  return out;
}

/** Pay day, and this run's place among the runs paid in the same calendar month (a month can hold five pay days). */
export function runInMonth(g: PayGroupRow, period: { from: string; to: string }): { payDay: string; index: number; count: number } {
  const off = g.payDayOffset ?? 0, payDay = addDays(period.to, off), month = payDay.slice(0, 7);
  const near = periodsBetween(g, addDays(period.from, -70 - off), addDays(period.to, 70)).filter((p) => addDays(p.to, off).slice(0, 7) === month);
  return { payDay, index: near.findIndex((p) => p.from === period.from) + 1, count: near.length };
}

/** Measured breaks need punches in and out; first-and-last pairing cannot see them (spec: settings must block it). */
export function pairingConflict(shiftsWithMeasuredBreaks: string[], firstLastMachines: string[]): string | null {
  if (shiftsWithMeasuredBreaks.length && firstLastMachines.length) return "measured_break_needs_alternate";
  return null;
}

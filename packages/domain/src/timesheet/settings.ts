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

export interface PayGroupRow { frequency: "weekly" | "monthly"; weekStart: number; monthStart: number }

/** The pay period holding `day`. Weekly: from the week-start day. Monthly: from monthStart (26 = 26th to 25th). */
export function periodFor(g: PayGroupRow, day: string): { from: string; to: string } {
  if (g.frequency === "weekly") {
    const dow = new Date(daySec(day) * 1000).getUTCDay();           // 0 = Sunday
    const back = (dow - (g.weekStart % 7) + 7) % 7;
    const from = addDays(day, -back);
    return { from, to: addDays(from, 6) };
  }
  const [y, m, d] = [+day.slice(0, 4), +day.slice(5, 7), +day.slice(8, 10)];
  const startMonth = d >= g.monthStart ? m : m - 1;                   // the month the period starts in
  const start = new Date(Date.UTC(y, startMonth - 1, g.monthStart));
  const end = new Date(Date.UTC(y, startMonth, g.monthStart - 1));
  const iso = (x: Date) => x.toISOString().slice(0, 10);
  return { from: iso(start), to: iso(end) };
}

/** Periods from the one holding `from` to the one holding `to`, in order. */
export function periodsBetween(g: PayGroupRow, from: string, to: string): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  let p = periodFor(g, from);
  while (p.from <= to) { out.push(p); p = periodFor(g, addDays(p.to, 1)); }
  return out;
}

/** Measured breaks need punches in and out; first-and-last pairing cannot see them (spec: settings must block it). */
export function pairingConflict(shiftsWithMeasuredBreaks: string[], firstLastMachines: string[]): string | null {
  if (shiftsWithMeasuredBreaks.length && firstLastMachines.length) return "measured_break_needs_alternate";
  return null;
}

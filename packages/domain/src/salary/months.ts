// Reports by calendar month. A pay run is never cut; only the report shares its amounts between months.
import { Num } from "@tims/formula";
import type { SalaryInput } from "./types";

export interface MonthShare { month: string; gross: string; deductions: string; net: string }

/**
 * Shares one payslip between the calendar months its period touches, by paid days in each month
 * (by employed days when there are no paid days, and by calendar days when there are neither).
 * The shares always add up to exactly the payslip.
 */
export function splitByMonth(input: Pick<SalaryInput, "from" | "to" | "days" | "paidElsewhere">, pay: { gross: string; deductions: string }): MonthShare[] {
  const skip = new Set(input.paidElsewhere);
  const days = input.days.filter((d) => d.date >= input.from && d.date <= input.to);
  const weigh = (w: (d: (typeof days)[number]) => number) => {
    const m = new Map<string, Num>();
    for (const d of days) { const k = d.date.slice(0, 7); m.set(k, (m.get(k) ?? Num.of(0)).add(Num.of(w(d)))); }
    return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  };
  const total = (l: [string, Num][]) => l.reduce((a, [, n]) => a.add(n), Num.of(0));
  let w = weigh((d) => (skip.has(d.date) ? 0 : d.dayValue + (d.leavePaid ? d.leaveValue : 0)));
  if (total(w).isZero()) w = weigh((d) => (skip.has(d.date) || d.status === "not_employed" ? 0 : 1));
  if (total(w).isZero()) w = weigh(() => 1);
  if (!w.length) w = [[input.to.slice(0, 7), Num.of(1)]];
  const all = total(w), gross = Num.of(pay.gross), ded = Num.of(pay.deductions);
  const out: MonthShare[] = [];
  let run = Num.of(0), g0 = Num.of(0), d0 = Num.of(0);
  w.forEach(([month, n], i) => {
    run = run.add(n);
    const upTo = (x: Num) => (i === w.length - 1 ? x : x.mul(run).div(all).round(2));
    const g = upTo(gross), d = upTo(ded), gs = g.sub(g0), ds = d.sub(d0);
    g0 = g; d0 = d;
    out.push({ month, gross: gs.fixed(2), deductions: ds.fixed(2), net: gs.sub(ds).fixed(2) });
  });
  return out;
}

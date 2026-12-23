// Leave balances for a list of people, from the stored types, entries and changes.
import type { Pool, PoolClient } from "pg";
import { DEFAULT_TENANT_ID, leaveBalance, type LeaveBalance, type LeaveTerms, type LeaveYear } from "@tims/domain";

export interface TypeBalance extends LeaveBalance { typeId: string; name: string; paid: boolean; yearlyDays: number | null }

export async function leaveBalances(db: Pool | PoolClient, ids: string[], year: number, today: string): Promise<Map<string, TypeBalance[]>> {
  const [types, people, taken, adjusted] = await Promise.all([
    db.query(`SELECT id, name, paid, yearly_days::float "yearlyDays", accrual, carry_max::float "carryMax", balance_from "balanceFrom" FROM leave_type WHERE tenant_id = $1 AND active ORDER BY lower(name)`, [DEFAULT_TENANT_ID]),
    db.query(`SELECT id, to_char(joined_on, 'YYYY-MM-DD') "joinedOn", to_char(left_on, 'YYYY-MM-DD') "leftOn" FROM employee WHERE tenant_id = $1 AND id = ANY($2)`, [DEFAULT_TENANT_ID, ids]),
    db.query(`SELECT employee_id e, type_id t, extract(year FROM day)::int y, sum(CASE WHEN half THEN 0.5 ELSE 1 END)::float n FROM leave_entry WHERE employee_id = ANY($1) GROUP BY 1, 2, 3`, [ids]),
    db.query(`SELECT employee_id e, type_id t, year y, sum(days)::float n FROM leave_adjustment WHERE employee_id = ANY($1) GROUP BY 1, 2, 3`, [ids]),
  ]);
  const by = new Map<string, Map<number, LeaveYear>>();
  const at = (r: { e: string; t: string; y: number }) => {
    const k = `${r.e}|${r.t}`, m = by.get(k) ?? new Map<number, LeaveYear>(), v = m.get(r.y) ?? { taken: 0, adjusted: 0 };
    by.set(k, m); m.set(r.y, v);
    return v;
  };
  for (const r of taken.rows) at(r).taken = r.n;
  for (const r of adjusted.rows) at(r).adjusted = r.n;
  return new Map(people.rows.map((p) => [p.id, types.rows.map((t: LeaveTerms & { id: string; name: string; paid: boolean }) => ({
    typeId: t.id, name: t.name, paid: t.paid, yearlyDays: t.yearlyDays, ...leaveBalance(t, p, by.get(`${p.id}|${t.id}`) ?? new Map(), year, today) }))]));
}

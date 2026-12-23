import { Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import {
  BLOCKING_SALARY, DEFAULT_TENANT_ID, addDays, calculatePayslip, cutWeeks, priceLateChanges, resolveRules, runInMonth,
  type AdvanceDue, type Component, type DayResult, type EmployeeInput, type EmployeeResult, type LateChange, type OneOff, type PayLine,
  type PayslipResult, type SalaryInput, type SalaryIssue, type SalaryTerms, type Structure, type WeekResult,
} from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError } from "../errors";
import { auditSql } from "../audit.service";
import type { SessionUser } from "../auth/session";
import { TimesheetService } from "../timesheet/timesheet.service";
import { loadRoster, loadSettings, rosterRules } from "../timesheet/load";

type Db = Pool | PoolClient;
const iso = (c: string) => `to_char(${c}, 'YYYY-MM-DD')`;

export interface RunRow {
  id: string; payGroupId: string; payGroup: string; lockId: string; from: string; to: string; payDay: string; index: number; count: number;
  status: "draft" | "approved"; weeklyOtApproved: boolean; approvedAt: string | null; approvedBy: string | null; frequency: SalaryInput["frequency"];
}

const CHECKLIST_SQL = `SELECT count(*)::int n FROM app_setting WHERE tenant_id = $1 AND key LIKE 'checklist.%' AND NOT confirmed`;

@Injectable()
export class SalaryService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(TimesheetService) private readonly ts: TimesheetService) {}

  async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
    catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
  }

  /** Structures with their components in order. Money and rates stay decimal text all the way. */
  async structures(db: Db): Promise<Map<string, Structure>> {
    const [s, c] = [
      await db.query(`SELECT * FROM salary_structure WHERE tenant_id = $1`, [DEFAULT_TENANT_ID]),
      await db.query(`SELECT x.structure_id, c.* FROM salary_structure_component x JOIN salary_component c ON c.id = x.component_id
                       WHERE c.tenant_id = $1 AND c.active ORDER BY x.sort`, [DEFAULT_TENANT_ID]),
    ];
    const comps = new Map<string, Component[]>();
    for (const r of c.rows) {
      const list = comps.get(r.structure_id) ?? [];
      list.push({ code: r.code, name: r.name, type: r.type, formula: r.formula, value: r.value, rounding: r.rounding, timing: r.timing, showOnPayslip: r.show_on_payslip });
      comps.set(r.structure_id, list);
    }
    return new Map(s.rows.map((r): [string, Structure] => [r.id, {
      id: r.id, name: r.name, components: comps.get(r.id) ?? [], dayBasis: r.day_basis, fixedDays: r.fixed_days, hoursPerDay: r.hours_per_day,
      paidWeeklyOff: r.paid_weekly_off, paidHoliday: r.paid_holiday, otRates: { normal: r.ot_rate_normal, off: r.ot_rate_off, holiday: r.ot_rate_holiday },
    }]));
  }

  async terms(db: Db, employeeIds: string[], to: string): Promise<Map<string, SalaryTerms[]>> {
    const structures = await this.structures(db);
    const fields = (await db.query("SELECT code FROM salary_field WHERE tenant_id = $1", [DEFAULT_TENANT_ID])).rows.map((x) => x.code as string);
    const r = await db.query(`SELECT employee_id, ${iso("effective_from")} ef, type, amount, structure_id, component_values, fields
                                FROM employee_salary WHERE employee_id = ANY($1) AND effective_from <= $2 ORDER BY effective_from`, [employeeIds, to]);
    const out = new Map<string, SalaryTerms[]>();
    for (const x of r.rows) {
      const list = out.get(x.employee_id) ?? [];
      // a custom field nobody filled in counts as 0, so a formula using it still works
      list.push({ effectiveFrom: x.ef, type: x.type, amount: x.amount, structure: structures.get(x.structure_id)!, values: x.component_values,
        fields: { ...Object.fromEntries(fields.map((f) => [f, "0"])), ...x.fields } });
      out.set(x.employee_id, list);
    }
    return out;
  }

  async run(db: Db, id: string, lock = false): Promise<RunRow> {
    const r = await db.query(
      `SELECT r.id, r.pay_group_id "payGroupId", g.name "payGroup", g.frequency, r.lock_id "lockId", ${iso("r.from_day")} "from", ${iso("r.to_day")} "to", ${iso("r.pay_day")} "payDay",
              r.run_index "index", r.run_count "count", r.status, r.weekly_ot_approved "weeklyOtApproved", r.approved_at "approvedAt",
              (SELECT display_name FROM app_user u WHERE u.id = r.approved_by) "approvedBy"
         FROM salary_run r JOIN pay_group g ON g.id = r.pay_group_id WHERE r.id = $1 AND g.tenant_id = $2${lock ? " FOR UPDATE OF r" : ""}`, [id, DEFAULT_TENANT_ID]);
    if (!r.rows[0]) throw new AppError("not_found", 404);
    return r.rows[0];
  }

  /** A run that can still change. Holds the row, so two people cannot change or approve it at the same moment. */
  async draft(c: PoolClient, id: string): Promise<RunRow> {
    const r = await this.run(c, id, true);
    if (r.status !== "draft") throw new AppError("salary_run_approved", 409);
    return r;
  }

  async create(me: SessionUser, lockId: string) {
    return this.tx(async (c) => {
      const l = (await c.query(`SELECT id, pay_group_id, ${iso("from_day")} "from", ${iso("to_day")} "to" FROM period_lock WHERE id = $1 FOR UPDATE`, [lockId])).rows[0];
      if (!l) throw new AppError("not_found", 404);
      if ((await c.query("SELECT 1 FROM salary_run WHERE lock_id = $1", [lockId])).rowCount) throw new AppError("salary_run_exists", 409);
      const g = (await this.ts.payGroups(c)).find((x) => x.id === l.pay_group_id)!;
      const m = runInMonth(g, l);
      const id = (await c.query(
        `INSERT INTO salary_run (pay_group_id, lock_id, from_day, to_day, pay_day, run_index, run_count, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [g.id, lockId, l.from, l.to, m.payDay, m.index, m.count, me.id])).rows[0].id as string;
      await this.calculate(c, await this.run(c, id));
      await auditSql(c, "salary.run_created", me, { type: "salary_run", id }, { payGroup: g.name, from: l.from, to: l.to });
      return { id };
    });
  }

  /** Work out the draft again: everyone, or only the people whose entries changed. */
  async calculate(c: PoolClient, run: RunRow, only?: string[]): Promise<void> {
    const saved = await c.query(`SELECT employee_id id, input, result FROM period_lock_employee WHERE lock_id = $1 AND ($2::uuid[] IS NULL OR employee_id = ANY($2))`, [run.lockId, only ?? null]);
    const ids = saved.rows.map((r) => r.id as string);
    if (!ids.length) return;
    const terms = await this.terms(c, ids, run.to);
    const by = async <T extends { employeeId: string }>(sql: string, args: unknown[]): Promise<Map<string, T[]>> => {
      const m = new Map<string, T[]>();
      for (const x of (await c.query(sql, args)).rows as T[]) { const l = m.get(x.employeeId); if (l) l.push(x); else m.set(x.employeeId, [x]); }
      return m;
    };
    const oneOffs = await by<OneOff & { employeeId: string }>(`SELECT employee_id "employeeId", id, type, name, amount, reason FROM salary_one_off WHERE run_id = $1 ORDER BY created_at`, [run.id]);
    const pieces = await by<{ employeeId: string; amount: string }>(`SELECT employee_id "employeeId", amount FROM salary_piece WHERE run_id = $1`, [run.id]);
    const advances = await by<AdvanceDue & { employeeId: string }>(
      `SELECT a.employee_id "employeeId", a.id, a.name, a.per_run "perRun", a.amount - coalesce(sum(v.amount), 0) balance,
              EXISTS (SELECT 1 FROM advance_skip s WHERE s.run_id = $1 AND s.advance_id = a.id) skipped
         FROM advance a LEFT JOIN advance_recovery v ON v.advance_id = a.id AND v.run_id <> $1
        WHERE a.employee_id = ANY($2) AND a.given_on <= $3 GROUP BY a.id HAVING a.amount > coalesce(sum(v.amount), 0) ORDER BY a.given_on, a.created_at`, [run.id, ids, run.to]);
    const others = await by<{ employeeId: string; from: string; to: string; skip: string[] }>(
      `SELECT p.employee_id "employeeId", ${iso("r.from_day")} "from", ${iso("r.to_day")} "to", p.input->'paidElsewhere' skip
         FROM payslip p JOIN salary_run r ON r.id = p.run_id WHERE r.status = 'approved' AND r.id <> $1 AND p.employee_id = ANY($2) AND r.from_day <= $3 ORDER BY r.to_day`,
      [run.id, ids, run.to]);
    const late = await this.lateChanges(c, run, ids);
    const working = await this.workingDays(c, run, [...terms.values()].flat(), saved.rows);

    const out: { id: string; input: SalaryInput; result: PayslipResult }[] = [];
    for (const [n, row] of saved.rows.entries()) {
      if (n && n % 100 === 0) await new Promise((r) => setImmediate(r));       // keep the screens answering during a large run
      const res = row.result as EmployeeResult, inDays = (row.input as { input: Omit<EmployeeInput, "punches"> }).input.days;
      const rules = inDays.at(-1)?.rules;
      const mine = others.get(row.id) ?? [];
      const paidElsewhere = [...new Set(mine.flatMap((o) => { const d: string[] = []; for (let x = o.from < run.from ? run.from : o.from; x <= o.to && x <= run.to; x = addDays(x, 1)) if (!o.skip.includes(x)) d.push(x); return d; }))].sort();
      const input: SalaryInput = {
        employeeId: row.id, from: run.from, to: run.to, frequency: run.frequency, run: { index: run.index, count: run.count }, terms: terms.get(row.id) ?? [],
        days: res.days, weeks: res.weeks, paidElsewhere, weeklyOt: { needsApproval: rules?.overtime.requireApproval ?? true, approved: run.weeklyOtApproved },
        workingDays: working.get(row.id) ?? {}, pieceAmount: pieces.get(row.id)?.[0]?.amount ?? null,
      };
      const issues: SalaryIssue[] = [];
      if (rules?.overtime.basis === "weekly") for (const from of cutWeeks(input)) issues.push({ code: "weekly_ot_split_week", detail: { from } });
      const before = mine.filter((o) => o.to < run.from).at(-1);
      if (before && addDays(before.to, 1) < run.from) issues.push({ code: "days_not_paid", detail: { from: addDays(before.to, 1), to: addDays(run.from, -1) } });
      const l = late.get(row.id);
      issues.push(...(l?.issues ?? []));
      out.push({ id: row.id, input, result: calculatePayslip(input, { oneOffs: oneOffs.get(row.id) ?? [], advances: advances.get(row.id) ?? [], adjustments: l?.lines ?? [], issues }) });
    }
    const blocking = (r: PayslipResult) => r.issues.filter((i) => BLOCKING_SALARY.includes(i.code)).length;
    await c.query("DELETE FROM payslip WHERE run_id = $1 AND employee_id = ANY($2)", [run.id, ids]);
    for (let i = 0; i < out.length; i += 200) {
      const b = out.slice(i, i + 200);
      await c.query(
        `INSERT INTO payslip (run_id, employee_id, input, result, gross, deductions, net, blocking, warnings)
         SELECT $1, * FROM unnest($2::uuid[], $3::jsonb[], $4::jsonb[], $5::numeric[], $6::numeric[], $7::numeric[], $8::int[], $9::int[])`,
        [run.id, b.map((x) => x.id), b.map((x) => JSON.stringify(x.input)), b.map((x) => JSON.stringify(x.result)), b.map((x) => x.result.gross),
          b.map((x) => x.result.deductions), b.map((x) => x.result.net), b.map((x) => blocking(x.result)), b.map((x) => x.result.issues.length - blocking(x.result))]);
    }
  }

  /** Late-punch adjustments this period's lock carried, priced by the rules of the payslip that first paid those days. */
  private async lateChanges(c: PoolClient, run: RunRow, ids: string[]): Promise<Map<string, { lines: PayLine[]; issues: SalaryIssue[] }>> {
    const r = await c.query(
      `SELECT a.employee_id "employeeId", a.lock_id "lockId", ${iso("a.original_day")} "originalDay", a.delta->>'scope' scope, a.after, a.carried_by = $1 "now"
         FROM timesheet_adjustment a
        WHERE a.employee_id = ANY($2) AND a.carried_by IS NOT NULL
          AND (a.carried_by = $1 OR (SELECT to_day FROM period_lock WHERE id = a.carried_by) < $3)
          AND EXISTS (SELECT 1 FROM timesheet_adjustment n WHERE n.carried_by = $1 AND n.employee_id = a.employee_id AND n.lock_id = a.lock_id)
        ORDER BY a.created_at, a.original_day, scope`, [run.lockId, ids, run.from]);
    const out = new Map<string, { lines: PayLine[]; issues: SalaryIssue[] }>();
    if (!r.rowCount) return out;
    const paid = await c.query(`SELECT p.employee_id, r.lock_id, p.input FROM payslip p JOIN salary_run r ON r.id = p.run_id WHERE r.status = 'approved' AND r.lock_id = ANY($1) AND p.employee_id = ANY($2)`,
      [[...new Set(r.rows.map((x) => x.lockId))], ids]);
    const inputs = new Map(paid.rows.map((x) => [`${x.employee_id}|${x.lock_id}`, x.input as SalaryInput]));
    const groups = Map.groupBy(r.rows, (x) => `${x.employeeId}|${x.lockId}`);
    for (const [key, rows] of groups) {
      const e = out.get(rows[0].employeeId) ?? { lines: [], issues: [] };
      out.set(rows[0].employeeId, e);
      const toChange = (x: { originalDay: string; scope: string; after: unknown }): LateChange =>
        x.scope === "week" ? { originalDay: x.originalDay, week: x.after as WeekResult } : { originalDay: x.originalDay, day: x.after as DayResult };
      const input = inputs.get(key), now = rows.filter((x) => x.now);
      if (!input) { for (const x of now) e.issues.push({ code: "adjustment_without_payslip", detail: { day: x.originalDay } }); continue; }
      e.lines.push(...priceLateChanges(input, rows.filter((x) => !x.now).map(toChange), now.map(toChange)));
    }
    return out;
  }

  /** Working days (not a weekly off or holiday) in the months the period touches, for salaries divided by actual working days. */
  private async workingDays(c: PoolClient, run: RunRow, all: SalaryTerms[], saved: { id: string }[]): Promise<Map<string, Record<string, number>>> {
    const out = new Map<string, Record<string, number>>();
    if (!all.some((t) => t.structure.dayBasis === "working")) return out;
    const s = await loadSettings(c);
    const who = new Map((await c.query("SELECT id, site, department FROM employee WHERE id = ANY($1)", [saved.map((x) => x.id)])).rows.map((x) => [x.id, x]));
    const first = run.frequency === "monthly" ? run.from : `${run.from.slice(0, 7)}-01`;
    const last = run.frequency === "monthly" ? run.to : addDays(`${addDays(`${run.to.slice(0, 7)}-01`, 31).slice(0, 7)}-01`, -1);
    const planned = await loadRoster(c, saved.map((x) => x.id), first, last);
    for (const { id } of saved) {
      const w = who.get(id)!, n: Record<string, number> = {};
      for (let d = first; d <= last; d = addDays(d, 1)) {
        if (s.holidays.some((h) => h.day === d && (!h.site || h.site.toLowerCase() === w.site?.toLowerCase()))) continue;
        if (rosterRules(resolveRules(s.rules, w, d), d, planned.get(`${id}|${d}`)).weeklyOffDays.includes(new Date(`${d}T00:00:00Z`).getUTCDay())) continue;
        const k = run.frequency === "monthly" ? "period" : d.slice(0, 7);
        n[k] = (n[k] ?? 0) + 1;
      }
      out.set(id, n);
    }
    return out;
  }

  async totals(db: Db, runId: string) {
    return (await db.query(`SELECT count(*)::int employees, coalesce(sum(gross), 0)::text gross, coalesce(sum(deductions), 0)::text deductions, coalesce(sum(net), 0)::text net,
        (count(*) FILTER (WHERE blocking > 0))::int blocked, (count(*) FILTER (WHERE warnings > 0))::int warned, (count(*) FILTER (WHERE paid_on IS NOT NULL))::int paid
        FROM payslip WHERE run_id = $1`, [runId])).rows[0] as { employees: number; gross: string; deductions: string; net: string; blocked: number; warned: number; paid: number };
  }

  /** Approve exactly what was on the screen: if anything changed since, show the new figures instead of approving them unseen. */
  async approve(me: SessionUser, id: string, seenNet: string, acknowledged: boolean) {
    const r = await this.tx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('tims.salary_approve'))");     // two groups' runs must not both pay the same days or advance
      const run = await this.draft(c, id);
      if ((await c.query(CHECKLIST_SQL, [DEFAULT_TENANT_ID])).rows[0].n) throw new AppError("checklist_not_confirmed", 409);
      const slips = async () => (await c.query("SELECT employee_id, net::text, gross::text FROM payslip WHERE run_id = $1 ORDER BY employee_id", [id])).rows;
      const before = JSON.stringify(await slips());
      await this.calculate(c, run);
      const t = await this.totals(c, id);
      if (JSON.stringify(await slips()) !== before || t.net !== seenNet) return { changed: true as const };
      if (t.blocked) throw new AppError("salary_run_blocked", 409, [{ field: "payslips", problem: String(t.blocked) }]);
      if (t.warned && !acknowledged) throw new AppError("salary_warnings_not_checked", 409, [{ field: "payslips", problem: String(t.warned) }]);
      await c.query(
        `INSERT INTO advance_recovery (run_id, advance_id, amount)
         SELECT p.run_id, (l->>'code')::uuid, (l->>'amount')::numeric FROM payslip p, jsonb_array_elements(p.result->'lines') l WHERE p.run_id = $1 AND l->>'kind' = 'advance'`, [id]);
      await c.query("UPDATE salary_run SET status = 'approved', approved_at = now(), approved_by = $2 WHERE id = $1", [id, me.id]);
      await auditSql(c, "salary.run_approved", me, { type: "salary_run", id }, { payGroup: run.payGroup, from: run.from, to: run.to, employees: t.employees, warnings: t.warned });
      return { changed: false as const, employees: t.employees };
    });
    if (r.changed) throw new AppError("salary_run_changed", 409);                            // the new figures are saved and shown
    return r;
  }

  /** Admin only, newest run first, and only while nobody has been marked paid. The old payslips are kept in the history. */
  async reopen(me: SessionUser, id: string, reason: string) {
    if (me.role !== "admin") throw new AppError("not_allowed", 403);
    return this.tx(async (c) => {
      const run = await this.run(c, id, true);
      if (run.status !== "approved") throw new AppError("salary_run_not_approved", 409);
      if ((await this.totals(c, id)).paid) throw new AppError("salary_run_paid", 409);
      // later payslips of the same people built on this one: advance balances, days already paid, late-punch lines
      const later = await c.query(`SELECT 1 FROM payslip p JOIN salary_run r ON r.id = p.run_id WHERE r.status = 'approved' AND r.to_day > $2 AND p.employee_id IN (SELECT employee_id FROM payslip WHERE run_id = $1) LIMIT 1`, [id, run.to]);
      if (later.rowCount) throw new AppError("salary_later_run", 409);
      await c.query(
        `INSERT INTO salary_run_history (run_id, reopened_by, reason, run, payslips)
         SELECT r.id, $2, $3, to_jsonb(r), (SELECT coalesce(jsonb_agg(to_jsonb(p)), '[]') FROM payslip p WHERE p.run_id = r.id) FROM salary_run r WHERE r.id = $1`, [id, me.id, reason]);
      await c.query("DELETE FROM advance_recovery WHERE run_id = $1", [id]);
      await c.query("UPDATE salary_run SET status = 'draft', approved_at = NULL, approved_by = NULL WHERE id = $1", [id]);
      await this.calculate(c, await this.run(c, id));
      await auditSql(c, "salary.run_reopened", me, { type: "salary_run", id }, { from: run.from, to: run.to, reason });
      return { ok: true };
    });
  }

  async discard(me: SessionUser, id: string) {
    return this.tx(async (c) => {
      const run = await this.draft(c, id);
      await c.query("DELETE FROM salary_run WHERE id = $1", [id]);
      await auditSql(c, "salary.run_discarded", me, { type: "salary_run", id }, { from: run.from, to: run.to });
      return { ok: true };
    });
  }
}

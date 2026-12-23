import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from "@nestjs/common";
import type { Pool } from "pg";
import { z } from "zod";
import { DEFAULT_TENANT_ID, runInMonth } from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";
import { TimesheetService } from "../timesheet/timesheet.service";
import { SalaryService } from "./salary.service";

const Id = z.uuid();
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => { const x = new Date(`${d}T00:00:00Z`); return !Number.isNaN(+x) && x.toISOString().startsWith(d); }, "not a date");
export const Money = z.string().regex(/^\d{1,10}(\.\d{1,2})?$/);
const Positive = Money.refine((s) => /[1-9]/.test(s), "must be above zero");
const Reason = z.string().trim().min(1).max(300);
const Name = z.string().trim().min(1).max(60);
const iso = (c: string) => `to_char(${c}, 'YYYY-MM-DD')`;
const SLIP = `p.id, p.employee_id "employeeId", e.code, e.name, e.department, p.gross::text, p.deductions::text, p.net::text, p.blocking, p.warnings,
  ${iso("p.paid_on")} "paidOn", p.paid_method "paidMethod", p.result`;

@Controller("salary")
export class SalaryRunsController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(SalaryService) private readonly salary: SalaryService, @Inject(TimesheetService) private readonly ts: TimesheetService) {}

  /** Approved timesheet periods, newest first, each with its salary run if one was started. */
  @Get("runs") @Needs("salary.view")
  async list(@Query() query: unknown) {
    const q = parse(z.object({ payGroupId: Id.optional() }), query);
    const groups = await this.ts.payGroups();
    const g = q.payGroupId ? groups.find((x) => x.id === q.payGroupId) : groups.find((x) => x.isDefault) ?? groups[0];
    if (!g) throw new AppError("not_found", 404);
    const r = await this.pool.query(
      `SELECT l.id "lockId", ${iso("l.from_day")} "from", ${iso("l.to_day")} "to", r.id "runId", r.status, ${iso("r.pay_day")} "payDay",
              (SELECT coalesce(sum(net), 0)::text FROM payslip p WHERE p.run_id = r.id) net, (SELECT count(*)::int FROM payslip p WHERE p.run_id = r.id) employees,
              (SELECT count(*)::int FROM payslip p WHERE p.run_id = r.id AND p.paid_on IS NOT NULL) paid
         FROM period_lock l LEFT JOIN salary_run r ON r.lock_id = l.id WHERE l.pay_group_id = $1 ORDER BY l.from_day DESC LIMIT 60`, [g.id]);
    const open = await this.pool.query(`SELECT count(*)::int n FROM app_setting WHERE tenant_id = $1 AND key LIKE 'checklist.%' AND NOT confirmed`, [DEFAULT_TENANT_ID]);
    return { payGroups: groups, payGroup: g, unconfirmed: open.rows[0].n, periods: r.rows.map((p) => ({ ...p, payDay: p.payDay ?? runInMonth(g, p).payDay })) };
  }

  @Post("runs") @Needs("salary.run") @HttpCode(201)
  create(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    return this.salary.create(me, parse(z.object({ lockId: Id }), body).lockId);
  }

  @Get("runs/:id") @Needs("salary.view")
  async one(@Param("id") idRaw: string) {
    const id = parse(Id, idRaw);
    const run = await this.salary.run(this.pool, id);
    const history = await this.pool.query(`SELECT h.reopened_at "at", u.display_name "byName", h.reason FROM salary_run_history h JOIN app_user u ON u.id = h.reopened_by WHERE h.run_id = $1 ORDER BY h.reopened_at`, [id]);
    const weekly = await this.pool.query(`SELECT count(*)::int n FROM payslip p WHERE p.run_id = $1 AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.input->'weeks') w WHERE (w->>'otMinutes')::int > 0) AND (p.input->'weeklyOt'->>'needsApproval')::boolean`, [id]);
    return { run, totals: await this.salary.totals(this.pool, id), history: history.rows, weeklyOtPeople: weekly.rows[0].n };
  }

  @Get("runs/:id/payslips") @Needs("salary.view")
  async payslips(@Param("id") id: string, @Query() query: unknown) {
    const q = parse(z.object({ q: z.string().trim().max(80).default(""), show: z.enum(["all", "check", "unpaid"]).default("all"),
      page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }), query);
    const where = `p.run_id = $1 AND ($2 = '' OR e.code ILIKE '%' || $2 || '%' OR e.name ILIKE '%' || $2 || '%')
      AND ($3 = 'all' OR ($3 = 'check' AND p.blocking + p.warnings > 0) OR ($3 = 'unpaid' AND p.paid_on IS NULL))`;
    const args = [parse(Id, id), q.q.replace(/[\\%_]/g, "\\$&"), q.show];
    const n = await this.pool.query(`SELECT count(*)::int n FROM payslip p JOIN employee e ON e.id = p.employee_id WHERE ${where}`, args);
    const r = await this.pool.query(`SELECT ${SLIP} FROM payslip p JOIN employee e ON e.id = p.employee_id WHERE ${where}
      ORDER BY (p.blocking > 0) DESC, lower(e.code) LIMIT $4 OFFSET $5`, [...args, q.pageSize, (q.page - 1) * q.pageSize]);
    return { total: n.rows[0].n, page: q.page, pageSize: q.pageSize, payslips: r.rows };
  }

  /** Every payslip of a run: the wage register, payslip printing and the payroll file. */
  @Get("runs/:id/register") @Needs("salary.view")
  async register(@Param("id") idRaw: string, @Query() query: unknown) {
    const id = parse(Id, idRaw), q = parse(z.object({ employeeId: Id.optional() }), query);
    const run = await this.salary.run(this.pool, id);
    const r = await this.pool.query(`SELECT ${SLIP}, ${iso("e.joined_on")} "joinedOn" FROM payslip p JOIN employee e ON e.id = p.employee_id
      WHERE p.run_id = $1 AND ($2::uuid IS NULL OR p.employee_id = $2) ORDER BY lower(e.code)`, [id, q.employeeId ?? null]);
    const company = await this.pool.query("SELECT name, coalesce(address, '') address FROM company WHERE tenant_id = $1 ORDER BY created_at LIMIT 1", [DEFAULT_TENANT_ID]);
    return { company: company.rows[0]?.name ?? "", address: company.rows[0]?.address ?? "", run, totals: await this.salary.totals(this.pool, id), payslips: r.rows };
  }

  @Post("runs/:id/recalculate") @Needs("salary.run") @HttpCode(200)
  recalculate(@Param("id") id: string) { return this.change(id, async () => undefined); }

  /** Weekly overtime has no day to approve, so HR approves it for the whole run. */
  @Post("runs/:id/weekly-overtime") @Needs("salary.run") @HttpCode(200)
  weeklyOt(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const { approved } = parse(z.object({ approved: z.boolean() }), body);
    return this.change(id, async (c, runId) => {
      await c.query("UPDATE salary_run SET weekly_ot_approved = $2 WHERE id = $1", [runId, approved]);
      await auditSql(c, "salary.weekly_ot", me, { type: "salary_run", id: runId }, { approved });
      return undefined;
    });
  }

  @Post("runs/:id/one-offs") @Needs("salary.run") @HttpCode(200)
  oneOff(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const b = parse(z.object({ employeeId: Id, type: z.enum(["earning", "deduction"]), name: Name, amount: Positive, reason: Reason }), body);
    return this.change(id, async (c, runId) => {
      await this.inRun(c, runId, [b.employeeId]);
      await c.query(`INSERT INTO salary_one_off (run_id, employee_id, type, name, amount, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [runId, b.employeeId, b.type, b.name, b.amount, b.reason, me.id]);
      await auditSql(c, "salary.one_off_added", me, { type: "employee", id: b.employeeId }, { runId, type: b.type, name: b.name, reason: b.reason });
      return [b.employeeId];
    });
  }

  @Post("runs/:id/one-offs/:lineId/remove") @Needs("salary.run") @HttpCode(200)
  removeOneOff(@CurrentUser() me: SessionUser, @Param("id") id: string, @Param("lineId") lineId: string) {
    return this.change(id, async (c, runId) => {
      const r = await c.query("DELETE FROM salary_one_off WHERE id = $1 AND run_id = $2 RETURNING employee_id, name", [parse(Id, lineId), runId]);
      if (!r.rowCount) throw new AppError("not_found", 404);
      await auditSql(c, "salary.one_off_removed", me, { type: "employee", id: r.rows[0].employee_id }, { runId, name: r.rows[0].name });
      return [r.rows[0].employee_id];
    });
  }

  @Post("runs/:id/pieces") @Needs("salary.run") @HttpCode(200)
  pieces(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const { items } = parse(z.object({ items: z.array(z.object({ employeeId: Id, amount: Money.nullable() })).min(1).max(1000) }), body);
    return this.change(id, async (c, runId) => {
      const ids = [...new Set(items.map((i) => i.employeeId))];
      if (ids.length !== items.length) throw new AppError("validation_failed", 400, [{ field: "items", problem: "repeated" }]);
      await this.inRun(c, runId, ids);
      await c.query("DELETE FROM salary_piece WHERE run_id = $1 AND employee_id = ANY($2)", [runId, ids]);
      const set = items.filter((i) => i.amount !== null);
      await c.query("INSERT INTO salary_piece (run_id, employee_id, amount) SELECT $1, * FROM unnest($2::uuid[], $3::numeric[])", [runId, set.map((i) => i.employeeId), set.map((i) => i.amount)]);
      await auditSql(c, "salary.pieces_entered", me, { type: "salary_run", id: runId }, { employees: ids.length });
      return ids;
    });
  }

  @Post("runs/:id/skip-advance") @Needs("salary.run") @HttpCode(200)
  skip(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const b = parse(z.discriminatedUnion("skip", [z.object({ skip: z.literal(true), advanceId: Id, reason: Reason }), z.object({ skip: z.literal(false), advanceId: Id })]), body);
    return this.change(id, async (c, runId) => {
      const a = (await c.query("SELECT employee_id FROM advance WHERE id = $1", [b.advanceId])).rows[0];
      if (!a) throw new AppError("not_found", 404);
      await this.inRun(c, runId, [a.employee_id]);
      await c.query("DELETE FROM advance_skip WHERE run_id = $1 AND advance_id = $2", [runId, b.advanceId]);
      if (b.skip) await c.query("INSERT INTO advance_skip (run_id, advance_id, reason, created_by) VALUES ($1, $2, $3, $4)", [runId, b.advanceId, b.reason, me.id]);
      await auditSql(c, "salary.advance_skip", me, { type: "employee", id: a.employee_id }, { runId, skip: b.skip, ...(b.skip ? { reason: b.reason } : {}) });
      return [a.employee_id];
    });
  }

  @Post("runs/:id/approve") @Needs("salary.run") @HttpCode(200)
  approve(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const b = parse(z.object({ net: z.string().regex(/^-?\d+(\.\d{1,2})?$/), acknowledged: z.boolean().default(false) }), body);
    return this.salary.approve(me, parse(Id, id), b.net, b.acknowledged);
  }

  @Post("runs/:id/reopen") @Needs("salary.run") @HttpCode(200)
  reopen(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    return this.salary.reopen(me, parse(Id, id), parse(z.object({ reason: Reason }), body).reason);
  }

  @Post("runs/:id/discard") @Needs("salary.run") @HttpCode(200)
  discard(@CurrentUser() me: SessionUser, @Param("id") id: string) { return this.salary.discard(me, parse(Id, id)); }

  /** A record only: TIMS does not move money. */
  @Post("runs/:id/paid") @Needs("salary.run") @HttpCode(200)
  async paid(@CurrentUser() me: SessionUser, @Param("id") idRaw: string, @Body() body: unknown) {
    const id = parse(Id, idRaw);
    const b = parse(z.object({ employeeIds: z.array(Id).min(1).max(2000), payment: z.object({ on: Day, method: z.enum(["cash", "bank", "upi"]) }).nullable() }), body);
    return this.salary.tx(async (c) => {
      const run = await this.salary.run(c, id, true);
      if (run.status !== "approved") throw new AppError("salary_run_not_approved", 409);
      const r = await c.query(`UPDATE payslip SET paid_on = $3, paid_method = $4, paid_by = $5 WHERE run_id = $1 AND employee_id = ANY($2)`,
        [id, b.employeeIds, b.payment?.on ?? null, b.payment?.method ?? null, b.payment ? me.id : null]);
      await auditSql(c, b.payment ? "salary.paid" : "salary.unpaid", me, { type: "salary_run", id }, { payslips: r.rowCount, ...(b.payment ?? {}) });
      return { marked: r.rowCount };
    });
  }

  private change(idRaw: string, fn: (c: import("pg").PoolClient, runId: string) => Promise<string[] | undefined>) {
    const id = parse(Id, idRaw);
    return this.salary.tx(async (c) => {
      await this.salary.draft(c, id);
      const only = await fn(c, id);
      await this.salary.calculate(c, await this.salary.run(c, id), only);
      return { totals: await this.salary.totals(c, id) };
    });
  }

  private async inRun(c: import("pg").PoolClient, runId: string, ids: string[]) {
    const r = await c.query("SELECT count(*)::int n FROM payslip WHERE run_id = $1 AND employee_id = ANY($2)", [runId, ids]);
    if (r.rows[0].n !== ids.length) throw new AppError("not_found", 404);
  }
}

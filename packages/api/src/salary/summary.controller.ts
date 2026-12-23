import { Body, Controller, Get, HttpCode, Inject, Put, Query } from "@nestjs/common";
import type { Pool } from "pg";
import { z } from "zod";
import { DEFAULT_TENANT_ID, splitByMonth } from "@tims/domain";
import { Num } from "@tims/formula";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";

const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
/** Column keys: a fixed figure, or "c:" and a component's short code. */
export const FILE_COLUMNS = ["code", "name", "department", "from", "to", "pay_day", "paid_days", "absent_days", "ot_hours", "one_off_earning", "one_off_deduction",
  "advance", "late_earning", "late_deduction", "gross", "deductions", "net", "paid_on", "paid_method"] as const;
const Column = z.object({
  key: z.string().refine((k) => (FILE_COLUMNS as readonly string[]).includes(k) || /^c:[a-z][a-z0-9_]{0,39}$/.test(k), "unknown column"),
  label: z.string().trim().max(60).default(""),            // empty: TIMS's own word, in the user's language
});
const Layout = z.object({ columns: z.array(Column).min(1).max(100).refine((c) => new Set(c.map((x) => x.key)).size === c.length, "repeated") });

@Controller("salary")
export class SalarySummaryController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** Approved salary only: each run whole, and the same money shared between calendar months. */
  @Get("summary") @Needs("salary.view")
  async summary(@Query() query: unknown) {
    const q = parse(z.object({ from: Month, to: Month }).refine((r) => r.from <= r.to, { path: ["to"], message: "before from" }), query);
    const n = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5));
    if (n(q.to) - n(q.from) > 11) throw new AppError("validation_failed", 400, [{ field: "to", problem: "range_too_long" }]);
    const args = [DEFAULT_TENANT_ID, `${q.from}-01`, `${q.to}-01`];
    const which = `FROM salary_run r JOIN pay_group g ON g.id = r.pay_group_id
      WHERE g.tenant_id = $1 AND r.status = 'approved' AND r.to_day >= $2::date AND r.from_day < $3::date + interval '1 month'`;
    const runs = await this.pool.query(
      `SELECT r.id, g.name "payGroup", to_char(r.from_day, 'YYYY-MM-DD') "from", to_char(r.to_day, 'YYYY-MM-DD') "to", to_char(r.pay_day, 'YYYY-MM-DD') "payDay",
              count(p.id)::int employees, count(p.paid_on)::int paid, coalesce(sum(p.gross), 0)::text gross, coalesce(sum(p.deductions), 0)::text deductions, coalesce(sum(p.net), 0)::text net
         FROM salary_run r JOIN pay_group g ON g.id = r.pay_group_id LEFT JOIN payslip p ON p.run_id = r.id
        WHERE r.id IN (SELECT r.id ${which}) GROUP BY r.id, g.name ORDER BY r.from_day, lower(g.name)`, args);
    const slips = await this.pool.query(
      `SELECT p.employee_id "employeeId", p.gross::text, p.deductions::text, p.input->>'from' "from", p.input->>'to' "to", p.input->'paidElsewhere' "paidElsewhere",
              (SELECT coalesce(jsonb_agg(jsonb_build_object('date', d->'date', 'status', d->'status', 'dayValue', d->'dayValue', 'leaveValue', d->'leaveValue', 'leavePaid', d->'leavePaid')), '[]')
                 FROM jsonb_array_elements(p.input->'days') d) days
         FROM payslip p WHERE p.run_id IN (SELECT r.id ${which})`, args);
    const months = new Map<string, { people: Set<string>; gross: Num; deductions: Num; net: Num }>();
    for (const s of slips.rows) for (const m of splitByMonth(s, s)) {
      if (m.month < q.from || m.month > q.to) continue;       // the rest of a week belongs to a month nobody asked for
      const x = months.get(m.month) ?? { people: new Set<string>(), gross: Num.of(0), deductions: Num.of(0), net: Num.of(0) };
      x.people.add(s.employeeId);
      months.set(m.month, { people: x.people, gross: x.gross.add(Num.of(m.gross)), deductions: x.deductions.add(Num.of(m.deductions)), net: x.net.add(Num.of(m.net)) });
    }
    const company = await this.pool.query("SELECT name, coalesce(address, '') address FROM company WHERE tenant_id = $1 ORDER BY created_at LIMIT 1", [DEFAULT_TENANT_ID]);
    return { company: company.rows[0]?.name ?? "", address: company.rows[0]?.address ?? "", runs: runs.rows,
      months: [...months.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([month, m]) => ({ month, employees: m.people.size, gross: m.gross.fixed(2), deductions: m.deductions.fixed(2), net: m.net.fixed(2) })) };
  }

  /** The payroll file's columns: which, in what order, and under what names. null: never saved. */
  @Get("file-layout") @Needs("salary.view")
  async layout() {
    const r = await this.pool.query("SELECT value FROM app_setting WHERE tenant_id = $1 AND key = 'salary.fileLayout'", [DEFAULT_TENANT_ID]);
    return { columns: r.rows[0]?.value.columns ?? null, available: FILE_COLUMNS };
  }

  @Put("file-layout") @Needs("salary.run") @HttpCode(200)
  async saveLayout(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(Layout, body);
    await this.pool.query(
      `INSERT INTO app_setting (tenant_id, key, value, confirmed, updated_by, updated_at) VALUES ($1, 'salary.fileLayout', $2, true, $3, now())
       ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [DEFAULT_TENANT_ID, JSON.stringify(b), me.id]);
    await auditSql(this.pool, "salary.layout_saved", me, null, { columns: b.columns.length });
    return { ok: true };
  }
}

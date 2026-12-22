import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import {
  DEFAULT_TENANT_ID, FIXED_VARIABLES, SALARY_VARIABLES, TIME_VARIABLES, addDays, componentLines,
  type DayResult, type EmployeeResult, type SalaryInput, type SalaryTerms,
} from "@tims/domain";
import { NAME_PATTERN, checkFormulas } from "@tims/formula";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";
import { localToday } from "../timesheet/timesheet.controller";
import { SalaryService } from "./salary.service";

const Id = z.uuid();
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => { const x = new Date(`${d}T00:00:00Z`); return !Number.isNaN(+x) && x.toISOString().startsWith(d); }, "not a date");
const Name = z.string().trim().min(1).max(60);
const Dec = (whole: number, places: number) => z.string().regex(new RegExp(`^\\d{1,${whole}}(\\.\\d{1,${places}})?$`));
const Code = z.string().regex(NAME_PATTERN);
const FUNCTION_NAMES = ["if", "min", "max", "round"];

const ComponentBody = z.object({
  name: Name, type: z.enum(["earning", "deduction", "info"]), preset: z.enum(["fixed", "percent", "per_day", "per_hour", "overtime", "piece", "formula"]),
  presetOf: Code.nullable().default(null), formula: z.string().trim().max(1000).default(""), value: Dec(10, 4).nullable().default(null),
  rounding: z.enum(["paise", "rupee", "rupee_up", "rupee_down"]).default("paise"), timing: z.enum(["every_run", "split", "first_run", "last_run"]).default("every_run"),
  showOnPayslip: z.boolean().default(true), active: z.boolean().default(true),
}).superRefine((c, ctx) => {
  if (c.preset === "percent" && !c.presetOf) ctx.addIssue({ code: "custom", path: ["presetOf"], message: "a percentage of what?" });
  if ((c.preset === "percent" || c.preset === "fixed") && c.value === null) ctx.addIssue({ code: "custom", path: ["value"], message: "needs a number" });
  if (c.preset === "formula" && !c.formula) ctx.addIssue({ code: "custom", path: ["formula"], message: "needs a formula" });
});
type ComponentIn = z.infer<typeof ComponentBody>;

/** The simple choices are ordinary formulas, so "how was this worked out?" has one answer everywhere. */
function formulaFor(c: ComponentIn): string {
  switch (c.preset) {
    case "fixed": return "value";
    case "percent": return `${c.presetOf} * value / 100`;
    case "per_day": return c.value === null ? "daily_rate * paid_days" : "value * paid_days";
    case "per_hour": return c.value === null ? "hourly_rate * regular_hours" : "value * regular_hours";
    case "overtime": return "hourly_rate * (ot_normal_hours * ot_rate_normal + ot_off_hours * ot_rate_off + ot_holiday_hours * ot_rate_holiday)";
    case "piece": return "piece_amount";
    case "formula": return c.formula;
  }
}

const StructureBody = z.object({
  name: Name, componentIds: z.array(Id).min(1).max(40), dayBasis: z.enum(["period", "fixed", "working"]).default("period"),
  fixedDays: Dec(2, 2).refine((s) => +s > 0).default("26"), hoursPerDay: Dec(2, 2).refine((s) => +s > 0 && +s <= 24).default("8"),
  paidWeeklyOff: z.boolean().default(false), paidHoliday: z.boolean().default(false),
  otRateNormal: Dec(2, 3).default("2"), otRateOff: Dec(2, 3).default("2"), otRateHoliday: Dec(2, 3).default("2"), active: z.boolean().default(true),
});
const SalaryBody = z.object({
  effectiveFrom: Day, type: z.enum(["monthly", "daily", "hourly", "piece"]), amount: Dec(10, 4), structureId: Id,
  values: z.record(Code, Dec(10, 4)).default({}), fields: z.record(Code, Dec(10, 4)).default({}),
}).refine((s) => s.type === "piece" || /[1-9]/.test(s.amount), { path: ["amount"], message: "must be above zero" });

@Controller("salary")
export class SalarySetupController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(SalaryService) private readonly salary: SalaryService) {}

  @Get("setup") @Needs("salary.view")
  async setup() {
    const [c, s, x, f] = await Promise.all([
      this.pool.query(`SELECT id, code, name, type, preset, preset_of "presetOf", formula, trim_scale(value)::text "value", rounding, timing, show_on_payslip "showOnPayslip", active, sample
                         FROM salary_component WHERE tenant_id = $1 ORDER BY active DESC, type = 'deduction', lower(name)`, [DEFAULT_TENANT_ID]),
      this.pool.query(`SELECT id, name, day_basis "dayBasis", trim_scale(fixed_days)::text "fixedDays", trim_scale(hours_per_day)::text "hoursPerDay", paid_weekly_off "paidWeeklyOff", paid_holiday "paidHoliday",
                              trim_scale(ot_rate_normal)::text "otRateNormal", trim_scale(ot_rate_off)::text "otRateOff", trim_scale(ot_rate_holiday)::text "otRateHoliday", active,
                              (SELECT count(DISTINCT employee_id)::int FROM employee_salary e WHERE e.structure_id = s.id) employees
                         FROM salary_structure s WHERE tenant_id = $1 ORDER BY active DESC, lower(name)`, [DEFAULT_TENANT_ID]),
      this.pool.query("SELECT structure_id, component_id FROM salary_structure_component ORDER BY sort"),
      this.pool.query("SELECT id, code, name FROM salary_field WHERE tenant_id = $1 ORDER BY lower(name)", [DEFAULT_TENANT_ID]),
    ]);
    return {
      components: c.rows, fields: f.rows, variables: { time: TIME_VARIABLES, fixed: FIXED_VARIABLES },
      structures: s.rows.map((r) => ({ ...r, componentIds: x.rows.filter((y) => y.structure_id === r.id).map((y) => y.component_id) })),
    };
  }

  @Post("fields") @Needs("settings.manage") @HttpCode(201)
  async addField(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ code: Code, name: Name }), body);
    await this.codeFree(this.pool, b.code);
    const r = await this.pool.query("INSERT INTO salary_field (tenant_id, code, name) VALUES ($1, $2, $3) RETURNING id", [DEFAULT_TENANT_ID, b.code, b.name]);
    await auditSql(this.pool, "salary.field_added", me, { type: "salary_field", id: r.rows[0].id }, { code: b.code });
    return { id: r.rows[0].id };
  }

  @Post("components") @Needs("settings.manage") @HttpCode(201)
  async addComponent(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(ComponentBody.and(z.object({ code: Code })), body);
    return this.salary.tx(async (c) => {
      await this.codeFree(c, b.code);
      const r = await c.query(
        `INSERT INTO salary_component (tenant_id, code, name, type, preset, preset_of, formula, value, rounding, timing, show_on_payslip, active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [DEFAULT_TENANT_ID, b.code, b.name, b.type, b.preset, b.presetOf, formulaFor(b), b.value, b.rounding, b.timing, b.showOnPayslip, b.active]);
      await this.checkAll(c, b.code);
      await auditSql(c, "salary.component_saved", me, { type: "salary_component", id: r.rows[0].id }, { code: b.code, formula: formulaFor(b), value: b.value });
      return { id: r.rows[0].id };
    });
  }

  @Patch("components/:id") @Needs("settings.manage")
  async editComponent(@CurrentUser() me: SessionUser, @Param("id") idRaw: string, @Body() body: unknown) {
    const id = parse(Id, idRaw), b = parse(ComponentBody, body);
    return this.salary.tx(async (c) => {
      const old = (await c.query("SELECT code, formula, value::text FROM salary_component WHERE id = $1 AND tenant_id = $2 FOR UPDATE", [id, DEFAULT_TENANT_ID])).rows[0];
      if (!old) throw new AppError("not_found", 404);
      await c.query(`UPDATE salary_component SET name = $2, type = $3, preset = $4, preset_of = $5, formula = $6, value = $7, rounding = $8, timing = $9, show_on_payslip = $10, active = $11 WHERE id = $1`,
        [id, b.name, b.type, b.preset, b.presetOf, formulaFor(b), b.value, b.rounding, b.timing, b.showOnPayslip, b.active]);
      await this.checkAll(c, old.code);
      await auditSql(c, "salary.component_saved", me, { type: "salary_component", id }, { code: old.code, formula: formulaFor(b), value: b.value, formulaBefore: old.formula, valueBefore: old.value, active: b.active });
      return { ok: true };
    });
  }

  @Post("structures") @Needs("settings.manage") @HttpCode(201)
  addStructure(@CurrentUser() me: SessionUser, @Body() body: unknown) { return this.saveStructure(me, null, parse(StructureBody, body)); }

  @Patch("structures/:id") @Needs("settings.manage")
  editStructure(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) { return this.saveStructure(me, parse(Id, id), parse(StructureBody, body)); }

  private saveStructure(me: SessionUser, id: string | null, b: z.infer<typeof StructureBody>) {
    return this.salary.tx(async (c) => {
      const v = [DEFAULT_TENANT_ID, b.name, b.dayBasis, b.fixedDays, b.hoursPerDay, b.paidWeeklyOff, b.paidHoliday, b.otRateNormal, b.otRateOff, b.otRateHoliday, b.active];
      const r = await (id
        ? c.query(`UPDATE salary_structure SET name = $2, day_basis = $3, fixed_days = $4, hours_per_day = $5, paid_weekly_off = $6, paid_holiday = $7, ot_rate_normal = $8, ot_rate_off = $9, ot_rate_holiday = $10, active = $11
                    WHERE tenant_id = $1 AND id = $12 RETURNING id`, [...v, id])
        : c.query(`INSERT INTO salary_structure (tenant_id, name, day_basis, fixed_days, hours_per_day, paid_weekly_off, paid_holiday, ot_rate_normal, ot_rate_off, ot_rate_holiday, active)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`, v)).catch((e) => { if (e.code === "23505") throw new AppError("name_taken", 409, [{ field: "name", problem: "taken" }]); throw e; });
      const sid = r.rows[0]?.id as string | undefined;
      if (!sid) throw new AppError("not_found", 404);
      const known = await c.query("SELECT count(*)::int n FROM salary_component WHERE id = ANY($1) AND active AND tenant_id = $2", [b.componentIds, DEFAULT_TENANT_ID]);
      if (known.rows[0].n !== b.componentIds.length) throw new AppError("validation_failed", 400, [{ field: "componentIds", problem: "unknown_or_off" }]);
      await c.query("DELETE FROM salary_structure_component WHERE structure_id = $1", [sid]);
      await c.query("INSERT INTO salary_structure_component (structure_id, component_id, sort) SELECT $1, x, n FROM unnest($2::uuid[]) WITH ORDINALITY t(x, n)", [sid, b.componentIds]);
      await this.checkAll(c, null, sid);
      await auditSql(c, "salary.structure_saved", me, { type: "salary_structure", id: sid }, { ...b, componentIds: b.componentIds.length });
      return { id: sid };
    });
  }

  /** Try a formula before saving it: the same checks, and a live amount for a real employee's last approved timesheet. */
  @Post("try") @Needs("settings.manage") @HttpCode(200)
  async tryIt(@Body() body: unknown) {
    const b = parse(z.object({ code: Code.default("new_component"), component: ComponentBody, structureId: Id.nullable().default(null), employeeId: Id.nullable().default(null) }), body);
    const formula = formulaFor(b.component);
    const all = await this.salary.structures(this.pool);
    const t = b.employeeId ? (await this.salary.terms(this.pool, [b.employeeId], localToday())).get(b.employeeId)?.at(-1) : undefined;
    const base = (b.structureId ? all.get(b.structureId) : undefined) ?? t?.structure ?? [...all.values()][0];
    if (!base) throw new AppError("not_found", 404);
    const me = { code: b.code, name: b.component.name, type: b.component.type, formula, value: b.component.value, rounding: b.component.rounding, timing: "every_run" as const, showOnPayslip: true };
    const at = base.components.findIndex((c) => c.code === b.code);
    const components = at >= 0 ? base.components.map((c, i) => (i === at ? me : c)) : [...base.components, me];
    const problems = checkFormulas(components, await this.names(this.pool));
    if (problems.length) return { formula, problems, amount: null, working: [], sample: null };
    const locked = b.employeeId ? (await this.pool.query(`SELECT x.result, to_char(l.from_day, 'YYYY-MM-DD') "from", to_char(l.to_day, 'YYYY-MM-DD') "to" FROM period_lock_employee x JOIN period_lock l ON l.id = x.lock_id
      WHERE x.employee_id = $1 ORDER BY l.from_day DESC LIMIT 1`, [b.employeeId])).rows[0] : undefined;
    const from = locked?.from ?? "2026-11-02", to = locked?.to ?? addDays(from, 6), res = locked?.result as EmployeeResult | undefined;
    const terms: SalaryTerms = { ...(t ?? { type: "daily" as const, amount: "600", values: {}, fields: Object.fromEntries((await this.fieldCodes(this.pool)).map((f) => [f, "0"])) }), effectiveFrom: "2000-01-01", structure: { ...base, components } };
    const input: SalaryInput = { employeeId: b.employeeId ?? "sample", from, to, frequency: "weekly", run: { index: 1, count: 1 }, terms: [terms], days: res?.days ?? sampleWeek(from), weeks: res?.weeks ?? [],
      paidElsewhere: [], weeklyOt: { needsApproval: false, approved: true }, workingDays: { [from.slice(0, 7)]: 26, [to.slice(0, 7)]: 26 }, pieceAmount: "3000" };
    const r = componentLines(input), line = r.lines.find((l) => l.code === b.code);
    return { formula, problems: [], amount: line?.amount ?? null, working: line?.working ?? [], issues: r.issues.filter((i) => i.code === "formula_error"),
      sample: { from, to, realTimesheet: !!locked, realSalary: !!t } };
  }

  // ---------- what each employee is paid ----------
  @Get("employees") @Needs("salary.view")
  async employees(@Query() query: unknown) {
    const q = parse(z.object({ q: z.string().trim().max(80).default(""), show: z.enum(["all", "missing"]).default("all"), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }), query);
    const base = `FROM employee e LEFT JOIN LATERAL (SELECT * FROM employee_salary s WHERE s.employee_id = e.id AND s.effective_from <= $4 ORDER BY s.effective_from DESC LIMIT 1) s ON true
      WHERE e.tenant_id = $1 AND e.status = 'active' AND ($2 = '' OR e.code ILIKE '%' || $2 || '%' OR e.name ILIKE '%' || $2 || '%') AND ($3 = 'all' OR s.id IS NULL)`;
    const args = [DEFAULT_TENANT_ID, q.q.replace(/[\\%_]/g, "\\$&"), q.show, localToday()];
    const [n, r, m] = await Promise.all([
      this.pool.query(`SELECT count(*)::int n ${base}`, args),
      this.pool.query(`SELECT e.id, e.code, e.name, e.department, s.type, trim_scale(s.amount)::text amount, s.structure_id "structureId", to_char(s.effective_from, 'YYYY-MM-DD') "effectiveFrom" ${base} ORDER BY lower(e.code) LIMIT $5 OFFSET $6`, [...args, q.pageSize, (q.page - 1) * q.pageSize]),
      this.pool.query(`SELECT count(*)::int n FROM employee e WHERE e.tenant_id = $1 AND e.status = 'active' AND NOT EXISTS (SELECT 1 FROM employee_salary s WHERE s.employee_id = e.id)`, [DEFAULT_TENANT_ID]),
    ]);
    return { total: n.rows[0].n, page: q.page, pageSize: q.pageSize, missing: m.rows[0].n, employees: r.rows };
  }

  @Get("employees/:id") @Needs("salary.view")
  async employee(@Param("id") idRaw: string) {
    const id = parse(Id, idRaw);
    const [s, a] = await Promise.all([
      this.pool.query(`SELECT id, to_char(effective_from, 'YYYY-MM-DD') "effectiveFrom", type, trim_scale(amount)::text amount, structure_id "structureId", component_values "values", fields FROM employee_salary WHERE employee_id = $1 ORDER BY effective_from DESC`, [id]),
      this.pool.query(`SELECT a.id, a.name, a.amount::text, to_char(a.given_on, 'YYYY-MM-DD') "givenOn", a.per_run::text "perRun", (a.amount - coalesce(sum(r.amount), 0))::text balance
                         FROM advance a LEFT JOIN advance_recovery r ON r.advance_id = a.id WHERE a.employee_id = $1 GROUP BY a.id ORDER BY a.given_on DESC`, [id]),
    ]);
    return { salaries: s.rows, advances: a.rows };
  }

  /** The same salary for one or many employees from a date. Entering the same date again replaces that entry. */
  @Post("employees") @Needs("salary.run") @HttpCode(200)
  async setSalary(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ employeeIds: z.array(Id).min(1).max(2000), salary: SalaryBody }), body), s = b.salary;
    return this.salary.tx(async (c) => {
      const st = (await c.query(`SELECT array_agg(c.code) codes FROM salary_structure s JOIN salary_structure_component x ON x.structure_id = s.id JOIN salary_component c ON c.id = x.component_id WHERE s.id = $1 AND s.tenant_id = $2 AND s.active`, [s.structureId, DEFAULT_TENANT_ID])).rows[0];
      if (!st?.codes) throw new AppError("not_found", 404);
      const fields = await this.fieldCodes(c);
      const odd = Object.keys(s.values).find((k) => !st.codes.includes(k)) ?? Object.keys(s.fields).find((k) => !fields.includes(k));
      if (odd) throw new AppError("validation_failed", 400, [{ field: odd, problem: "unknown" }]);
      // a period already paid keeps the salary it was paid by; a change belongs after it
      const paid = await c.query(`SELECT to_char(max(r.to_day), 'YYYY-MM-DD') d FROM payslip p JOIN salary_run r ON r.id = p.run_id WHERE r.status = 'approved' AND p.employee_id = ANY($1) AND r.to_day >= $2`, [b.employeeIds, s.effectiveFrom]);
      if (paid.rows[0].d) throw new AppError("salary_period_paid", 409, { paidUntil: paid.rows[0].d });
      const r = await c.query(
        `INSERT INTO employee_salary (employee_id, effective_from, type, amount, structure_id, component_values, fields, created_by)
         SELECT e.id, $2, $3, $4, $5, $6, $7, $8 FROM employee e WHERE e.id = ANY($1) AND e.tenant_id = $9
         ON CONFLICT (employee_id, effective_from) DO UPDATE SET type = EXCLUDED.type, amount = EXCLUDED.amount, structure_id = EXCLUDED.structure_id, component_values = EXCLUDED.component_values, fields = EXCLUDED.fields, created_by = EXCLUDED.created_by`,
        [b.employeeIds, s.effectiveFrom, s.type, s.type === "piece" ? "0" : s.amount, s.structureId, JSON.stringify(s.values), JSON.stringify(s.fields), me.id, DEFAULT_TENANT_ID]);
      if (r.rowCount !== new Set(b.employeeIds).size) throw new AppError("not_found", 404);
      await auditSql(c, "salary.employee_set", me, b.employeeIds.length === 1 ? { type: "employee", id: b.employeeIds[0]! } : null, { employees: r.rowCount, from: s.effectiveFrom, type: s.type });
      return { saved: r.rowCount };
    });
  }

  @Post("advances") @Needs("salary.run") @HttpCode(201)
  async addAdvance(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const Amount = Dec(10, 2).refine((x) => /[1-9]/.test(x), "must be above zero");
    const b = parse(z.object({ employeeId: Id, name: Name, amount: Amount, givenOn: Day, perRun: Amount }), body);
    const r = await this.pool.query(`INSERT INTO advance (employee_id, name, amount, given_on, per_run, created_by) SELECT id, $3, $4, $5, $6, $7 FROM employee WHERE id = $1 AND tenant_id = $2 RETURNING id`,
      [b.employeeId, DEFAULT_TENANT_ID, b.name, b.amount, b.givenOn, b.perRun, me.id]);
    if (!r.rowCount) throw new AppError("not_found", 404);
    await auditSql(this.pool, "salary.advance_added", me, { type: "employee", id: b.employeeId }, { advanceId: r.rows[0].id });
    return { id: r.rows[0].id };
  }

  /** Change how much each run takes. The amount given never changes. */
  @Patch("advances/:id") @Needs("salary.run")
  async editAdvance(@CurrentUser() me: SessionUser, @Param("id") idRaw: string, @Body() body: unknown) {
    const id = parse(Id, idRaw), b = parse(z.object({ perRun: Dec(10, 2).refine((x) => /[1-9]/.test(x)) }), body);
    const r = await this.pool.query("UPDATE advance a SET per_run = $2 FROM employee e WHERE a.id = $1 AND e.id = a.employee_id AND e.tenant_id = $3 RETURNING a.employee_id", [id, b.perRun, DEFAULT_TENANT_ID]);
    if (!r.rowCount) throw new AppError("not_found", 404);
    await auditSql(this.pool, "salary.advance_changed", me, { type: "employee", id: r.rows[0].employee_id }, { advanceId: id });
    return { ok: true };
  }

  // ---------- checks ----------
  private async fieldCodes(db: Pool | PoolClient): Promise<string[]> {
    return (await db.query("SELECT code FROM salary_field WHERE tenant_id = $1", [DEFAULT_TENANT_ID])).rows.map((x) => x.code);
  }
  private async names(db: Pool | PoolClient) { return [...SALARY_VARIABLES, ...(await this.fieldCodes(db))]; }

  private async codeFree(db: Pool | PoolClient, code: string) {
    const used = await db.query("SELECT 1 FROM salary_component WHERE tenant_id = $1 AND code = $2 UNION ALL SELECT 1 FROM salary_field WHERE tenant_id = $1 AND code = $2", [DEFAULT_TENANT_ID, code]);
    if (used.rowCount || SALARY_VARIABLES.includes(code) || FUNCTION_NAMES.includes(code)) throw new AppError("code_taken", 409, [{ field: "code", problem: "taken" }]);
  }

  /** Every structure that is touched must still work as a whole; otherwise nothing is saved. */
  private async checkAll(c: PoolClient, code: string | null, structureId?: string) {
    const names = await this.names(c), all = await this.salary.structures(c);
    if (code) {
      // alone: spelling and arithmetic. Names of other components are judged inside the structures that hold them.
      const others = (await c.query("SELECT code FROM salary_component WHERE tenant_id = $1 AND code <> $2", [DEFAULT_TENANT_ID, code])).rows.map((x) => x.code);
      const own = (await c.query("SELECT formula FROM salary_component WHERE tenant_id = $1 AND code = $2", [DEFAULT_TENANT_ID, code])).rows[0];
      const p = checkFormulas([{ code, formula: own.formula }], [...names, ...others]);
      if (p.length) throw new AppError("formula_invalid", 400, p);
    }
    for (const s of all.values()) {
      if (structureId ? s.id !== structureId : false) continue;
      const p = checkFormulas(s.components, names);
      if (p.length) throw new AppError("formula_invalid", 400, p.map((x) => ({ ...x, structure: s.name })));
    }
  }
}

/** Monday to Saturday present for 8 hours, with one hour of approved overtime: only for trying a formula. */
function sampleWeek(from: string): DayResult[] {
  return Array.from({ length: 7 }, (_, i) => ({
    date: addDays(from, i), status: i < 6 ? "present" : "weekly_off", dayValue: i < 6 ? 1 : 0, leaveValue: 0, leavePaid: null, shiftIds: [], firstIn: null, lastOut: null, punches: [], repeatsIgnored: 0,
    workedMinutes: i < 6 ? 480 : 0, breakMinutes: 0, payableMinutes: i === 0 ? 540 : i < 6 ? 480 : 0, lateMinutes: 0, earlyMinutes: 0, otMinutes: i === 0 ? 60 : 0,
    otApprovedMinutes: i === 0 ? 60 : null, otKind: i === 0 ? "normal" : null, holiday: null, weeklyOff: i === 6, exceptions: [], overridden: false,
  }));
}

import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Put, Query } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { DEFAULT_RULES, DEFAULT_TENANT_ID, resolveRules, suggestShifts } from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";
import { loadSettings } from "./load";
import { localToday } from "./timesheet.controller";

const Id = z.uuid();
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Name = z.string().trim().min(1).max(60);
const Min = (max: number) => z.number().int().min(0).max(max);
const Scope = z.enum(["company", "site", "department", "employee"]);
const t2m = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3, 5);

const Break = z.object({
  name: Name, kind: z.enum(["fixed", "allowance"]), start: Time.nullable().default(null), end: Time.nullable().default(null),
  minutes: z.number().int().min(1).max(480).nullable().default(null), paid: z.boolean(), mode: z.enum(["measured", "auto"]),
  afterMinutes: Min(1440).nullable().default(null), graceMinutes: Min(120).default(0), extra: z.enum(["ignore", "deduct", "exception"]).default("deduct"),
}).superRefine((b, ctx) => {
  if (b.kind === "fixed" && (!b.start || !b.end)) ctx.addIssue({ code: "custom", path: ["start"], message: "fixed break needs start and end" });
  if (b.kind === "fixed" && b.start && b.end && b.start === b.end) ctx.addIssue({ code: "custom", path: ["end"], message: "empty break" });
  if (b.kind === "allowance" && !b.minutes) ctx.addIssue({ code: "custom", path: ["minutes"], message: "allowance needs minutes" });
  if (b.mode === "auto" && b.afterMinutes === null) ctx.addIssue({ code: "custom", path: ["afterMinutes"], message: "automatic break needs hours" });
});

const ShiftBody = z.object({
  name: Name, start: Time, end: Time, crossesMidnight: z.boolean(), graceLateMinutes: Min(240).default(10), graceEarlyMinutes: Min(240).default(10),
  fullDayMinutes: z.number().int().min(1).max(1440).default(480), halfDayMinutes: Min(1440).default(240),
  earlyWindowMinutes: Min(720).default(180), lateWindowMinutes: Min(720).default(240), breaks: z.array(Break).max(10).default([]),
}).superRefine((s, ctx) => {
  if (s.halfDayMinutes > s.fullDayMinutes) ctx.addIssue({ code: "custom", path: ["halfDayMinutes"], message: "half day above full day" });
  if (s.start === s.end) ctx.addIssue({ code: "custom", path: ["end"], message: "shift has no length" });
  // a shift that ends at or before it starts must say it crosses midnight, and the reverse
  const wraps = t2m(s.end) <= t2m(s.start);
  if (wraps !== s.crossesMidnight) ctx.addIssue({ code: "custom", path: ["crossesMidnight"], message: wraps ? "ends next day" : "does not cross midnight" });
});

const OvertimePatch = z.object({
  minMinutes: Min(600), roundingMinutes: z.number().int().min(1).max(120), basis: z.enum(["daily", "weekly"]),
  weeklyThresholdMinutes: Min(10080), requireApproval: z.boolean(),
  maxDailyMinutes: z.number().int().min(1).max(1440).nullable(), maxWeeklyMinutes: z.number().int().min(1).max(10080).nullable(),
}).partial();
const RulesPatch = z.object({
  repeatGapMinutes: Min(60), dayChangeTime: Time, missingPunch: z.enum(["exception", "half_day", "absent"]),
  weekStart: z.number().int().min(0).max(6), weeklyOffDays: z.array(z.number().int().min(0).max(6)).max(6),
  offDayWork: z.enum(["overtime", "extra_day"]), holidayWork: z.enum(["overtime", "extra_day"]),
  longDayMinutes: z.number().int().min(60).max(1440), noShiftFullDayMinutes: z.number().int().min(1).max(1440), noShiftHalfDayMinutes: Min(1440),
  overtime: OvertimePatch,
}).partial().strict();

const CHECKLIST = ["shifts", "breaks", "night_work", "week_start", "pay_day", "overtime", "machines"] as const;

@Controller("settings")
export class TimesheetSettingsController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // ---------- shifts and breaks ----------
  @Get("shifts") @Needs("attendance.view")
  async shifts() {
    const s = await loadSettings(this.pool);
    const active = await this.pool.query("SELECT id, active FROM shift WHERE tenant_id = $1", [DEFAULT_TENANT_ID]);
    const on = new Map(active.rows.map((r) => [r.id, r.active]));
    return { shifts: [...s.shifts.values()].map((x) => ({ ...x, active: on.get(x.id) ?? true })).sort((a, b) => a.start.localeCompare(b.start) || a.name.localeCompare(b.name)) };
  }

  @Post("shifts") @Needs("settings.manage") @HttpCode(201)
  async createShift(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(ShiftBody, body);
    return this.tx(async (c) => {
      await this.assertBreaksFit(c, b.breaks);
      const id = (await c.query(
        `INSERT INTO shift (tenant_id, name, start_time, end_time, crosses_midnight, grace_late_min, grace_early_min, full_day_min, half_day_min, early_window_min, late_window_min)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [DEFAULT_TENANT_ID, b.name, b.start, b.end, b.crossesMidnight, b.graceLateMinutes, b.graceEarlyMinutes, b.fullDayMinutes, b.halfDayMinutes,
         b.earlyWindowMinutes, b.lateWindowMinutes]).catch(nameTaken)).rows[0].id;
      await this.saveBreaks(c, id, b.breaks);
      await auditSql(c, "shift.created", me, { type: "shift", id }, { name: b.name });
      return { id };
    });
  }

  @Put("shifts/:id") @Needs("settings.manage")
  async updateShift(@CurrentUser() me: SessionUser, @Param("id") idRaw: string, @Body() body: unknown) {
    const id = parse(Id, idRaw);
    const b = parse(ShiftBody.and(z.object({ active: z.boolean().default(true) })), body);
    return this.tx(async (c) => {
      if (b.active) await this.assertBreaksFit(c, b.breaks);
      const r = await c.query(
        `UPDATE shift SET name = $3, start_time = $4, end_time = $5, crosses_midnight = $6, grace_late_min = $7, grace_early_min = $8, full_day_min = $9,
                half_day_min = $10, early_window_min = $11, late_window_min = $12, active = $13, updated_at = now() WHERE id = $1 AND tenant_id = $2`,
        [id, DEFAULT_TENANT_ID, b.name, b.start, b.end, b.crossesMidnight, b.graceLateMinutes, b.graceEarlyMinutes, b.fullDayMinutes, b.halfDayMinutes,
         b.earlyWindowMinutes, b.lateWindowMinutes, b.active]).catch(nameTaken);
      if (!r.rowCount) throw new AppError("not_found", 404);
      await c.query("DELETE FROM shift_break WHERE shift_id = $1", [id]);
      await this.saveBreaks(c, id, b.breaks);
      await auditSql(c, "shift.updated", me, { type: "shift", id }, { name: b.name, active: b.active });
      return { ok: true };
    });
  }

  /** Measuring breaks needs alternate in/out punches on every included machine (spec: settings must block the rest). */
  private async assertBreaksFit(c: PoolClient, breaks: z.infer<typeof Break>[]) {
    if (!breaks.some((b) => b.mode === "measured")) return;
    const fl = await c.query(`SELECT name FROM machine WHERE tenant_id = $1 AND status = 'included' AND pairing = 'first_last' ORDER BY name`, [DEFAULT_TENANT_ID]);
    if (fl.rowCount) throw new AppError("measured_break_needs_alternate", 409, fl.rows.map((r) => ({ field: "machine", problem: r.name })));
  }

  private async saveBreaks(c: PoolClient, shiftId: string, breaks: z.infer<typeof Break>[]) {
    for (const [i, b] of breaks.entries()) {
      await c.query(
        `INSERT INTO shift_break (shift_id, sort, name, kind, start_time, end_time, minutes, paid, mode, after_min, grace_min, extra)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [shiftId, i, b.name, b.kind, b.kind === "fixed" ? b.start : null, b.kind === "fixed" ? b.end : null, b.kind === "allowance" ? b.minutes : null,
         b.paid, b.mode, b.mode === "auto" ? b.afterMinutes : null, b.graceMinutes, b.extra]);
    }
  }

  // ---------- who works which shift ----------
  @Get("shift-assignments") @Needs("attendance.view")
  async assignments() {
    const r = await this.pool.query(
      `SELECT a.id, a.scope, a.scope_value "scopeValue", a.kind, a.shift_ids "shiftIds", to_char(a.rotation_start, 'YYYY-MM-DD') "rotationStart",
              to_char(a.effective_from, 'YYYY-MM-DD') "effectiveFrom", to_char(a.effective_to, 'YYYY-MM-DD') "effectiveTo",
              CASE WHEN a.scope = 'employee' THEN (SELECT e.code || ' ' || e.name FROM employee e WHERE e.id::text = a.scope_value) END "employeeLabel"
         FROM shift_assignment a WHERE a.tenant_id = $1
        ORDER BY array_position(ARRAY['company','site','department','employee'], a.scope), a.scope_value, a.effective_from DESC`, [DEFAULT_TENANT_ID]);
    return { assignments: r.rows };
  }

  @Post("shift-assignments") @Needs("settings.manage") @HttpCode(201)
  async assign(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({
      scope: Scope, scopeValue: z.string().trim().max(80).default(""), kind: z.enum(["fixed", "double", "rotation", "auto"]),
      shiftIds: z.array(Id).min(1).max(8), rotationStart: Day.nullable().default(null), effectiveFrom: Day, effectiveTo: Day.nullable().default(null),
    }).superRefine((a, ctx) => {
      if (a.scope === "company" && a.scopeValue) ctx.addIssue({ code: "custom", path: ["scopeValue"], message: "company has no value" });
      if (a.scope !== "company" && !a.scopeValue) ctx.addIssue({ code: "custom", path: ["scopeValue"], message: "required" });
      if (a.scope === "employee" && !z.uuid().safeParse(a.scopeValue).success) ctx.addIssue({ code: "custom", path: ["scopeValue"], message: "employee id" });
      if (a.kind === "fixed" && a.shiftIds.length !== 1) ctx.addIssue({ code: "custom", path: ["shiftIds"], message: "one shift" });
      if (a.kind === "double" && a.shiftIds.length !== 2) ctx.addIssue({ code: "custom", path: ["shiftIds"], message: "two shifts" });
      if ((a.kind === "rotation" || a.kind === "auto") && a.shiftIds.length < 2) ctx.addIssue({ code: "custom", path: ["shiftIds"], message: "two or more" });
      if (a.kind === "rotation" && !a.rotationStart) ctx.addIssue({ code: "custom", path: ["rotationStart"], message: "required" });
      if (a.effectiveTo && a.effectiveTo < a.effectiveFrom) ctx.addIssue({ code: "custom", path: ["effectiveTo"], message: "before start" });
    }), body);
    const known = await this.pool.query("SELECT count(*)::int n FROM shift WHERE tenant_id = $1 AND id = ANY($2) AND active", [DEFAULT_TENANT_ID, b.shiftIds]);
    if (known.rows[0].n !== new Set(b.shiftIds).size) throw new AppError("not_found", 404, [{ field: "shiftIds", problem: "unknown" }]);
    const r = await this.pool.query(
      `INSERT INTO shift_assignment (tenant_id, scope, scope_value, kind, shift_ids, rotation_start, effective_from, effective_to)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [DEFAULT_TENANT_ID, b.scope, b.scopeValue, b.kind, b.shiftIds, b.rotationStart, b.effectiveFrom, b.effectiveTo]);
    await auditSql(this.pool, "shift.assigned", me, { type: "shift_assignment", id: r.rows[0].id }, { scope: b.scope, kind: b.kind, from: b.effectiveFrom });
    return { id: r.rows[0].id };
  }

  /** Ending an assignment keeps history: it stops the day before `endOn`. Deleting is only for one that never took effect. */
  @Post("shift-assignments/:id/end") @Needs("settings.manage") @HttpCode(200)
  async endAssignment(@CurrentUser() me: SessionUser, @Param("id") idRaw: string, @Body() body: unknown) {
    const id = parse(Id, idRaw);
    const { lastDay } = parse(z.object({ lastDay: Day }), body);
    const a = (await this.pool.query(`SELECT to_char(effective_from, 'YYYY-MM-DD') ef FROM shift_assignment WHERE id = $1 AND tenant_id = $2`, [id, DEFAULT_TENANT_ID])).rows[0];
    if (!a) throw new AppError("not_found", 404);
    if (lastDay < a.ef) await this.pool.query("DELETE FROM shift_assignment WHERE id = $1", [id]);
    else await this.pool.query("UPDATE shift_assignment SET effective_to = $2 WHERE id = $1", [id, lastDay]);
    await auditSql(this.pool, "shift.assignment_ended", me, { type: "shift_assignment", id }, { lastDay });
    return { ok: true };
  }

  /** Likely shift times from the last 45 days of punches. Nothing is stored until the Admin saves one as a shift. */
  @Get("shifts/suggested") @Needs("settings.manage")
  async suggested() {
    const r = await this.pool.query<{ who: string; minute: number }>(
      `SELECT m.source_id || '|' || p.enrolled who, (extract(epoch FROM p.punch_at) / 60)::int "minute" FROM raw_punch p JOIN machine m ON m.id = p.machine_id
        WHERE m.tenant_id = $1 AND m.status = 'included' AND p.punch_at >= (SELECT max(x.punch_at) FROM raw_punch x) - interval '45 days'`, [DEFAULT_TENANT_ID]);
    const have = new Set((await this.pool.query("SELECT to_char(start_time, 'HH24:MI') || to_char(end_time, 'HH24:MI') k FROM shift WHERE tenant_id = $1", [DEFAULT_TENANT_ID])).rows.map((x) => x.k));
    return { suggestions: suggestShifts(r.rows).map((s) => ({ ...s, exists: have.has(s.start + s.end) })) };
  }

  // ---------- company ----------
  @Get("company") @Needs("attendance.view")
  async company() { return (await this.pool.query("SELECT name, coalesce(address, '') address FROM company WHERE tenant_id = $1 ORDER BY created_at LIMIT 1", [DEFAULT_TENANT_ID])).rows[0] ?? { name: "", address: "" }; }

  @Put("company") @Needs("settings.manage")
  async setCompany(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ name: z.string().trim().min(1).max(120), address: z.string().trim().max(500).default("") }), body);
    return this.tx(async (c) => {
      await c.query("UPDATE company SET name = $2, address = $3, updated_at = now() WHERE id = (SELECT id FROM company WHERE tenant_id = $1 ORDER BY created_at LIMIT 1)", [DEFAULT_TENANT_ID, b.name, b.address || null]);
      await auditSql(c, "company.changed", me, null, {});
      return { ok: true };
    });
  }

  /** The departments and sites employees have, to choose from. */
  @Get("people-groups") @Needs("attendance.view")
  async peopleGroups() {
    const of = async (col: "department" | "site") => (await this.pool.query(`SELECT min(btrim(${col})) v FROM employee WHERE tenant_id = $1 AND btrim(coalesce(${col}, '')) <> '' GROUP BY lower(btrim(${col})) ORDER BY 1`, [DEFAULT_TENANT_ID])).rows.map((x) => x.v as string);
    return { departments: await of("department"), sites: await of("site") };
  }

  // ---------- attendance rules ----------
  /** The company's rules in effect on `day` (today by default), and the history of changes. */
  @Get("rules") @Needs("attendance.view")
  async rules(@Query() query: unknown) {
    const { day } = parse(z.object({ day: Day.optional() }), query);
    const s = await loadSettings(this.pool);
    const on = day ?? localToday();
    const history = await this.pool.query(
      `SELECT r.id, r.scope, r.scope_value "scopeValue", to_char(r.effective_from, 'YYYY-MM-DD') "effectiveFrom", r.rules, r.created_at "createdAt", u.display_name "byName",
              CASE WHEN r.scope = 'employee' THEN (SELECT btrim(e.code || ' ' || e.name) FROM employee e WHERE e.id::text = r.scope_value) END "employeeLabel"
         FROM rule_setting r LEFT JOIN app_user u ON u.id = r.created_by WHERE r.tenant_id = $1 ORDER BY r.effective_from DESC, r.created_at DESC`, [DEFAULT_TENANT_ID]);
    return { day: on, rules: resolveRules(s.rules.filter((r) => r.scope === "company"), { id: "", site: null, department: null }, on), defaults: DEFAULT_RULES, history: history.rows };
  }

  /** A change from a date: earlier days keep the rules they had. */
  @Put("rules") @Needs("settings.manage")
  async setRules(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ scope: Scope.default("company"), scopeValue: z.string().trim().max(80).default(""), effectiveFrom: Day, rules: RulesPatch,
      replace: z.boolean().default(false),     // these rules are all that differ from this date (none: back to everyone's rules)
    }).refine((x) => (x.scope === "company" ? !x.scopeValue && !x.replace : !!x.scopeValue), { path: ["scopeValue"], message: "required" }), body);
    if (b.rules.noShiftHalfDayMinutes !== undefined && b.rules.noShiftFullDayMinutes !== undefined && b.rules.noShiftHalfDayMinutes > b.rules.noShiftFullDayMinutes)
      throw new AppError("validation_failed", 400, [{ field: "rules.noShiftHalfDayMinutes", problem: "above_full_day" }]);
    return this.tx(async (c) => {
      // "packing" and "Packing" are one department: keep the spelling already used
      if (b.scope !== "company") b.scopeValue = (await c.query("SELECT scope_value v FROM rule_setting WHERE tenant_id = $1 AND scope = $2 AND lower(scope_value) = lower($3) LIMIT 1", [DEFAULT_TENANT_ID, b.scope, b.scopeValue])).rows[0]?.v ?? b.scopeValue;
      // a second change from the same date adds to the first (overtime keys merge one by one)
      const cur = (await c.query(`SELECT rules FROM rule_setting WHERE tenant_id = $1 AND scope = $2 AND scope_value = $3 AND effective_from = $4 FOR UPDATE`,
        [DEFAULT_TENANT_ID, b.scope, b.scopeValue, b.effectiveFrom])).rows[0]?.rules ?? {};
      if (b.replace) for (const k of Object.keys(cur)) delete cur[k];
      const merged = { ...cur, ...b.rules, ...(cur.overtime || b.rules.overtime ? { overtime: { ...cur.overtime, ...b.rules.overtime } } : {}) };
      await c.query(
        `INSERT INTO rule_setting (tenant_id, scope, scope_value, effective_from, rules, created_by) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, scope, scope_value, effective_from) DO UPDATE SET rules = EXCLUDED.rules, created_by = EXCLUDED.created_by, created_at = now()`,
        [DEFAULT_TENANT_ID, b.scope, b.scopeValue, b.effectiveFrom, JSON.stringify(merged), me.id]);
      await auditSql(c, "rules.changed", me, null, { scope: b.scope, from: b.effectiveFrom, keys: Object.keys(b.rules) });
      return { ok: true };
    });
  }

  // ---------- holidays ----------
  @Get("holidays") @Needs("attendance.view")
  async holidays(@Query() query: unknown) {
    const { year } = parse(z.object({ year: z.coerce.number().int().min(2000).max(2100) }), query);
    const r = await this.pool.query(`SELECT id, to_char(day, 'YYYY-MM-DD') "day", name, site FROM holiday WHERE tenant_id = $1 AND extract(year FROM day) = $2 ORDER BY day`,
      [DEFAULT_TENANT_ID, year]);
    return { holidays: r.rows };
  }

  @Post("holidays") @Needs("settings.manage") @HttpCode(201)
  async addHoliday(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ day: Day, name: z.string().trim().min(1).max(80), site: z.string().trim().max(80).nullable().default(null) }), body);
    const r = await this.pool.query(`INSERT INTO holiday (tenant_id, day, name, site) VALUES ($1, $2, $3, $4) RETURNING id`, [DEFAULT_TENANT_ID, b.day, b.name, b.site || null])
      .catch((e) => { if (e.code === "23505") throw new AppError("holiday_exists", 409); throw e; });
    await auditSql(this.pool, "holiday.added", me, { type: "holiday", id: r.rows[0].id }, { day: b.day });
    return { id: r.rows[0].id };
  }

  @Post("holidays/:id/remove") @Needs("settings.manage") @HttpCode(200)
  async removeHoliday(@CurrentUser() me: SessionUser, @Param("id") id: string) {
    const r = await this.pool.query(`DELETE FROM holiday WHERE id = $1 AND tenant_id = $2 RETURNING to_char(day, 'YYYY-MM-DD') d`, [parse(Id, id), DEFAULT_TENANT_ID]);
    if (!r.rowCount) throw new AppError("not_found", 404);
    await auditSql(this.pool, "holiday.removed", me, { type: "holiday", id }, { day: r.rows[0].d });
    return { ok: true };
  }

  // ---------- leave types ----------
  @Get("leave-types") @Needs("attendance.view")
  async leaveTypes() {
    const r = await this.pool.query(`SELECT id, name, paid, half_allowed "halfAllowed", yearly_days::float "yearlyDays", accrual, carry_max::float "carryMax", balance_from "balanceFrom", active FROM leave_type WHERE tenant_id = $1 ORDER BY active DESC, lower(name)`,
      [DEFAULT_TENANT_ID]);
    return { leaveTypes: r.rows };
  }

  @Post("leave-types") @Needs("settings.manage") @HttpCode(201)
  async addLeaveType(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(LeaveType, body);
    const r = await this.pool.query(`INSERT INTO leave_type (tenant_id, name, paid, half_allowed, yearly_days, accrual, carry_max, balance_from) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [DEFAULT_TENANT_ID, b.name, b.paid, b.halfAllowed, b.yearlyDays, b.accrual, b.carryMax, b.balanceFrom]).catch(nameTaken);
    await auditSql(this.pool, "leave_type.created", me, { type: "leave_type", id: r.rows[0].id }, { name: b.name });
    return { id: r.rows[0].id };
  }

  @Patch("leave-types/:id") @Needs("settings.manage")
  async editLeaveType(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const b = parse(LeaveType.and(z.object({ active: z.boolean().default(true) })), body);
    const r = await this.pool.query(`UPDATE leave_type SET name = $3, paid = $4, half_allowed = $5, yearly_days = $6, active = $7, accrual = $8, carry_max = $9, balance_from = $10 WHERE id = $1 AND tenant_id = $2`,
      [parse(Id, id), DEFAULT_TENANT_ID, b.name, b.paid, b.halfAllowed, b.yearlyDays, b.active, b.accrual, b.carryMax, b.balanceFrom]).catch(nameTaken);
    if (!r.rowCount) throw new AppError("not_found", 404);
    await auditSql(this.pool, "leave_type.updated", me, { type: "leave_type", id }, { name: b.name, active: b.active });
    return { ok: true };
  }

  // ---------- pay groups ----------
  @Get("pay-groups") @Needs("attendance.view")
  async groups() {
    const r = await this.pool.query(`SELECT g.id, g.name, g.frequency, g.week_start "weekStart", g.month_start "monthStart", g.is_default "isDefault",
              to_char(g.anchor, 'YYYY-MM-DD') anchor, g.pay_day_offset "payDayOffset",
              (SELECT coalesce(json_agg(json_build_object('from', to_char(p.from_day, 'YYYY-MM-DD'), 'to', to_char(p.to_day, 'YYYY-MM-DD')) ORDER BY p.from_day), '[]')
                 FROM pay_period_custom p WHERE p.pay_group_id = g.id) "customPeriods",
              (SELECT count(*)::int FROM employee e WHERE e.tenant_id = g.tenant_id AND coalesce(e.pay_group_id, CASE WHEN g.is_default THEN g.id END) = g.id) employees,
              EXISTS (SELECT 1 FROM period_lock l WHERE l.pay_group_id = g.id) "hasLocks"
         FROM pay_group g WHERE g.tenant_id = $1 ORDER BY g.is_default DESC, lower(g.name)`, [DEFAULT_TENANT_ID]);
    return { payGroups: r.rows };
  }

  @Post("pay-groups") @Needs("settings.manage") @HttpCode(201)
  async addGroup(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(PayGroup, body);
    return this.tx(async (c) => {
      const r = await c.query(`INSERT INTO pay_group (tenant_id, name, frequency, week_start, month_start, anchor, pay_day_offset) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [DEFAULT_TENANT_ID, b.name, b.frequency, b.weekStart, b.monthStart, b.anchor, b.payDayOffset]).catch(nameTaken);
      await customPeriods(c, r.rows[0].id, b);
      await auditSql(c, "pay_group.created", me, { type: "pay_group", id: r.rows[0].id }, { name: b.name });
      return { id: r.rows[0].id };
    });
  }

  /** The period rule changes only while no period of the group is locked (locked periods must keep their dates). */
  @Patch("pay-groups/:id") @Needs("settings.manage")
  async editGroup(@CurrentUser() me: SessionUser, @Param("id") idRaw: string, @Body() body: unknown) {
    const id = parse(Id, idRaw);
    const b = parse(PayGroup, body);
    return this.tx(async (c) => {
      const cur = (await c.query(`SELECT frequency, week_start, month_start, to_char(anchor, 'YYYY-MM-DD') anchor FROM pay_group WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [id, DEFAULT_TENANT_ID])).rows[0];
      if (!cur) throw new AppError("not_found", 404);
      const changed = cur.frequency !== b.frequency || cur.week_start !== b.weekStart || cur.month_start !== b.monthStart || cur.anchor !== b.anchor;
      if (changed && (await c.query("SELECT 1 FROM period_lock WHERE pay_group_id = $1 LIMIT 1", [id])).rowCount) throw new AppError("pay_group_has_locks", 409);
      await c.query(`UPDATE pay_group SET name = $2, frequency = $3, week_start = $4, month_start = $5, anchor = $6, pay_day_offset = $7 WHERE id = $1`, [id, b.name, b.frequency, b.weekStart, b.monthStart, b.anchor, b.payDayOffset]).catch(nameTaken);
      await customPeriods(c, id, b);
      await auditSql(c, "pay_group.updated", me, { type: "pay_group", id }, { name: b.name, frequency: b.frequency });
      return { ok: true };
    });
  }

  // ---------- "Not confirmed" checklist ----------
  @Get("checklist") @Needs("attendance.view")
  async checklist() {
    const r = await this.pool.query(
      `SELECT substr(s.key, 11) item, s.confirmed, s.updated_at "updatedAt", u.display_name "byName" FROM app_setting s LEFT JOIN app_user u ON u.id = s.updated_by
        WHERE s.tenant_id = $1 AND s.key LIKE 'checklist.%'`, [DEFAULT_TENANT_ID]);
    const by = new Map(r.rows.map((x) => [x.item, x]));
    return { items: CHECKLIST.map((k) => by.get(k) ?? { item: k, confirmed: false }), allConfirmed: CHECKLIST.every((k) => by.get(k)?.confirmed) };
  }

  @Post("checklist/:item") @Needs("settings.manage") @HttpCode(200)
  async confirm(@CurrentUser() me: SessionUser, @Param("item") itemRaw: string, @Body() body: unknown) {
    const item = parse(z.enum(CHECKLIST), itemRaw);
    const { confirmed } = parse(z.object({ confirmed: z.boolean() }), body);
    await this.pool.query(
      `INSERT INTO app_setting (tenant_id, key, value, confirmed, updated_by, updated_at) VALUES ($1, $2, 'true', $3, $4, now())
       ON CONFLICT (tenant_id, key) DO UPDATE SET confirmed = EXCLUDED.confirmed, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [DEFAULT_TENANT_ID, `checklist.${item}`, confirmed, me.id]);
    await auditSql(this.pool, confirmed ? "settings.confirmed" : "settings.unconfirmed", me, null, { item });
    return { ok: true };
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
    catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
  }
}

const LeaveType = z.object({ name: Name, paid: z.boolean(), halfAllowed: z.boolean().default(true), yearlyDays: z.number().min(0).max(366).multipleOf(0.5).nullable().default(null),
  accrual: z.enum(["yearly", "monthly"]).default("yearly"), carryMax: z.number().min(0).max(366).multipleOf(0.5).nullable().default(null), balanceFrom: z.number().int().min(2000).max(2100).nullable().default(null),
}).refine((x) => x.carryMax === null || (x.yearlyDays !== null && x.balanceFrom !== null), { path: ["balanceFrom"], message: "carrying needs a yearly allowance and a first year" });
const PayGroup = z.object({
  name: Name, frequency: z.enum(["weekly", "biweekly", "semi_monthly", "monthly", "custom"]), weekStart: z.number().int().min(1).max(7).default(1), monthStart: z.number().int().min(1).max(28).default(1),
  anchor: Day.nullable().default(null), payDayOffset: z.number().int().min(0).max(31).default(0), customPeriods: z.array(z.object({ from: Day, to: Day })).max(400).default([]),
}).superRefine((g, ctx) => {
  if (g.frequency === "biweekly" && !g.anchor) ctx.addIssue({ code: "custom", path: ["anchor"], message: "first day of a two-week period" });
  const p = [...g.customPeriods].sort((a, b) => (a.from < b.from ? -1 : 1));
  p.forEach((x, i) => {
    if (x.to < x.from || Date.parse(x.to) - Date.parse(x.from) > 61 * 86_400_000) ctx.addIssue({ code: "custom", path: ["customPeriods"], message: "bad dates" });
    if (i && p[i - 1]!.to >= x.from) ctx.addIssue({ code: "custom", path: ["customPeriods"], message: "periods overlap" });
  });
});

/** Custom periods as entered; one that is already locked must stay exactly as it was. */
async function customPeriods(c: PoolClient, id: string, g: z.infer<typeof PayGroup>) {
  if (g.frequency !== "custom") return;
  const locked = await c.query("SELECT to_char(from_day, 'YYYY-MM-DD') f, to_char(to_day, 'YYYY-MM-DD') t FROM period_lock WHERE pay_group_id = $1", [id]);
  if (locked.rows.some((l) => !g.customPeriods.some((p) => p.from === l.f && p.to === l.t))) throw new AppError("pay_group_has_locks", 409);
  await c.query("DELETE FROM pay_period_custom WHERE pay_group_id = $1", [id]);
  await c.query("INSERT INTO pay_period_custom (pay_group_id, from_day, to_day) SELECT $1, * FROM unnest($2::date[], $3::date[])", [id, g.customPeriods.map((p) => p.from), g.customPeriods.map((p) => p.to)]);
}

function nameTaken(e: { code?: string }): never {
  if (e.code === "23505") throw new AppError("name_taken", 409, [{ field: "name", problem: "taken" }]);
  throw e;
}


import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { BLOCKING, DEFAULT_TENANT_ID, addDays, periodsBetween, type DayStatus } from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";
import { leaveBalances } from "./leave";
import { TimesheetService, type EmployeeView } from "./timesheet.service";

const Id = z.uuid();
export const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), "not a date");
const Reason = z.string().trim().min(1).max(300);
const STATUSES = ["present", "half_day", "absent", "exception", "waiting", "weekly_off", "holiday", "leave", "not_employed"] as const;
export const Range = z.object({ from: Day, to: Day }).refine((r) => r.from <= r.to && days(r.from, r.to) <= 62, { message: "range too long", path: ["to"] });

function days(a: string, b: string) { return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1; }

/** Today as this PC's wall clock shows it. */
export function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Narrow a list to a department and a site; "-" means people with none. */
export const Group = { department: z.string().trim().max(80).optional(), site: z.string().trim().max(80).optional() };
export function inGroup(e: { department: string | null; site: string | null }, g: { department?: string; site?: string }): boolean {
  const same = (have: string | null, want?: string) => !want || (want === "-" ? !have?.trim() : have?.trim().toLowerCase() === want.toLowerCase());
  return same(e.department, g.department) && same(e.site, g.site);
}

/** Runs of absent working days. Weekly offs and holidays in between neither count nor end a run. */
export function absentRuns(days: { date: string; status: DayStatus }[]): { from: string; to: string; days: number }[] {
  const out: { from: string; to: string; days: number }[] = [];
  let open = false;
  for (const d of days) {
    if (d.status === "absent") {
      const last = out.at(-1);
      if (open && last) { last.to = d.date; last.days++; } else out.push({ from: d.date, to: d.date, days: 1 });
      open = true;
    } else if (d.status !== "weekly_off" && d.status !== "holiday") open = false;
  }
  return out;
}

const SORTS = ["code", "name", "department", "in", "out", "hours", "late", "ot"] as const;
/** Employees in the chosen order; people with nothing to compare always come last. */
function sortViews(list: EmployeeView[], by: (typeof SORTS)[number], desc: boolean): EmployeeView[] {
  const sum = (v: EmployeeView, k: "payableMinutes" | "lateMinutes" | "otMinutes") => v.days.reduce((a, d) => a + d[k], 0) || null;
  const key = (v: EmployeeView): string | number | null => {
    switch (by) {
      case "code": return v.employee.code.toLowerCase();
      case "name": return v.employee.name.toLowerCase() || null;
      case "department": return v.employee.department?.toLowerCase() || null;
      case "in": return v.days[0]?.firstIn ?? null;
      case "out": return v.days[0]?.lastOut ?? null;
      case "hours": return sum(v, "payableMinutes");
      case "late": return sum(v, "lateMinutes");
      case "ot": return sum(v, "otMinutes");
    }
  };
  const cmp = (a: string | number, b: string | number) => (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true }));
  return list.map((v) => ({ v, k: key(v) })).sort((a, b) =>
    a.k === null || b.k === null ? Number(a.k === null) - Number(b.k === null) : (desc ? -1 : 1) * cmp(a.k, b.k)).map((x) => x.v);
}

export function totals(v: EmployeeView) {
  const t = { paidDays: 0, presentDays: 0, absentDays: 0, leaveDays: 0, payableMinutes: 0, otMinutes: 0, otApprovedMinutes: 0, lateMinutes: 0,
    earlyMinutes: 0, lateDays: 0, exceptions: 0, waiting: 0, weeklyOffs: 0, holidays: 0 };
  for (const d of v.days) {
    t.presentDays += d.dayValue; t.leaveDays += d.leaveValue;
    if (d.leavePaid) t.paidDays += d.leaveValue;
    t.paidDays += d.dayValue;
    if (d.status === "absent") t.absentDays += 1;
    if (d.status === "half_day") t.absentDays += 0.5;
    if (d.status === "leave" && d.leaveValue === 0.5 && d.dayValue === 0) t.absentDays += 0.5;
    t.payableMinutes += d.payableMinutes; t.otMinutes += d.otMinutes; t.otApprovedMinutes += d.otApprovedMinutes ?? 0;
    t.lateMinutes += d.lateMinutes; t.earlyMinutes += d.earlyMinutes; if (d.lateMinutes > 0) t.lateDays++;
    if (d.status === "exception") t.exceptions++;
    if (d.status === "waiting") t.waiting++;
    if (d.status === "weekly_off") t.weeklyOffs++;
    if (d.status === "holiday") t.holidays++;
  }
  // weekly overtime is counted per week, not per day
  for (const w of v.weeks) { t.otMinutes += w.otMinutes; }
  return t;
}

@Controller("timesheet")
export class TimesheetController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(TimesheetService) private readonly ts: TimesheetService) {}

  /** Daily, weekly and monthly views: every employee with a row for every day, filtered and paged on the server. */
  @Get() @Needs("attendance.view")
  async list(@Query() query: unknown) {
    const q = parse(z.object({
      from: Day, to: Day, q: z.string().trim().max(80).default(""), status: z.enum([...STATUSES, "late", "ot", "problem"]).optional(),
      ...Group, shiftId: Id.optional(), sort: z.enum(SORTS).optional(), dir: z.enum(["asc", "desc"]).default("asc"),
      page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50),
    }), query);
    parse(Range, q);
    const all = (await this.ts.compute(q.from, q.to)).views;
    // the counts beside each status belong to the chosen group, so they always add up to the list
    const views = all.filter((v) => inGroup(v.employee, q) && (!q.shiftId || v.days.some((d) => d.shiftIds.includes(q.shiftId!))));
    const counts: Record<string, number> = {}, now = localToday();
    for (const v of views) for (const d of v.days) {
      if (d.status === "waiting" && d.date > now) continue;        // days still to come are not waiting for anyone
      counts[d.status] = (counts[d.status] ?? 0) + 1;
      if (d.lateMinutes > 0) counts.late = (counts.late ?? 0) + 1;
      if (d.otMinutes > 0) counts.ot = (counts.ot ?? 0) + 1;
    }
    const needle = q.q.toLowerCase();
    const match = (v: EmployeeView) =>
      (!needle || v.employee.code.toLowerCase().includes(needle) || v.employee.name.toLowerCase().includes(needle)) &&
      (!q.status || v.days.some((d) =>
        q.status === "late" ? d.lateMinutes > 0 : q.status === "ot" ? d.otMinutes > 0 :
        q.status === "problem" ? d.status === "exception" || d.status === "waiting" : d.status === q.status));
    const hit = q.sort ? sortViews(views.filter(match), q.sort, q.dir === "desc") : views.filter(match);
    const page = hit.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
    return {
      from: q.from, to: q.to, total: hit.length, page: q.page, pageSize: q.pageSize, counts,
      employees: page.map((v) => ({ employee: pick(v.employee), days: v.days, weeks: v.weeks, totals: totals(v) })),
    };
  }

  /** One employee: days, the punches behind them, HR's corrections and adjustments from locked periods. */
  @Get("employee/:id") @Needs("attendance.view")
  async employee(@Param("id") idRaw: string, @Query() query: unknown) {
    const id = parse(Id, idRaw);
    const r = parse(Range, query);
    const { views } = await this.ts.compute(r.from, r.to, [id]);
    const v = views[0];
    if (!v) {
      const e = await this.pool.query("SELECT 1 FROM employee WHERE id = $1 AND tenant_id = $2", [id, DEFAULT_TENANT_ID]);
      if (!e.rowCount) throw new AppError("not_found", 404);
      return { employee: null, days: [], weeks: [], totals: null, punches: [], corrections: [], adjustments: [] };
    }
    const [punches, corrections, adjustments, leave] = await Promise.all([
      this.pool.query(
        `SELECT p.id::text id, to_char(p.punch_at, 'YYYY-MM-DD HH24:MI:SS') "at", m.name machine, p.direction,
                EXISTS (SELECT 1 FROM correction c WHERE c.raw_punch_id = p.id AND c.revoked_at IS NULL) ignored
           FROM enrolment x JOIN machine m ON m.source_id = x.source_id AND m.status = 'included'
           JOIN raw_punch p ON p.machine_id = m.id AND p.enrolled = x.enrolled
          WHERE x.employee_id = $1 AND p.punch_at >= $2::date - 1 AND p.punch_at < $3::date + 2 ORDER BY p.punch_at`, [id, r.from, r.to]),
      this.pool.query(
        `SELECT c.id, to_char(c.day, 'YYYY-MM-DD') "day", c.kind, to_char(c.punch_at, 'YYYY-MM-DD HH24:MI:SS') "punchAt", c.direction,
                c.raw_punch_id::text "rawPunchId", c.status, c.shift_id "shiftId", c.ot_minutes "otMinutes", c.reason,
                u.display_name "byName", c.created_at "createdAt", c.revoked_at "revokedAt", ru.display_name "revokedByName"
           FROM correction c JOIN app_user u ON u.id = c.created_by LEFT JOIN app_user ru ON ru.id = c.revoked_by
          WHERE c.employee_id = $1 AND c.day BETWEEN $2 AND $3 ORDER BY c.created_at`, [id, r.from, r.to]),
      this.adjustments([id], r.from, r.to),
      this.pool.query(
        `SELECT l.id, to_char(l.day, 'YYYY-MM-DD') "day", t.name "type", t.paid, l.half, l.reason FROM leave_entry l JOIN leave_type t ON t.id = l.type_id
          WHERE l.employee_id = $1 AND l.day BETWEEN $2 AND $3 ORDER BY l.day`, [id, r.from, r.to]),
    ]);
    return { employee: pick(v.employee), days: v.days, weeks: v.weeks, totals: totals(v), punches: punches.rows,
      corrections: corrections.rows, adjustments, leave: leave.rows };
  }

  /** Lines from locked periods, shown in the period they were carried into (or still waiting to be carried). */
  private async adjustments(ids: string[], from: string, to: string) {
    const r = await this.pool.query(
      `SELECT a.id, a.employee_id "employeeId", to_char(a.original_day, 'YYYY-MM-DD') "originalDay", a.delta, a.created_at "createdAt",
              to_char(cl.from_day, 'YYYY-MM-DD') "carriedFrom", to_char(cl.to_day, 'YYYY-MM-DD') "carriedTo"
         FROM timesheet_adjustment a LEFT JOIN period_lock cl ON cl.id = a.carried_by
        WHERE a.employee_id = ANY($1) AND (a.carried_by IS NULL OR (cl.from_day <= $3 AND cl.to_day >= $2)) ORDER BY a.original_day, a.created_at`,
      [ids, from, to]);
    return r.rows;
  }

  /** The exceptions list: every day HR must look at, with what is wrong. Blocking problems first. */
  @Get("exceptions") @Needs("attendance.view")
  async exceptions(@Query() query: unknown) {
    const r = parse(Range, query);
    const { views } = await this.ts.compute(r.from, r.to);
    const items = [];
    for (const v of views) for (const d of v.days) {
      if (!d.exceptions.length || d.locked) continue;
      items.push({ employee: pick(v.employee), date: d.date, status: d.status, exceptions: d.exceptions, punches: d.punches, shiftIds: d.shiftIds,
        blocking: d.exceptions.some((e) => (BLOCKING as readonly string[]).includes(e.code)) });
    }
    items.sort((a, b) => Number(b.blocking) - Number(a.blocking) || (a.date < b.date ? -1 : a.date > b.date ? 1 : a.employee.code.localeCompare(b.employee.code)));
    return { from: r.from, to: r.to, items, warnings: await this.ts.lowPunchWarnings(this.pool, r.from, r.to) };
  }

  /** Home: today's present, absent, late and problems, and the last successful read. */
  @Get("today") @Needs("attendance.view")
  async today() {
    const today = localToday();
    const { views } = await this.ts.compute(today, today);
    const c: Record<DayStatus | "late", number> = { present: 0, half_day: 0, absent: 0, exception: 0, waiting: 0, weekly_off: 0, holiday: 0, leave: 0, not_employed: 0, late: 0 };
    for (const v of views) for (const d of v.days) { c[d.status]++; if (d.lateMinutes > 0) c.late++; }
    // the week so far (to catch problems from earlier days still open)
    const weekFrom = addDays(today, -6);
    const recent = await this.ts.compute(weekFrom, today);
    let problems = 0;
    for (const v of recent.views) for (const d of v.days) if (d.status === "exception" && !d.locked) problems++;
    return { date: today, employees: views.length, counts: c, problemsThisWeek: problems, problemsFrom: weekFrom };
  }

  /** Home: the last two weeks day by day, each department on the last day, and the people to follow up. */
  @Get("overview") @Needs("attendance.view")
  async overview(@Query() query: unknown) {
    const { date = localToday() } = parse(z.object({ date: Day.optional() }), query);
    const from = addDays(date, -13);
    const { views } = await this.ts.compute(from, date);
    const empty = () => ({ employees: 0, present: 0, late: 0, absent: 0, leave: 0, off: 0, exception: 0, waiting: 0 });
    const add = (c: ReturnType<typeof empty>, d: EmployeeView["days"][number]) => {
      if (d.status === "not_employed") return;
      c.employees++;
      if (d.status === "present" || d.status === "half_day") { c.present++; if (d.lateMinutes > 0) c.late++; }
      else if (d.status === "weekly_off" || d.status === "holiday") c.off++;
      else c[d.status]++;
    };
    const days = Array.from({ length: 14 }, (_, i) => ({ date: addDays(from, i), ...empty() }));
    const byDate = new Map(days.map((d) => [d.date, d]));
    const departments = new Map<string, { name: string } & ReturnType<typeof empty>>();
    const late = [], absent = [];
    let otMinutes = 0, otWaiting = 0;
    for (const v of views) {
      for (const d of v.days) {
        const c = byDate.get(d.date);
        if (c) add(c, d);
        if (d.otMinutes > 0) { otMinutes += d.otMinutes; if (d.otApprovedMinutes === null && !d.locked) otWaiting++; }
      }
      const last = v.days.at(-1);
      if (!last || last.date !== date || last.status === "not_employed") continue;
      const name = v.employee.department?.trim() ?? "", k = name.toLowerCase();
      const dep = departments.get(k) ?? { name, ...empty() };
      departments.set(k, dep);
      add(dep, last);
      if (last.lateMinutes > 0) late.push({ employee: pick(v.employee), firstIn: last.firstIn, lateMinutes: last.lateMinutes, lateDays: v.days.filter((d) => d.lateMinutes > 0).length });
      const run = absentRuns(v.days).at(-1);
      if (last.status === "absent" && run) absent.push({ employee: pick(v.employee), since: run.from, days: run.days });
    }
    late.sort((a, b) => b.lateMinutes - a.lateMinutes);
    absent.sort((a, b) => b.days - a.days);
    return { date, days, departments: [...departments.values()].sort((a, b) => Number(!a.name) - Number(!b.name) || a.name.localeCompare(b.name)),
      late: late.slice(0, 6), absent: absent.slice(0, 6), lateTotal: late.length, absentTotal: absent.length, otMinutes, otWaiting };
  }
}

/** Overtime is money: correcting a day is not enough to approve it. */
function mayApprove(me: SessionUser) { if (!me.permissions.includes("attendance.approve")) throw new AppError("not_allowed", 403); }

@Controller("corrections")
export class CorrectionsController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(TimesheetService) private readonly ts: TimesheetService) {}

  /** HR's correction to a day. Every one has a reason and goes to the activity log. A locked day is refused. */
  @Post() @Needs("attendance.edit") @HttpCode(201)
  async create(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const At = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/).transform((s) => (s.length === 16 ? `${s}:00` : s));
    const b = parse(z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("add_punch"), punchAt: At, direction: z.enum(["in", "out"]).nullable().default(null) }),
      z.object({ kind: z.literal("ignore_punch"), rawPunchId: z.string().regex(/^\d{1,18}$/) }),
      z.object({ kind: z.literal("set_status"), status: z.enum(["present", "half_day", "absent"]) }),
      z.object({ kind: z.literal("set_shift"), shiftId: Id }),
      z.object({ kind: z.literal("approve_ot"), otMinutes: z.number().int().min(0).max(1440) }),
      z.object({ kind: z.literal("accept") }),
    ]).and(z.object({ employeeId: Id, day: Day, reason: Reason })), body);
    if (b.kind === "approve_ot") mayApprove(me);
    await this.ts.assertOpen(this.pool, b.employeeId, b.day);
    const emp = await this.pool.query("SELECT 1 FROM employee WHERE id = $1 AND tenant_id = $2", [b.employeeId, DEFAULT_TENANT_ID]);
    if (!emp.rowCount) throw new AppError("not_found", 404);
    if (b.kind === "add_punch") {
      // the added time must belong near this work day (from the day before to the morning after)
      const t = b.punchAt.slice(0, 10);
      if (t < addDays(b.day, -1) || t > addDays(b.day, 1)) throw new AppError("validation_failed", 400, [{ field: "punchAt", problem: "far_from_day" }]);
    }
    if (b.kind === "ignore_punch") {
      const own = await this.pool.query(
        `SELECT 1 FROM raw_punch p JOIN machine m ON m.id = p.machine_id JOIN enrolment x ON x.source_id = m.source_id AND x.enrolled = p.enrolled
          WHERE p.id = $1 AND x.employee_id = $2`, [b.rawPunchId, b.employeeId]);
      if (!own.rowCount) throw new AppError("not_found", 404);
    }
    if (b.kind === "set_shift") {
      const s = await this.pool.query("SELECT 1 FROM shift WHERE id = $1 AND tenant_id = $2", [b.shiftId, DEFAULT_TENANT_ID]);
      if (!s.rowCount) throw new AppError("not_found", 404);
    }
    const r = await this.pool.query(
      `INSERT INTO correction (employee_id, day, kind, punch_at, direction, raw_punch_id, status, shift_id, ot_minutes, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [b.employeeId, b.day, b.kind, b.kind === "add_punch" ? b.punchAt : null, b.kind === "add_punch" ? b.direction : null,
       b.kind === "ignore_punch" ? b.rawPunchId : null, b.kind === "set_status" ? b.status : null, b.kind === "set_shift" ? b.shiftId : null,
       b.kind === "approve_ot" ? b.otMinutes : null, b.reason, me.id]);
    await auditSql(this.pool, "attendance.corrected", me, { type: "employee", id: b.employeeId }, { day: b.day, kind: b.kind, correctionId: r.rows[0].id });
    return { id: r.rows[0].id };
  }

  /** Corrections are never edited: a mistaken one is withdrawn (with a reason) and a new one made. */
  @Post(":id/revoke") @Needs("attendance.edit") @HttpCode(200)
  async revoke(@CurrentUser() me: SessionUser, @Param("id") idRaw: string, @Body() body: unknown) {
    const id = parse(Id, idRaw);
    const { reason } = parse(z.object({ reason: Reason }), body);
    const c = (await this.pool.query(`SELECT employee_id, kind, to_char(day, 'YYYY-MM-DD') "day", revoked_at FROM correction WHERE id = $1`, [id])).rows[0];
    if (!c) throw new AppError("not_found", 404);
    if (c.revoked_at) throw new AppError("already_revoked", 409);
    if (c.kind === "approve_ot") mayApprove(me);
    await this.ts.assertOpen(this.pool, c.employee_id, c.day);
    await this.pool.query("UPDATE correction SET revoked_at = now(), revoked_by = $2 WHERE id = $1", [id, me.id]);
    await auditSql(this.pool, "attendance.correction_withdrawn", me, { type: "employee", id: c.employee_id }, { day: c.day, correctionId: id });
    return { ok: true };
  }

  /** One change to many days: add each day's missing punch, mark the days, or accept them. All are saved, or none. */
  @Post("bulk") @Needs("attendance.edit") @HttpCode(201)
  async bulk(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const Item = z.object({ employeeId: Id, day: Day });
    const At = z.string().regex(/^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/).transform((s) => `${s}:00`);
    const b = parse(z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("add_punch"), items: z.array(Item.extend({ punchAt: At, direction: z.enum(["in", "out"]).nullable().default(null) })).min(1).max(1000), reason: Reason }),
      z.object({ kind: z.literal("set_status"), status: z.enum(["present", "half_day", "absent"]), items: z.array(Item).min(1).max(1000), reason: Reason }),
      z.object({ kind: z.literal("accept"), items: z.array(Item).min(1).max(1000), reason: Reason }),
    ]), body);
    if (new Set(b.items.map((i) => `${i.employeeId}|${i.day}`)).size !== b.items.length) throw new AppError("validation_failed", 400, [{ field: "items", problem: "repeated_day" }]);
    const punches = b.kind === "add_punch" ? b.items : null;
    if (punches?.some((i) => i.punchAt.slice(0, 10) < addDays(i.day, -1) || i.punchAt.slice(0, 10) > addDays(i.day, 1))) throw new AppError("validation_failed", 400, [{ field: "punchAt", problem: "far_from_day" }]);
    return this.tx(async (c) => {
      const ids = [...new Set(b.items.map((i) => i.employeeId))];
      if ((await c.query("SELECT 1 FROM employee WHERE tenant_id = $1 AND id = ANY($2)", [DEFAULT_TENANT_ID, ids])).rowCount !== ids.length) throw new AppError("not_found", 404);
      await this.ts.assertAllOpen(c, b.items);
      const r = await c.query(
        `INSERT INTO correction (employee_id, day, kind, punch_at, direction, status, reason, created_by)
         SELECT e, d, $5, p, x, $6, $7, $8 FROM unnest($1::uuid[], $2::date[], $3::timestamp[], $4::text[]) t(e, d, p, x) RETURNING id`,
        [b.items.map((i) => i.employeeId), b.items.map((i) => i.day), b.items.map((_, n) => punches?.[n]!.punchAt ?? null), b.items.map((_, n) => punches?.[n]!.direction ?? null),
         b.kind, b.kind === "set_status" ? b.status : null, b.reason, me.id]);
      await auditSql(c, "attendance.bulk_corrected", me, null, { kind: b.kind, days: b.items.length, people: ids.length });
      return { ids: r.rows.map((x) => x.id as string) };
    });
  }

  /** Take back a change made to many days. Any already withdrawn are left as they are. */
  @Post("bulk-revoke") @Needs("attendance.edit") @HttpCode(200)
  async bulkRevoke(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ ids: z.array(Id).min(1).max(1000), reason: Reason }), body);
    return this.tx(async (c) => {
      const rows = (await c.query(`SELECT c.id, c.kind, c.employee_id "employeeId", to_char(c.day, 'YYYY-MM-DD') "day" FROM correction c JOIN employee e ON e.id = c.employee_id
        WHERE e.tenant_id = $1 AND c.id = ANY($2) AND c.revoked_at IS NULL FOR UPDATE OF c`, [DEFAULT_TENANT_ID, b.ids])).rows;
      if (!rows.length) throw new AppError("already_revoked", 409);
      if (rows.some((r) => r.kind === "approve_ot")) mayApprove(me);
      await this.ts.assertAllOpen(c, rows);
      await c.query("UPDATE correction SET revoked_at = now(), revoked_by = $2 WHERE id = ANY($1)", [rows.map((r) => r.id), me.id]);
      await auditSql(c, "attendance.bulk_withdrawn", me, null, { days: rows.length });
      return { withdrawn: rows.length };
    });
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock_shared(hashtext('tims.period_lock'))");       // no period is locked while we write
      const r = await fn(c); await c.query("COMMIT"); return r;
    } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
  }

  /** Approve overtime for many days at once (each still gets the reason). */
  @Post("approve-ot") @Needs("attendance.approve") @HttpCode(200)
  async approveOt(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ items: z.array(z.object({ employeeId: Id, day: Day, otMinutes: z.number().int().min(0).max(1440) })).min(1).max(1000), reason: Reason }), body);
    for (const i of b.items) await this.ts.assertOpen(this.pool, i.employeeId, i.day);
    await this.pool.query(
      `INSERT INTO correction (employee_id, day, kind, ot_minutes, reason, created_by)
       SELECT e, d, 'approve_ot', m, $4, $5 FROM unnest($1::uuid[], $2::date[], $3::int[]) t(e, d, m)`,
      [b.items.map((i) => i.employeeId), b.items.map((i) => i.day), b.items.map((i) => i.otMinutes), b.reason, me.id]);
    await auditSql(this.pool, "attendance.ot_approved", me, null, { days: b.items.length });
    return { approved: b.items.length };
  }
}

@Controller("leave")
export class LeaveController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(TimesheetService) private readonly ts: TimesheetService) {}

  /** Leave entry by HR, for one day or a run of days. Weekly offs and holidays inside the run are skipped. */
  @Post() @Needs("attendance.edit") @HttpCode(201)
  async add(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ employeeId: Id, from: Day, to: Day, typeId: Id, half: z.boolean().default(false), reason: z.string().trim().max(300).default("") })
      .refine((x) => x.from <= x.to && days(x.from, x.to) <= 62 && (!x.half || x.from === x.to), { path: ["to"], message: "bad range" }), body);
    const type = (await this.pool.query("SELECT half_allowed FROM leave_type WHERE id = $1 AND tenant_id = $2 AND active", [b.typeId, DEFAULT_TENANT_ID])).rows[0];
    if (!type) throw new AppError("not_found", 404);
    if (b.half && !type.half_allowed) throw new AppError("validation_failed", 400, [{ field: "half", problem: "not_allowed" }]);
    const { views, loaded } = await this.ts.compute(b.from, b.to, [b.employeeId]);
    const input = loaded.inputs.get(b.employeeId);
    if (!views[0] || !input) throw new AppError("not_found", 404);
    // by the rules, not the day's status: a weekly off that is still waiting for data is still a weekly off
    const dow = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
    const dates = input.days.filter((d) => !d.holiday && !d.rules.weeklyOffDays.includes(dow(d.date))
      && (!input.joinedOn || d.date >= input.joinedOn) && (!input.leftOn || d.date <= input.leftOn)).map((d) => d.date);
    if (!dates.length) throw new AppError("validation_failed", 400, [{ field: "from", problem: "no_working_days" }]);
    for (const d of dates) await this.ts.assertOpen(this.pool, b.employeeId, d);
    const r = await this.pool.query(
      `INSERT INTO leave_entry (employee_id, day, type_id, half, reason, created_by) SELECT $1, d, $2, $3, $4, $5 FROM unnest($6::date[]) d
       ON CONFLICT (employee_id, day) DO UPDATE SET type_id = EXCLUDED.type_id, half = EXCLUDED.half, reason = EXCLUDED.reason`,
      [b.employeeId, b.typeId, b.half, b.reason || null, me.id, dates]);
    await auditSql(this.pool, "leave.entered", me, { type: "employee", id: b.employeeId }, { from: b.from, to: b.to, days: dates.length, half: b.half });
    return { days: r.rowCount };
  }

  @Post("remove") @Needs("attendance.edit") @HttpCode(200)
  async remove(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ employeeId: Id, day: Day }), body);
    await this.ts.assertOpen(this.pool, b.employeeId, b.day);
    const r = await this.pool.query("DELETE FROM leave_entry WHERE employee_id = $1 AND day = $2", [b.employeeId, b.day]);
    if (!r.rowCount) throw new AppError("not_found", 404);
    await auditSql(this.pool, "leave.removed", me, { type: "employee", id: b.employeeId }, { day: b.day });
    return { ok: true };
  }

  /** Balances for a calendar year: carried in, credited, changed by HR, taken and left. */
  @Get("balances") @Needs("attendance.view")
  async balances(@Query() query: unknown) {
    const q = parse(z.object({ employeeId: Id, year: z.coerce.number().int().min(2000).max(2100) }), query);
    const balances = (await leaveBalances(this.pool, [q.employeeId], q.year, localToday())).get(q.employeeId);
    if (!balances) throw new AppError("not_found", 404);
    const r = await this.pool.query(
      `SELECT a.id, t.name "type", a.days::float days, a.reason, u.display_name "byName", a.created_at "createdAt" FROM leave_adjustment a
         JOIN leave_type t ON t.id = a.type_id JOIN app_user u ON u.id = a.created_by WHERE a.employee_id = $1 AND a.year = $2 ORDER BY a.created_at`, [q.employeeId, q.year]);
    return { balances, adjustments: r.rows };
  }

  /** An opening balance, or a change to a balance. A wrong one is put right by another, so the history stays. */
  @Post("adjust") @Needs("attendance.plan") @HttpCode(201)
  async adjust(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ employeeId: Id, typeId: Id, year: z.number().int().min(2000).max(2100), days: z.number().min(-366).max(366).multipleOf(0.5).refine((n) => n !== 0), reason: Reason }), body);
    const ok = await this.pool.query("SELECT 1 FROM employee e, leave_type t WHERE e.id = $1 AND t.id = $2 AND e.tenant_id = $3 AND t.tenant_id = $3 AND t.active AND t.yearly_days IS NOT NULL", [b.employeeId, b.typeId, DEFAULT_TENANT_ID]);
    if (!ok.rowCount) throw new AppError("not_found", 404);
    const r = await this.pool.query("INSERT INTO leave_adjustment (employee_id, type_id, year, days, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [b.employeeId, b.typeId, b.year, b.days, b.reason, me.id]);
    await auditSql(this.pool, "leave.adjusted", me, { type: "employee", id: b.employeeId }, { year: b.year, days: b.days });
    return { id: r.rows[0].id };
  }
}

@Controller("periods")
export class PeriodsController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(TimesheetService) private readonly ts: TimesheetService) {}

  /** The pay group's periods around today: the recent ones and the current one, with their lock state. */
  @Get() @Needs("attendance.view")
  async list(@Query() query: unknown) {
    const q = parse(z.object({ payGroupId: Id.optional() }), query);
    const groups = await this.ts.payGroups();
    const g = q.payGroupId ? groups.find((x) => x.id === q.payGroupId) : groups.find((x) => x.isDefault) ?? groups[0];
    if (!g) throw new AppError("not_found", 404);
    const today = localToday();
    const back = g.frequency === "weekly" ? addDays(today, -7 * 7) : addDays(today, g.frequency === "biweekly" || g.frequency === "semi_monthly" ? -14 * 7 : -31 * 5);
    const periods = periodsBetween(g, back, today).reverse();
    const locks = await this.pool.query(
      `SELECT l.id, to_char(l.from_day, 'YYYY-MM-DD') "from", l.locked_at "lockedAt", u.display_name "byName", l.override_reason "overrideReason"
         FROM period_lock l JOIN app_user u ON u.id = l.locked_by WHERE l.pay_group_id = $1`, [g.id]);
    const byFrom = new Map(locks.rows.map((l) => [l.from, l]));
    return { payGroups: groups, payGroup: g, current: periods.find((p) => p.from <= today && p.to >= today) ?? null,
      periods: periods.map((p) => ({ ...p, lock: byFrom.get(p.from) ?? null })) };
  }

  /** What stands between this period and approval. */
  @Get("check") @Needs("attendance.view")
  async check(@Query() query: unknown) {
    const q = parse(z.object({ payGroupId: Id, from: Day }), query);
    const g = (await this.ts.payGroups()).find((x) => x.id === q.payGroupId);
    if (!g) throw new AppError("not_found", 404);
    const { views, ...c } = await this.ts.check(this.pool, g, q.from);
    return c;
  }

  @Post("lock") @Needs("attendance.approve") @HttpCode(200)
  async lock(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ payGroupId: Id, from: Day, overrideReason: Reason.optional() }), body);
    return this.ts.lock(me, b.payGroupId, b.from, b.overrideReason ?? null);
  }

  @Post(":id/reopen") @Needs("attendance.approve") @HttpCode(200)
  async reopen(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const { reason } = parse(z.object({ reason: Reason }), body);
    return this.ts.reopen(me, parse(Id, id), reason);
  }
}

function pick(e: EmployeeView["employee"]) {
  return { id: e.id, code: e.code, name: e.name, department: e.department, site: e.site, payGroupId: e.payGroupId };
}

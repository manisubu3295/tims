import { Body, Controller, Get, HttpCode, Inject, Post, Put, Query } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { DEFAULT_TENANT_ID, addDays } from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";
import { loadEmployees, type Loaded } from "./load";
import { TimesheetService, type EmployeeView } from "./timesheet.service";
import { Day, Group, Range, inGroup } from "./timesheet.controller";

/** What the roster says for one day, whether it was planned here or follows from the usual shifts. */
export interface PlannedDay {
  date: string; employed: boolean; planned: boolean; off: boolean; shiftIds: string[]; auto: boolean;
  /** HR already chose the shift for this day on the attendance page; that wins over the roster */
  corrected: boolean;
  /** what the day would be without a plan of its own */
  usual: { off: boolean; shiftIds: string[] };
  holiday: string | null; leave: string | null; locked: boolean;
}

export function plannedDays(v: EmployeeView, loaded: Loaded): PlannedDay[] {
  const input = loaded.inputs.get(v.employee.id)!, fixes = loaded.corrections.get(v.employee.id) ?? [];
  return input.days.map((d, i) => {
    const off = d.rules.weeklyOffDays.includes(new Date(`${d.date}T00:00:00Z`).getUTCDay()), shiftIds = d.plan.kind === "fixed" ? d.plan.shifts.map((s) => s.id) : [];
    return {
    date: d.date, employed: v.days[i]!.status !== "not_employed", planned: loaded.roster.has(`${v.employee.id}|${d.date}`),
    off, shiftIds, usual: loaded.usual.get(`${v.employee.id}|${d.date}`) ?? { off, shiftIds }, auto: d.plan.kind === "auto",
    corrected: fixes.some((c) => c.day === d.date && c.kind === "set_shift"),
    holiday: d.holiday?.name ?? null, leave: d.leave?.name ?? null, locked: v.days[i]!.locked,
    };
  });
}

@Controller("roster")
export class RosterController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(TimesheetService) private readonly ts: TimesheetService) {}

  /** Who works which shift on which day, and how many people each shift has on each day. */
  @Get() @Needs("attendance.view")
  async list(@Query() query: unknown) {
    const q = parse(z.object({ from: Day, to: Day, q: z.string().trim().max(80).default(""), ...Group,
      page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }), query);
    parse(Range, q);
    const { views, loaded } = await this.ts.compute(q.from, q.to);
    const needle = q.q.toLowerCase();
    const hit = views.filter((v) => inGroup(v.employee, q) && v.days.some((d) => d.status !== "not_employed")
      && (!needle || v.employee.code.toLowerCase().includes(needle) || v.employee.name.toLowerCase().includes(needle)))
      .map((v) => ({ employee: { id: v.employee.id, code: v.employee.code, name: v.employee.name, department: v.employee.department }, days: plannedDays(v, loaded) }));
    const cover = new Map<string, { date: string; shifts: Record<string, number>; off: number; leave: number; none: number }>();
    for (const { days } of hit) for (const d of days) {
      const c = cover.get(d.date) ?? { date: d.date, shifts: {}, off: 0, leave: 0, none: 0 };
      cover.set(d.date, c);
      if (!d.employed) continue;
      if (d.leave) c.leave++;
      else if (d.off || d.holiday) c.off++;
      else if (d.shiftIds.length) for (const s of d.shiftIds) c.shifts[s] = (c.shifts[s] ?? 0) + 1;
      else c.none++;
    }
    return { from: q.from, to: q.to, total: hit.length, page: q.page, pageSize: q.pageSize, coverage: [...cover.values()], employees: hit.slice((q.page - 1) * q.pageSize, q.page * q.pageSize) };
  }

  /** Save many cells at once: a shift, a day off, or back to the usual plan. All are saved, or none. */
  @Put() @Needs("attendance.plan")
  async save(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const { changes } = parse(z.object({ changes: z.array(z.discriminatedUnion("plan", [
      z.object({ employeeId: z.uuid(), day: Day, plan: z.literal("shift"), shiftId: z.uuid() }),
      z.object({ employeeId: z.uuid(), day: Day, plan: z.enum(["off", "usual"]) }),
    ])).min(1).max(5000) }), body);
    if (new Set(changes.map((c) => `${c.employeeId}|${c.day}`)).size !== changes.length) throw new AppError("validation_failed", 400, [{ field: "changes", problem: "repeated_day" }]);
    const ids = [...new Set(changes.map((c) => c.employeeId))], shifts = [...new Set(changes.flatMap((c) => (c.plan === "shift" ? [c.shiftId] : [])))];
    await this.tx(async (c) => {
      const known = (await c.query(`SELECT (SELECT count(*)::int FROM employee WHERE tenant_id = $1 AND id = ANY($2)) e, (SELECT count(*)::int FROM shift WHERE tenant_id = $1 AND active AND id = ANY($3)) s`, [DEFAULT_TENANT_ID, ids, shifts])).rows[0];
      if (known.e !== ids.length || known.s !== shifts.length) throw new AppError("not_found", 404);
      await this.ts.assertAllOpen(c, changes);
      const usual = changes.filter((x) => x.plan === "usual"), set = changes.filter((x) => x.plan !== "usual");
      await c.query("DELETE FROM roster_day r USING unnest($1::uuid[], $2::date[]) t(e, d) WHERE r.employee_id = t.e AND r.day = t.d", [usual.map((x) => x.employeeId), usual.map((x) => x.day)]);
      await c.query(
        `INSERT INTO roster_day (employee_id, day, shift_id, created_by) SELECT e, d, s, $4 FROM unnest($1::uuid[], $2::date[], $3::uuid[]) t(e, d, s)
         ON CONFLICT (employee_id, day) DO UPDATE SET shift_id = EXCLUDED.shift_id, created_by = EXCLUDED.created_by, updated_at = now()`,
        [set.map((x) => x.employeeId), set.map((x) => x.day), set.map((x) => (x.plan === "shift" ? x.shiftId : null)), me.id]);
      const at = changes.map((x) => x.day).sort();
      await auditSql(c, "roster.changed", me, null, { days: changes.length, people: ids.length, from: at[0]!, to: at.at(-1)! });
    });
    return { saved: changes.length };
  }

  /** Repeat the planned days of a stretch from `target` on. Days that already have a plan, and locked days, stay as they are. */
  @Post("copy") @Needs("attendance.plan") @HttpCode(200)
  async copy(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ from: Day, to: Day, target: Day, ...Group }), body);
    parse(Range, b);
    if (b.target <= b.to) throw new AppError("validation_failed", 400, [{ field: "target", problem: "overlaps" }]);
    const shift = Math.round((Date.parse(b.target) - Date.parse(b.from)) / 86_400_000);
    return this.tx(async (c) => {
      const people = (await loadEmployees(c, addDays(b.from, shift), addDays(b.to, shift))).filter((e) => inGroup(e, b));
      const r = await c.query(
        `INSERT INTO roster_day (employee_id, day, shift_id, created_by)
         SELECT r.employee_id, r.day + $4::int, r.shift_id, $5 FROM roster_day r JOIN employee e ON e.id = r.employee_id LEFT JOIN shift s ON s.id = r.shift_id
          WHERE r.employee_id = ANY($1) AND r.day BETWEEN $2 AND $3 AND (r.shift_id IS NULL OR s.active)
            AND (e.joined_on IS NULL OR e.joined_on <= r.day + $4::int) AND (e.left_on IS NULL OR e.left_on >= r.day + $4::int)
            AND NOT EXISTS (SELECT 1 FROM period_lock l WHERE r.day + $4::int BETWEEN l.from_day AND l.to_day
                  AND (l.pay_group_id = coalesce(e.pay_group_id, (SELECT id FROM pay_group WHERE tenant_id = e.tenant_id AND is_default))
                       OR EXISTS (SELECT 1 FROM period_lock_employee x WHERE x.lock_id = l.id AND x.employee_id = e.id)))
         ON CONFLICT (employee_id, day) DO NOTHING`, [people.map((e) => e.id), b.from, b.to, shift, me.id]);
      if (r.rowCount) await auditSql(c, "roster.changed", me, null, { days: r.rowCount, copiedFrom: b.from, from: b.target });
      return { copied: r.rowCount ?? 0 };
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
}

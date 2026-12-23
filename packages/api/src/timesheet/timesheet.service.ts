import { Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import {
  DEFAULT_TENANT_ID, RANGE_PRESETS, addDays, calculate, isDay, periodFor, presetRange, resolveRules, type DayRange,
  type DayResult, type EmployeeInput, type EmployeeResult, type PayGroupRow, type PunchIn, type WeekResult,
} from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError } from "../errors";
import { auditSql } from "../audit.service";
import type { SessionUser } from "../auth/session";
import { loadInputs, loadSettings, type EmployeeRow, type Loaded } from "./load";

type Db = Pool | PoolClient;

export interface DayView extends DayResult { locked: boolean }
export interface EmployeeView { employee: EmployeeRow; days: DayView[]; weeks: WeekResult[] }

export interface PayGroup extends PayGroupRow { id: string; name: string; isDefault: boolean }

/** Fields an adjustment carries. Changing any of them after a lock makes an adjustment line. */
const ADJUST_FIELDS = ["dayValue", "leaveValue", "payableMinutes", "otMinutes", "otApprovedMinutes", "lateMinutes", "earlyMinutes", "workedMinutes", "breakMinutes"] as const;

interface LockRow { id: string; payGroupId: string; from: string; to: string; lockedAt: string; overrideReason: string | null }
/** What a lock saves per employee: the input without raw punches (they are re-read), and HR's punch corrections. */
interface SavedInput { input: Omit<EmployeeInput, "punches">; added: PunchIn[]; ignored: string[] }

export const RangeChoice = z.object({ preset: z.enum(RANGE_PRESETS), from: z.string().optional(), to: z.string().optional() });

@Injectable()
export class TimesheetService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** The days behind a date choice; null means everything. */
  async chosenRange(r: z.infer<typeof RangeChoice>): Promise<DayRange | null> {
    const today = new Date().toLocaleDateString("sv-SE");                                // the PC's own date
    if (r.preset === "pay_period") {
      const groups = await this.payGroups();
      return periodFor(groups.find((g) => g.isDefault) ?? groups[0]!, today);
    }
    if (r.preset !== "custom") return presetRange(r.preset, today);
    if (!isDay(r.from) || !isDay(r.to) || r.from > r.to) throw new AppError("validation_failed", 400, [{ field: "range", problem: "invalid_range" }]);
    return { from: r.from, to: r.to };
  }

  async payGroups(db: Db = this.pool): Promise<PayGroup[]> {
    const r = await db.query(`SELECT id, name, frequency, week_start "weekStart", month_start "monthStart", is_default "isDefault",
                                     to_char(anchor, 'YYYY-MM-DD') anchor, pay_day_offset "payDayOffset",
                                     (SELECT coalesce(json_agg(json_build_object('from', to_char(p.from_day, 'YYYY-MM-DD'), 'to', to_char(p.to_day, 'YYYY-MM-DD')) ORDER BY p.from_day), '[]')
                                        FROM pay_period_custom p WHERE p.pay_group_id = pay_group.id) "customPeriods"
                                FROM pay_group WHERE tenant_id = $1 ORDER BY is_default DESC, lower(name)`, [DEFAULT_TENANT_ID]);
    return r.rows;
  }

  async locks(db: Db, from: string, to: string): Promise<LockRow[]> {
    const r = await db.query(
      `SELECT l.id, l.pay_group_id "payGroupId", to_char(l.from_day, 'YYYY-MM-DD') "from", to_char(l.to_day, 'YYYY-MM-DD') "to",
              l.locked_at "lockedAt", l.override_reason "overrideReason"
         FROM period_lock l JOIN pay_group g ON g.id = l.pay_group_id
        WHERE g.tenant_id = $1 AND l.from_day <= $3 AND l.to_day >= $2`, [DEFAULT_TENANT_ID, from, to]);
    return r.rows;
  }

  /** Timesheets for the range. Days inside a locked period show what was locked (plus adjustments, listed separately). */
  async compute(from: string, to: string, ids?: string[], db: Db = this.pool): Promise<{ views: EmployeeView[]; loaded: Loaded }> {
    const loaded = await loadInputs(db, from, to, ids);
    const locks = await this.locks(db, from, to);
    const anyLock = await db.query(
      `SELECT x.lock_id, x.employee_id, x.result FROM period_lock_employee x JOIN period_lock l ON l.id = x.lock_id WHERE x.lock_id = ANY($1) AND x.employee_id = ANY($2) ORDER BY l.locked_at DESC`,
      [locks.map((l) => l.id), loaded.employees.map((e) => e.id)]);
    const lockedDays = new Map<string, Map<string, DayResult>>(); // employee -> date -> locked day
    {
      for (const row of anyLock.rows) {                                     // the earliest lock is applied last and wins
        const m = lockedDays.get(row.employee_id) ?? new Map<string, DayResult>();
        for (const d of (row.result as EmployeeResult).days) m.set(d.date, d);
        lockedDays.set(row.employee_id, m);
      }
    }
    const views = loaded.employees.map((e) => {
      const res = calculate(loaded.inputs.get(e.id)!);
      const groupLocks = locks.filter((l) => l.payGroupId === e.payGroupId);
      const mine = lockedDays.get(e.id);
      const days: DayView[] = res.days.map((d) => {
        const inLock = groupLocks.some((l) => d.date >= l.from && d.date <= l.to);
        const saved = mine?.get(d.date);
        return saved ? { ...saved, locked: true } : { ...d, locked: inLock };
      });
      return { employee: e, days, weeks: res.weeks };
    });
    return { views, loaded };
  }

  /** Is the period ready to approve? Exceptions block; machines waiting for data block unless the Admin overrides. */
  async check(db: Db, group: PayGroup, from: string) {
    const p = periodFor(group, from);
    if (p.from !== from) throw new AppError("not_a_period_start", 400);
    const { views, loaded } = await this.compute(p.from, p.to, await this.groupEmployeeIds(db, group, p.from, p.to), db);
    let exceptions = 0, waitingDays = 0, otToApprove = 0;
    for (const v of views) for (const d of v.days) {
      if (d.status === "exception") exceptions++;
      if (d.status === "waiting") waitingDays++;
      if (d.otMinutes > 0 && d.otApprovedMinutes === null) otToApprove++;
    }
    // overtime over the weekly limit: shown before approval, never cut
    const overWeekly: { code: string; name: string; from: string; otMinutes: number; limit: number }[] = [];
    for (const v of views) {
      const rulesOn = new Map(loaded.inputs.get(v.employee.id)?.days.map((d) => [d.date, d.rules]) ?? []);
      for (const w of v.weeks) {
        const days = v.days.filter((d) => d.date >= w.from && d.date <= w.to), limit = days.length ? rulesOn.get(days[0]!.date)?.overtime.maxWeeklyMinutes : null;
        const otMinutes = w.otMinutes + days.reduce((a, d) => a + d.otMinutes, 0);
        if (limit && otMinutes > limit) overWeekly.push({ code: v.employee.code, name: v.employee.name, from: w.from, otMinutes, limit });
      }
    }
    const machines = await db.query(
      `SELECT id, name, to_char(complete_until, 'YYYY-MM-DD HH24:MI:SS') "completeUntil" FROM machine
        WHERE tenant_id = $1 AND status = 'included' AND (complete_until IS NULL OR complete_until < $2::date + time '23:59:59') ORDER BY name`,
      [DEFAULT_TENANT_ID, p.to]);
    const lock = (await db.query(`SELECT id FROM period_lock WHERE pay_group_id = $1 AND from_day = $2`, [group.id, p.from])).rows[0];
    return { ...p, employees: views.length, exceptions, waitingDays, otToApprove, overWeekly, waitingMachines: machines.rows, locked: !!lock, lockId: lock?.id ?? null, views };
  }

  async groupEmployeeIds(db: Db, group: PayGroup, from: string, to: string): Promise<string[]> {
    const r = await db.query(
      `SELECT e.id FROM employee e WHERE e.tenant_id = $1 AND coalesce(e.pay_group_id, (SELECT id FROM pay_group WHERE tenant_id = $1 AND is_default)) = $2
          AND (e.joined_on IS NULL OR e.joined_on <= $4) AND (e.left_on IS NULL OR e.left_on >= $3)`, [DEFAULT_TENANT_ID, group.id, from, to]);
    return r.rows.map((x) => x.id);
  }

  /** Approve and lock. Saves every input the engine used, so the period always recalculates by its own rules. */
  async lock(me: SessionUser, groupId: string, from: string, overrideReason: string | null) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('tims.period_lock'))");
      const group = (await this.payGroups(client)).find((g) => g.id === groupId);
      if (!group) throw new AppError("not_found", 404);
      const c = await this.check(client, group, from);
      if (c.locked) throw new AppError("period_locked", 409);
      if (c.exceptions) throw new AppError("period_has_exceptions", 409, [{ field: "exceptions", problem: String(c.exceptions) }]);
      const waiting = c.waitingMachines.length > 0 || c.waitingDays > 0;
      if (waiting && !overrideReason) throw new AppError("period_waiting_for_data", 409, [{ field: "machines", problem: String(c.waitingMachines.length) }]);
      if (waiting && me.role !== "admin") throw new AppError("admin_override_needed", 403);
      const lockId = (await client.query(
        `INSERT INTO period_lock (pay_group_id, from_day, to_day, locked_by, override_reason) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [group.id, c.from, c.to, me.id, waiting ? overrideReason : null])).rows[0].id;
      const loaded = await loadInputs(client, c.from, c.to, c.views.map((v) => v.employee.id));
      const pending = await client.query(
        `UPDATE timesheet_adjustment a SET carried_by = $1
          WHERE a.carried_by IS NULL AND a.original_day < $2 AND a.employee_id = ANY($3)
          RETURNING a.employee_id, a.id, to_char(a.original_day, 'YYYY-MM-DD') "originalDay", a.delta`, [lockId, c.from, c.views.map((v) => v.employee.id)]);
      for (const v of c.views) {
        const input = loaded.inputs.get(v.employee.id)!;
        const { punches, ...rest } = input;
        const saved: SavedInput = { input: rest, added: punches.filter((p) => p.added), ignored: ignoredIds(loaded, v.employee.id) };
        const result = { ...calculate(input), adjustments: pending.rows.filter((a) => a.employee_id === v.employee.id).map(({ employee_id, ...a }) => a) };
        await client.query(`INSERT INTO period_lock_employee (lock_id, employee_id, input, result) VALUES ($1, $2, $3, $4)`,
          [lockId, v.employee.id, JSON.stringify(saved), JSON.stringify(result)]);
      }
      await auditSql(client, "period.locked", me, { type: "period", id: lockId }, {
        payGroup: group.name, from: c.from, to: c.to, employees: c.views.length, adjustmentsCarried: pending.rowCount,
        ...(waiting ? { override: true, waitingMachines: c.waitingMachines.length, waitingDays: c.waitingDays } : {}),
      });
      await client.query("COMMIT");
      return { lockId, from: c.from, to: c.to, employees: c.views.length, adjustmentsCarried: pending.rowCount ?? 0 };
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }

  /** Admin only, with a reason. Adjustments it carried go back to waiting for the next lock. */
  async reopen(me: SessionUser, lockId: string, reason: string) {
    if (me.role !== "admin") throw new AppError("not_allowed", 403);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const l = (await client.query(`SELECT id, to_char(from_day, 'YYYY-MM-DD') "from", to_char(to_day, 'YYYY-MM-DD') "to" FROM period_lock WHERE id = $1 FOR UPDATE`, [lockId])).rows[0];
      if (!l) throw new AppError("not_found", 404);
      if ((await client.query("SELECT 1 FROM salary_run WHERE lock_id = $1", [lockId])).rowCount) throw new AppError("period_has_salary", 409);
      const own = await client.query(`SELECT count(*)::int n FROM timesheet_adjustment WHERE lock_id = $1`, [lockId]);
      if (own.rows[0].n) throw new AppError("period_has_adjustments", 409); // later punches already adjusted against it
      await client.query(`UPDATE timesheet_adjustment SET carried_by = NULL WHERE carried_by = $1`, [lockId]);
      await client.query(`DELETE FROM period_lock_employee WHERE lock_id = $1`, [lockId]);
      await client.query(`DELETE FROM period_lock WHERE id = $1`, [lockId]);
      await auditSql(client, "period.reopened", me, { type: "period", id: lockId }, { from: l.from, to: l.to, reason });
      await client.query("COMMIT");
      return { ok: true };
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }

  /** Refuse a change to a locked day. */
  async assertOpen(db: Db, employeeId: string, day: string) {
    const r = await db.query(
      `SELECT 1 FROM period_lock l JOIN employee e ON e.id = $1
        WHERE l.pay_group_id = coalesce(e.pay_group_id, (SELECT id FROM pay_group WHERE tenant_id = e.tenant_id AND is_default))
          AND $2::date BETWEEN l.from_day AND l.to_day
       UNION ALL
       SELECT 1 FROM period_lock_employee x JOIN period_lock l ON l.id = x.lock_id WHERE x.employee_id = $1 AND $2::date BETWEEN l.from_day AND l.to_day`, [employeeId, day]);
    if (r.rowCount) throw new AppError("period_locked", 409);
  }

  /** The same for many days at once: one locked day refuses them all. */
  async assertAllOpen(db: Db, items: { employeeId: string; day: string }[]) {
    const r = await db.query(
      `SELECT count(*)::int n FROM unnest($1::uuid[], $2::date[]) t(id, d) JOIN employee e ON e.id = t.id
        WHERE EXISTS (SELECT 1 FROM period_lock l WHERE t.d BETWEEN l.from_day AND l.to_day
                AND (l.pay_group_id = coalesce(e.pay_group_id, (SELECT id FROM pay_group WHERE tenant_id = e.tenant_id AND is_default))
                     OR EXISTS (SELECT 1 FROM period_lock_employee x WHERE x.lock_id = l.id AND x.employee_id = e.id)))`, [items.map((i) => i.employeeId), items.map((i) => i.day)]);
    if (r.rows[0].n) throw new AppError("period_locked", 409, [{ field: "items", problem: String(r.rows[0].n) }]);
  }

  /**
   * Punches that arrived for a locked period: recalculate each such period by its own saved inputs with the punches
   * now stored, and record only the difference, showing the original date. Runs inside the import's transaction.
   */
  async adjustLocked(client: PoolClient, first: string, last: string): Promise<number> {
    const locks = await this.locks(client, addDays(first.slice(0, 10), -1), addDays(last.slice(0, 10), 1));
    let lines = 0;
    for (const l of locks) {
      const saved = await client.query(`SELECT employee_id, input, result FROM period_lock_employee WHERE lock_id = $1`, [l.id]);
      if (!saved.rowCount) continue;
      const fresh = await loadInputs(client, l.from, l.to, saved.rows.map((r) => r.employee_id));
      const prior = await client.query(
        `SELECT DISTINCT ON (employee_id, original_day, (delta->>'scope')) employee_id, to_char(original_day, 'YYYY-MM-DD') d, delta->>'scope' scope, after
           FROM timesheet_adjustment WHERE lock_id = $1 ORDER BY employee_id, original_day, (delta->>'scope'), created_at DESC`, [l.id]);
      const prev = new Map(prior.rows.map((r) => [`${r.employee_id}|${r.scope}|${r.d}`, r.after]));
      for (const row of saved.rows) {
        const s = row.input as SavedInput;
        const now = fresh.inputs.get(row.employee_id);
        const ignored = new Set(s.ignored);
        const punches = [...(now?.punches.filter((p) => !p.added && !ignored.has(p.id)) ?? []), ...s.added];
        const completeUntil = now?.days[0]?.completeUntil ?? null;
        const res = calculate({ ...s.input, days: s.input.days.map((d) => ({ ...d, completeUntil })), punches });
        const locked = row.result as EmployeeResult;
        for (const d of res.days) {
          const before = prev.get(`${row.employee_id}|day|${d.date}`) ?? locked.days.find((x) => x.date === d.date);
          if (!before) continue;
          const delta = diff(before, d);
          if (!delta) continue;
          await client.query(
            `INSERT INTO timesheet_adjustment (employee_id, lock_id, original_day, delta, before, after) VALUES ($1, $2, $3, $4, $5, $6)`,
            [row.employee_id, l.id, d.date, JSON.stringify({ scope: "day", ...delta }), JSON.stringify(before), JSON.stringify(d)]);
          lines++;
        }
        for (const w of res.weeks) {
          const before = prev.get(`${row.employee_id}|week|${w.from}`) ?? locked.weeks.find((x) => x.from === w.from);
          if (!before || before.otMinutes === w.otMinutes) continue;
          await client.query(
            `INSERT INTO timesheet_adjustment (employee_id, lock_id, original_day, delta, before, after) VALUES ($1, $2, $3, $4, $5, $6)`,
            [row.employee_id, l.id, w.from, JSON.stringify({ scope: "week", weeklyOtMinutes: w.otMinutes - before.otMinutes }), JSON.stringify(before), JSON.stringify(w)]);
          lines++;
        }
      }
    }
    return lines;
  }

  /** "Far fewer punches than usual": a machine-day under a quarter of that machine's usual day (median of the 28 days before). */
  async lowPunchWarnings(db: Db, from: string, to: string) {
    const r = await db.query(
      `SELECT m.id, m.name, to_char(m.complete_until, 'YYYY-MM-DD HH24:MI:SS') cu, to_char(p.punch_at::date, 'YYYY-MM-DD') d, count(*)::int n
         FROM machine m JOIN raw_punch p ON p.machine_id = m.id
        WHERE m.tenant_id = $1 AND m.status = 'included' AND p.punch_at >= $2::date - 28 AND p.punch_at < $3::date + 1
        GROUP BY m.id, m.name, m.complete_until, p.punch_at::date`, [DEFAULT_TENANT_ID, from, to]);
    // On a weekly off or holiday for the whole company a quiet machine is expected. A site or department that works that day keeps the warning.
    const s = await loadSettings(db), nobody = { id: "", site: null, department: null };
    const off = (d: string) => {
      const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
      return s.holidays.some((h) => h.day === d && !h.site)
        || (resolveRules(s.rules.filter((x) => x.scope === "company"), nobody, d).weeklyOffDays.includes(dow)
          && !s.rules.some((x) => x.scope !== "company" && x.effectiveFrom <= d && x.rules.weeklyOffDays && !x.rules.weeklyOffDays.includes(dow)));
    };
    const byMachine = new Map<string, { name: string; cu: string | null; days: Map<string, number> }>();
    for (const x of r.rows) {
      const m = byMachine.get(x.id) ?? { name: x.name, cu: x.cu, days: new Map() };
      m.days.set(x.d, x.n); byMachine.set(x.id, m);
    }
    const out: { machineId: string; machine: string; day: string; punches: number; usual: number }[] = [];
    for (const [id, m] of byMachine) {
      for (let d = from; d <= to; d = addDays(d, 1)) {
        if (!m.cu || `${d} 23:59:59` > m.cu) continue;                       // not read yet: that is "waiting", not "low"
        if (off(d)) continue;
        const before: number[] = [];
        for (let k = 1; k <= 28; k++) { const n = m.days.get(addDays(d, -k)); if (n) before.push(n); }
        if (before.length < 5) continue;
        const usual = median(before);
        const n = m.days.get(d) ?? 0;
        if (usual >= 10 && n < usual / 4) out.push({ machineId: id, machine: m.name, day: d, punches: n, usual: Math.round(usual) });
      }
    }
    return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.machine.localeCompare(b.machine)));
  }

  /** Each machine's complete-until moves forward with the punches an import brought (never back). */
  async advanceComplete(client: PoolClient, importId: string) {
    await client.query(
      `UPDATE machine m SET complete_until = greatest(m.complete_until, x.last)
         FROM (SELECT machine_id, max(punch_at) last FROM raw_punch WHERE import_id = $1 GROUP BY machine_id) x
        WHERE x.machine_id = m.id`, [importId]);
  }
}

function ignoredIds(l: Loaded, employeeId: string): string[] {
  return (l.corrections.get(employeeId) ?? []).filter((c) => c.kind === "ignore_punch" && c.rawPunchId).map((c) => c.rawPunchId!);
}

function diff(before: Partial<DayResult>, after: DayResult): Record<string, number | string> | null {
  const out: Record<string, number | string> = {};
  for (const k of ADJUST_FIELDS) {
    const a = (after[k] ?? 0) as number, b = (before[k] ?? 0) as number;
    if (a !== b) out[k] = a - b;
  }
  // only a change in the figures is carried; a status that changes alone (waiting to absent) pays nothing different
  if (!Object.keys(out).length) return null;
  if (before.status !== after.status) { out.statusBefore = String(before.status); out.statusAfter = after.status; }
  return out;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}


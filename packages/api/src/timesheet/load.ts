// Stored settings, corrections and punches into the engine's input. Read-only.
import type { Pool, PoolClient } from "pg";
import {
  DEFAULT_TENANT_ID, addDays, assignmentFor, directionOf, planFor, resolveRules,
  type AssignmentRow, type BreakRule, type DayInput, type DayOverride, type EmployeeInput, type LeaveDay, type Pairing,
  type PunchIn, type RuleRow, type Rules, type Shift,
} from "@tims/domain";

type Db = Pool | PoolClient;

export interface EmployeeRow {
  id: string; code: string; name: string; status: string; department: string | null; site: string | null;
  joinedOn: string | null; leftOn: string | null; payGroupId: string;
}

export interface Settings {
  shifts: Map<string, Shift>;
  assignments: AssignmentRow[];
  rules: RuleRow[];
  holidays: { day: string; name: string; site: string | null }[];
}

const T = "to_char($COL, 'YYYY-MM-DD')";
const day = (col: string) => T.replace("$COL", col);
const hm = (col: string) => `to_char(${col}, 'HH24:MI')`;

export async function loadSettings(db: Db): Promise<Settings> {
  const [sh, br, as, ru, ho] = await Promise.all([
    db.query(`SELECT id, name, ${hm("start_time")} start, ${hm("end_time")} "end", crosses_midnight, grace_late_min, grace_early_min,
                     full_day_min, half_day_min, early_window_min, late_window_min FROM shift WHERE tenant_id = $1`, [DEFAULT_TENANT_ID]),
    db.query(`SELECT b.id, b.shift_id, b.name, b.kind, ${hm("b.start_time")} start, ${hm("b.end_time")} "end", b.minutes, b.paid, b.mode,
                     b.after_min, b.grace_min, b.extra FROM shift_break b JOIN shift s ON s.id = b.shift_id WHERE s.tenant_id = $1 ORDER BY b.sort, b.name`, [DEFAULT_TENANT_ID]),
    db.query(`SELECT id, scope, scope_value, kind, shift_ids, ${day("rotation_start")} rs, ${day("effective_from")} ef, ${day("effective_to")} et
                FROM shift_assignment WHERE tenant_id = $1`, [DEFAULT_TENANT_ID]),
    db.query(`SELECT scope, scope_value, ${day("effective_from")} ef, rules FROM rule_setting WHERE tenant_id = $1`, [DEFAULT_TENANT_ID]),
    db.query(`SELECT ${day("day")} d, name, site FROM holiday WHERE tenant_id = $1`, [DEFAULT_TENANT_ID]),
  ]);
  const breaks = new Map<string, BreakRule[]>();
  for (const b of br.rows) {
    const rule: BreakRule = b.kind === "fixed"
      ? { id: b.id, name: b.name, kind: "fixed", start: b.start, end: b.end, paid: b.paid, mode: b.mode, graceMinutes: b.grace_min, extra: b.extra, ...(b.mode === "auto" ? { afterMinutes: b.after_min ?? 0 } : {}) }
      : { id: b.id, name: b.name, kind: "allowance", minutes: b.minutes, paid: b.paid, mode: b.mode, graceMinutes: b.grace_min, extra: b.extra, ...(b.mode === "auto" ? { afterMinutes: b.after_min ?? 0 } : {}) };
    breaks.set(b.shift_id, [...(breaks.get(b.shift_id) ?? []), rule]);
  }
  const shifts = new Map<string, Shift>(sh.rows.map((s) => [s.id, {
    id: s.id, name: s.name, start: s.start, end: s.end, crossesMidnight: s.crosses_midnight, graceLateMinutes: s.grace_late_min,
    graceEarlyMinutes: s.grace_early_min, fullDayMinutes: s.full_day_min, halfDayMinutes: s.half_day_min,
    earlyWindowMinutes: s.early_window_min, lateWindowMinutes: s.late_window_min, breaks: breaks.get(s.id) ?? [],
  }]));
  return {
    shifts,
    assignments: as.rows.map((a) => ({ id: a.id, scope: a.scope, scopeValue: a.scope_value, kind: a.kind, shiftIds: a.shift_ids,
      rotationStart: a.rs, effectiveFrom: a.ef, effectiveTo: a.et })),
    rules: ru.rows.map((r) => ({ scope: r.scope, scopeValue: r.scope_value, effectiveFrom: r.ef, rules: r.rules })),
    holidays: ho.rows.map((h) => ({ day: h.d, name: h.name, site: h.site })),
  };
}

/** Employees with any day in [from, to]: not joined after `to`, not left before `from`. */
export async function loadEmployees(db: Db, from: string, to: string, ids?: string[]): Promise<EmployeeRow[]> {
  const r = await db.query(
    `SELECT e.id, e.code, e.name, e.status, e.department, e.site, ${day("e.joined_on")} "joinedOn", ${day("e.left_on")} "leftOn",
            coalesce(e.pay_group_id, (SELECT id FROM pay_group WHERE tenant_id = e.tenant_id AND is_default)) "payGroupId"
       FROM employee e
      WHERE e.tenant_id = $1 AND ($4::uuid[] IS NULL OR e.id = ANY($4))
        AND (e.joined_on IS NULL OR e.joined_on <= $3::date)
        AND (e.left_on IS NULL OR e.left_on >= $2::date)
        -- "left" without a leaving date: only while they still have punches in the range
        AND (e.status = 'active' OR e.left_on IS NOT NULL OR EXISTS (
              SELECT 1 FROM enrolment x JOIN machine m ON m.source_id = x.source_id AND m.status = 'included'
                JOIN raw_punch p ON p.machine_id = m.id AND p.enrolled = x.enrolled
               WHERE x.employee_id = e.id AND p.punch_at >= $2::date AND p.punch_at < $3::date + 1))
      ORDER BY lower(e.code)`, [DEFAULT_TENANT_ID, from, to, ids ?? null]);
  return r.rows;
}

interface RawPunch { employeeId: string; id: string; at: string; machineId: string; direction: string | null; pairing: Pairing }
interface Correction { id: string; employeeId: string; day: string; kind: string; punchAt: string | null; direction: "in" | "out" | null;
  rawPunchId: string | null; status: DayOverride["status"] | null; shiftId: string | null; otMinutes: number | null }

export interface Loaded {
  employees: EmployeeRow[];
  inputs: Map<string, EmployeeInput>;
  /** HR's live corrections per employee and day, for the detail view */
  corrections: Map<string, Correction[]>;
  /** days planned on the roster, by "employee|day": the shift, or null for a day off */
  roster: Map<string, string | null>;
  /** for those days, what they would be without the plan */
  usual: Map<string, { off: boolean; shiftIds: string[] }>;
}

/** Everything the engine needs for these employees and days. Punches run one day either side of the range. */
export async function loadInputs(db: Db, from: string, to: string, ids?: string[], settings?: Settings): Promise<Loaded> {
  const s = settings ?? await loadSettings(db);
  const employees = await loadEmployees(db, from, to, ids);
  const empIds = employees.map((e) => e.id);
  const pFrom = `${addDays(from, -1)} 00:00:00`, pTo = `${addDays(to, 2)} 00:00:00`;

  const [punchRows, corrRows, leaveRows, complete, rosterRows] = await Promise.all([
    db.query(`SELECT x.employee_id "employeeId", p.id::text id, to_char(p.punch_at, 'YYYY-MM-DD HH24:MI:SS') "at", p.machine_id "machineId",
                     p.direction, m.pairing
                FROM enrolment x JOIN machine m ON m.source_id = x.source_id AND m.status = 'included'
                JOIN raw_punch p ON p.machine_id = m.id AND p.enrolled = x.enrolled
               WHERE x.employee_id = ANY($1) AND p.punch_at >= $2 AND p.punch_at < $3`, [empIds, pFrom, pTo]),
    db.query(`SELECT id, employee_id "employeeId", ${day("day")} "day", kind, to_char(punch_at, 'YYYY-MM-DD HH24:MI:SS') "punchAt", direction,
                     raw_punch_id::text "rawPunchId", status, shift_id "shiftId", ot_minutes "otMinutes"
                FROM correction WHERE employee_id = ANY($1) AND revoked_at IS NULL AND day BETWEEN $2::date - 1 AND $3::date + 1
               ORDER BY created_at`, [empIds, from, to]),
    db.query(`SELECT l.employee_id "employeeId", ${day("l.day")} "day", l.type_id "typeId", t.name, t.paid, l.half
                FROM leave_entry l JOIN leave_type t ON t.id = l.type_id WHERE l.employee_id = ANY($1) AND l.day BETWEEN $2 AND $3`, [empIds, from, to]),
    completeUntilFor(db, empIds, to),
    loadRoster(db, empIds, addDays(from, -1), addDays(to, 1)),
  ]);

  const punches = new Map<string, RawPunch[]>();
  for (const p of punchRows.rows as RawPunch[]) { const l = punches.get(p.employeeId); if (l) l.push(p); else punches.set(p.employeeId, [p]); }
  const corrections = new Map<string, Correction[]>();
  for (const c of corrRows.rows as Correction[]) corrections.set(c.employeeId, [...(corrections.get(c.employeeId) ?? []), c]);
  const leave = new Map<string, LeaveDay>();
  for (const l of leaveRows.rows) leave.set(`${l.employeeId}|${l.day}`, { typeId: l.typeId, name: l.name, paid: l.paid, half: l.half });

  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);

  const inputs = new Map<string, EmployeeInput>(), usual: Loaded["usual"] = new Map();
  for (const e of employees) {
    const who = { id: e.id, site: e.site, department: e.department };
    const mine = corrections.get(e.id) ?? [];
    const latest = (d: string, kind: string) => mine.filter((c) => c.day === d && c.kind === kind).at(-1);
    const ignored = new Set(mine.filter((c) => c.kind === "ignore_punch").map((c) => c.rawPunchId));
    const raw = (punches.get(e.id) ?? []).filter((p) => !ignored.has(p.id));
    const pIn: PunchIn[] = raw.map((p) => ({ id: p.id, at: p.at, machineId: p.machineId, direction: directionOf(p.direction), pairing: p.pairing }));
    // a punch HR adds takes the pairing of the nearest real punch, so the day is not "mixed"
    const usualPairing = mostCommon(raw.map((p) => p.pairing)) ?? "first_last";
    for (const c of mine.filter((x) => x.kind === "add_punch")) {
      const near = nearest(raw, c.punchAt!);
      pIn.push({ id: `c:${c.id}`, at: c.punchAt!, machineId: null, direction: c.direction, pairing: near?.pairing ?? usualPairing, added: true });
    }
    const dayOf = (d: string): DayInput => {
      const shiftFix = latest(d, "set_shift");
      const status = latest(d, "set_status"), ot = latest(d, "approve_ot"), accept = latest(d, "accept");
      const override: DayOverride | null = status || ot || accept || shiftFix ? {
        ...(status ? { status: status.status! } : {}), ...(ot ? { otApprovedMinutes: ot.otMinutes! } : {}),
        ...(accept ? { acceptExceptions: true } : {}), ...(shiftFix ? { shiftId: shiftFix.shiftId! } : {}),
      } : null;
      const hol = s.holidays.find((h) => h.day === d && (!h.site || (e.site && h.site.toLowerCase() === e.site.toLowerCase())));
      if (rosterRows.has(`${e.id}|${d}`)) {
        const plan = planFor(assignmentFor(s.assignments, who, d), s.shifts, d);
        usual.set(`${e.id}|${d}`, { off: resolveRules(s.rules, who, d).weeklyOffDays.includes(new Date(`${d}T00:00:00Z`).getUTCDay()), shiftIds: plan.kind === "fixed" ? plan.shifts.map((x) => x.id) : [] });
      }
      return {
        date: d,
        rules: rosterRules(resolveRules(s.rules, who, d), d, rosterRows.get(`${e.id}|${d}`)),
        plan: planFor(assignmentFor(s.assignments, who, d), s.shifts, d, shiftFix?.shiftId ?? rosterRows.get(`${e.id}|${d}`)),
        holiday: hol ? { name: hol.name } : null,
        leave: leave.get(`${e.id}|${d}`) ?? null,
        completeUntil: complete.get(e.id) ?? null,
        override,
      };
    };
    inputs.set(e.id, { employeeId: e.id, joinedOn: e.joinedOn, leftOn: e.leftOn, days: dates.map(dayOf), before: dayOf(addDays(from, -1)), after: dayOf(addDays(to, 1)), punches: pIn });
  }
  return { employees, inputs, corrections, roster: rosterRows, usual };
}

/** Planned days by "employee|day": the shift, or null for a day off. */
export async function loadRoster(db: Db, ids: string[], from: string, to: string): Promise<Map<string, string | null>> {
  const r = await db.query(`SELECT employee_id e, ${day("day")} d, shift_id s FROM roster_day WHERE employee_id = ANY($1) AND day BETWEEN $2 AND $3`, [ids, from, to]);
  return new Map(r.rows.map((x) => [`${x.e}|${x.d}`, x.s]));
}

/** The roster decides whether its day is a day off: a planned shift on a Sunday is a working day, a planned day off is a weekly off. */
export function rosterRules(rules: Rules, d: string, planned: string | null | undefined): Rules {
  if (planned === undefined) return rules;
  const dow = new Date(`${d}T00:00:00Z`).getUTCDay(), others = rules.weeklyOffDays.filter((x) => x !== dow);
  return { ...rules, weeklyOffDays: planned === null ? [...others, dow] : others };
}

/**
 * Up to when each employee's data is known complete: the least complete of their usual machines (those holding at
 * least a fifth of their punches in the 35 days before `to`). Someone with no recent punches waits for the most complete machine
 * of their sources, so a silent machine never turns its people "Absent". Someone with no machine number at all
 * (added by hand) follows the company's most complete machine.
 */
async function completeUntilFor(db: Db, empIds: string[], to: string): Promise<Map<string, string | null>> {
  const r = await db.query(
    `WITH counted AS (
       SELECT x.employee_id, m.id machine_id, m.complete_until, count(*) n
         FROM enrolment x JOIN machine m ON m.source_id = x.source_id AND m.status = 'included'
         JOIN raw_punch p ON p.machine_id = m.id AND p.enrolled = x.enrolled
        WHERE x.employee_id = ANY($1) AND p.punch_at >= $2::date - 35 AND p.punch_at < $2::date + 2
        GROUP BY x.employee_id, m.id, m.complete_until),
     -- usual machines: each carries at least a fifth of the person's recent punches (a stray canteen punch does not count)
     used AS (
       SELECT employee_id, machine_id, complete_until FROM (
         SELECT c.*, sum(n) OVER (PARTITION BY employee_id) total FROM counted c) t WHERE n * 5 >= total),
     any_machine AS (
       SELECT x.employee_id, max(m.complete_until) cu
         FROM enrolment x JOIN machine m ON m.source_id = x.source_id AND m.status = 'included'
        WHERE x.employee_id = ANY($1) GROUP BY x.employee_id)
     SELECT e.id, to_char(CASE WHEN EXISTS (SELECT 1 FROM used u WHERE u.employee_id = e.id)
                               THEN (SELECT CASE WHEN bool_or(u.complete_until IS NULL) THEN NULL ELSE min(u.complete_until) END FROM used u WHERE u.employee_id = e.id)
                               ELSE coalesce((SELECT a.cu FROM any_machine a WHERE a.employee_id = e.id),
                                             (SELECT max(m.complete_until) FROM machine m WHERE m.status = 'included' AND m.tenant_id = $3)) END,
                    'YYYY-MM-DD HH24:MI:SS') cu
       FROM unnest($1::uuid[]) e(id)`, [empIds, to, DEFAULT_TENANT_ID]);
  return new Map(r.rows.map((x) => [x.id, x.cu]));
}

function mostCommon<T>(xs: T[]): T | undefined {
  const n = new Map<T, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}
function nearest(xs: RawPunch[], at: string): RawPunch | undefined {
  const t = Date.parse(at.replace(" ", "T") + "Z");
  let best: RawPunch | undefined, d = Infinity;
  for (const x of xs) { const dx = Math.abs(Date.parse(x.at.replace(" ", "T") + "Z") - t); if (dx < d) { d = dx; best = x; } }
  return best;
}

import type { PoolClient } from "pg";
import { decideMatch, generatedCode, DEFAULT_TENANT_ID, type Candidate, type ExistingEmployee, type MatchDecision } from "@tims/domain";

type Q = Pick<PoolClient, "query">;

export interface PersonRow extends Candidate { key: string; deviceCode: string }

export interface MatchPlan {
  decisions: Map<string, MatchDecision>;
  counts: { linked: number; create: number; suggested: number; unmatched: number; ambiguous: number };
}

async function sourceNo(q: Q, sourceId: string): Promise<number> {
  const r = await q.query<{ no: number }>("SELECT no FROM source WHERE id = $1", [sourceId]);
  if (!r.rows[0]) throw new Error("source not found");
  return r.rows[0].no;
}

export async function loadPeople(q: Q, sourceId: string): Promise<PersonRow[]> {
  const r = await q.query(
    `SELECT key, code, device_code, name, status, department, to_char(joined_on,'YYYY-MM-DD') joined_on, to_char(left_on,'YYYY-MM-DD') left_on
       FROM source_person WHERE source_id = $1`, [sourceId]);
  return r.rows.map((p) => ({ key: p.key, deviceCode: p.device_code, code: p.code, name: p.name, status: p.status,
    department: p.department, joinedOn: p.joined_on, leftOn: p.left_on }));
}

async function employeesByCode(q: Q): Promise<Map<string, ExistingEmployee>> {
  const r = await q.query<{ id: string; code: string; origin_source_id: string | null }>(
    "SELECT id, lower(btrim(code)) code, origin_source_id FROM employee WHERE tenant_id = $1", [DEFAULT_TENANT_ID]);
  return new Map(r.rows.map((e) => [e.code, { id: e.id, originSourceId: e.origin_source_id }]));
}

/**
 * Decide, for each enrolled number of a source that is not yet linked, what to do. Read-only.
 * `people` is the source's person list (stored rows overlaid with the file's rows); `enrolled` the numbers to consider.
 */
export async function planMatches(q: Q, sourceId: string, people: PersonRow[], enrolled: Iterable<string>): Promise<MatchPlan> {
  const no = await sourceNo(q, sourceId);
  const byCode = await employeesByCode(q);
  const existing = await q.query<{ enrolled: string; employee_id: string | null }>(
    "SELECT enrolled, employee_id FROM enrolment WHERE source_id = $1 AND state = 'linked'", [sourceId]);
  const linked = new Set(existing.rows.map((e) => e.enrolled));
  const byDevice = new Map<string, PersonRow[]>();
  for (const p of people) { const l = byDevice.get(p.deviceCode); if (l) l.push(p); else byDevice.set(p.deviceCode, [p]); }

  const decisions = new Map<string, MatchDecision>();
  const counts = { linked: 0, create: 0, suggested: 0, unmatched: 0, ambiguous: 0 };
  const planned = new Map<string, ExistingEmployee>(); // codes this plan will create, so two numbers with one code share it
  for (const n of new Set(enrolled)) {
    if (linked.has(n)) { counts.linked++; continue; }
    const d = decideMatch(sourceId, byDevice.get(n) ?? [], (c) => byCode.get(c.trim().toLowerCase()) ?? planned.get(c.trim().toLowerCase()),
      generatedCode(no, n));
    if (d.state === "create") planned.set(d.code.toLowerCase(), { id: `planned:${d.code}`, originSourceId: sourceId });
    decisions.set(n, d);
    counts[d.state === "create" ? "create" : d.state]++;
  }
  return { decisions, counts };
}

/** Apply a plan inside the import transaction: create employees, link or flag enrolled numbers. */
export async function applyMatches(q: Q, sourceId: string, plan: MatchPlan, people: PersonRow[]): Promise<number> {
  let created = 0;
  const createdIds = new Map<string, string>();
  for (const [n, d] of plan.decisions) {
    let employeeId: string | null = null, state: string = d.state, suggested: string | null = null;
    if (d.state === "create") {
      const key = d.code.toLowerCase();
      employeeId = createdIds.get(key) ?? null;
      if (!employeeId) {
        const c = d.candidate;
        const r = await q.query<{ id: string }>(
          `INSERT INTO employee (tenant_id, code, name, status, department, joined_on, left_on, origin_source_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [DEFAULT_TENANT_ID, d.code, (c?.name ?? "").slice(0, 120), c?.status ?? "active", c?.department ?? null,
           c?.joinedOn ?? null, c?.leftOn ?? null, sourceId]);
        employeeId = r.rows[0]!.id;
        createdIds.set(key, employeeId);
        created++;
      }
      state = "linked";
    } else if (d.state === "linked") {
      // a second number with a code this same plan creates
      employeeId = d.employeeId.startsWith("planned:") ? createdIds.get(d.employeeId.slice(8).toLowerCase()) ?? null : d.employeeId;
      if (!employeeId) { state = "unmatched"; }
    }
    else if (d.state === "suggested") suggested = d.employeeId;
    await q.query(
      `INSERT INTO enrolment (source_id, enrolled, employee_id, state, suggested_employee_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (source_id, enrolled) DO UPDATE SET employee_id = EXCLUDED.employee_id, state = EXCLUDED.state,
         suggested_employee_id = EXCLUDED.suggested_employee_id
       WHERE enrolment.state <> 'linked'`,
      [sourceId, n, employeeId, state, suggested]);
  }
  // Keep employees created from this source up to date with it, unless HR has edited them.
  const single = new Map<string, PersonRow>();
  const dup = new Set<string>();
  for (const p of people) { if (single.has(p.deviceCode)) dup.add(p.deviceCode); else single.set(p.deviceCode, p); }
  const linked = await q.query<{ enrolled: string; employee_id: string }>(
    `SELECT en.enrolled, en.employee_id FROM enrolment en JOIN employee e ON e.id = en.employee_id
      WHERE en.source_id = $1 AND e.origin_source_id = $1 AND e.edited_at IS NULL`, [sourceId]);
  for (const l of linked.rows) {
    const p = single.get(l.enrolled);
    if (!p || dup.has(l.enrolled)) continue;
    await q.query(
      `UPDATE employee SET name = CASE WHEN $2::text IS NOT NULL AND $2 <> '' THEN $2 ELSE name END,
              status = COALESCE($3, status), department = COALESCE($4, department),
              joined_on = COALESCE($5::date, joined_on), left_on = COALESCE($6::date, left_on)
        WHERE id = $1 AND edited_at IS NULL`,
      [l.employee_id, p.name?.slice(0, 120) ?? null, p.status, p.department, p.joinedOn, p.leftOn]);
  }
  return created;
}

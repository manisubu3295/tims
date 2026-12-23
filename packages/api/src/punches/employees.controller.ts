import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from "@nestjs/common";
import type { Pool } from "pg";
import { z } from "zod";
import { DEFAULT_TENANT_ID, isDay } from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";

const Id = z.uuid();
const Day = z.string().refine(isDay, { message: "invalid_date" });
const Code = z.string().trim().min(1).max(40);
const Name = z.string().trim().max(120);
const Paging = { page: z.coerce.number().int().min(1).max(100_000).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) };

/** Missing name = empty, or only the code (common in eSSL files). Kept in SQL so lists can be paged on the server. */
const MISSING_NAME = "(btrim(e.name) = '' OR lower(btrim(e.name)) = lower(btrim(e.code)))";

const EmployeeFields = z.object({
  code: Code.optional(), name: Name.optional(), status: z.enum(["active", "left"]).optional(),
  department: z.string().trim().max(80).nullable().optional(), joinedOn: Day.nullable().optional(), leftOn: Day.nullable().optional(),
  site: z.string().trim().max(80).nullable().optional(), payGroupId: z.uuid().nullable().optional(),
});

function uniqueViolation(e: unknown): never {
  if ((e as { code?: string }).code === "23505") throw new AppError("employee_code_taken", 409, [{ field: "code", problem: "taken" }]);
  throw e;
}

@Controller("employees")
export class EmployeesController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** view: all | missing_names | left_punching. Paged on the server. */
  @Get() @Needs("attendance.view")
  async list(@Query() query: unknown) {
    const q = parse(z.object({ view: z.enum(["all", "missing_names", "left_punching"]).default("all"), q: z.string().trim().max(80).default(""),
      department: z.string().trim().max(80).optional(), site: z.string().trim().max(80).optional(), status: z.enum(["active", "left"]).optional(), ...Paging }), query);
    const where = [`e.tenant_id = $1`];
    const args: unknown[] = [DEFAULT_TENANT_ID];
    if (q.view === "missing_names") where.push(MISSING_NAME);
    if (q.view === "left_punching") where.push(`e.status = 'left' AND st.last IS NOT NULL AND (e.left_on IS NULL OR st.last::date > e.left_on)`);
    if (q.q) { args.push(`%${q.q.replace(/[\\%_]/g, "\\$&")}%`); where.push(`(e.code ILIKE $${args.length} OR e.name ILIKE $${args.length})`); }
    // "-" means people with none
    for (const col of ["department", "site"] as const) if (q[col]) { args.push(q[col] === "-" ? "" : q[col]); where.push(`lower(btrim(coalesce(e.${col}, ''))) = lower($${args.length})`); }
    if (q.status) { args.push(q.status); where.push(`e.status = $${args.length}`); }
    args.push(q.pageSize, (q.page - 1) * q.pageSize);
    const r = await this.pool.query(
      `SELECT e.id, e.code, e.name, e.status, e.department, to_char(e.joined_on, 'YYYY-MM-DD') "joinedOn", to_char(e.left_on, 'YYYY-MM-DD') "leftOn",
              e.site, e.pay_group_id "payGroupId", ${MISSING_NAME} "nameMissing", e.edited_at "editedAt",
              coalesce(en.numbers, '[]') numbers, to_char(st.last, 'YYYY-MM-DD HH24:MI:SS') "lastPunch", count(*) OVER () total
         FROM employee e
         LEFT JOIN LATERAL (SELECT json_agg(json_build_object('sourceId', s.id, 'source', s.name, 'enrolled', x.enrolled) ORDER BY s.no, x.enrolled) numbers
                              FROM enrolment x JOIN source s ON s.id = x.source_id WHERE x.employee_id = e.id) en ON true
         LEFT JOIN LATERAL (SELECT max(r.punch_at) last FROM enrolment x JOIN machine m ON m.source_id = x.source_id
                              JOIN raw_punch r ON r.machine_id = m.id AND r.enrolled = x.enrolled WHERE x.employee_id = e.id) st ON true
        WHERE ${where.join(" AND ")}
        ORDER BY e.status, lower(e.code) LIMIT $${args.length - 1} OFFSET $${args.length}`, args);
    const counts = await this.pool.query(
      `SELECT count(*)::int "all", count(*) FILTER (WHERE ${MISSING_NAME})::int "missingNames" FROM employee e WHERE e.tenant_id = $1`, [DEFAULT_TENANT_ID]);
    return { employees: r.rows.map(({ total, ...x }) => x), total: Number(r.rows[0]?.total ?? 0), page: q.page, pageSize: q.pageSize, counts: counts.rows[0] };
  }

  /** One employee's own details, for their page. */
  @Get(":id") @Needs("attendance.view")
  async one(@Param("id") idRaw: string) {
    const r = await this.pool.query(
      `SELECT e.id, e.code, e.name, e.status, e.department, e.site, e.pay_group_id "payGroupId", ${MISSING_NAME} "nameMissing",
              to_char(e.joined_on, 'YYYY-MM-DD') "joinedOn", to_char(e.left_on, 'YYYY-MM-DD') "leftOn",
              coalesce((SELECT json_agg(json_build_object('sourceId', s.id, 'source', s.name, 'enrolled', x.enrolled) ORDER BY s.no, x.enrolled)
                          FROM enrolment x JOIN source s ON s.id = x.source_id WHERE x.employee_id = e.id), '[]') numbers,
              (SELECT to_char(max(p.punch_at), 'YYYY-MM-DD HH24:MI:SS') FROM enrolment x JOIN machine m ON m.source_id = x.source_id
                 JOIN raw_punch p ON p.machine_id = m.id AND p.enrolled = x.enrolled WHERE x.employee_id = e.id) "lastPunch"
         FROM employee e WHERE e.id = $1 AND e.tenant_id = $2`, [parse(Id, idRaw), DEFAULT_TENANT_ID]);
    if (!r.rows[0]) throw new AppError("not_found", 404);
    return { employee: r.rows[0] };
  }

  @Post() @Needs("employees.manage") @HttpCode(201)
  async create(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(EmployeeFields.extend({ code: Code }), body);
    const r = await this.pool.query(
      `INSERT INTO employee (tenant_id, code, name, status, department, joined_on, left_on, site, pay_group_id, edited_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now()) RETURNING id`,
      [DEFAULT_TENANT_ID, b.code, b.name ?? "", b.status ?? "active", b.department ?? null, b.joinedOn ?? null, b.leftOn ?? null, b.site || null, b.payGroupId ?? null]).catch(uniqueViolation);
    await auditSql(this.pool, "employee.created", me, { type: "employee", id: r.rows[0].id });
    return { id: r.rows[0].id };
  }

  /** HR edits win: once edited, the source no longer updates this employee. */
  @Patch(":id") @Needs("employees.manage")
  async update(@CurrentUser() me: SessionUser, @Param("id") idRaw: string, @Body() body: unknown) {
    const id = parse(Id, idRaw);
    const b = parse(EmployeeFields.refine((v) => Object.keys(v).length > 0, { message: "nothing to change" }), body);
    const sets: string[] = [], args: unknown[] = [id, DEFAULT_TENANT_ID];
    const col = { code: "code", name: "name", status: "status", department: "department", joinedOn: "joined_on", leftOn: "left_on", site: "site", payGroupId: "pay_group_id" } as const;
    for (const [k, c] of Object.entries(col)) {
      const v = b[k as keyof typeof b];
      if (v !== undefined) { args.push(v); sets.push(`${c} = $${args.length}`); }
    }
    const r = await this.pool.query(`UPDATE employee SET ${sets.join(", ")}, edited_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING id`, args).catch(uniqueViolation);
    if (!r.rowCount) throw new AppError("not_found", 404);
    await auditSql(this.pool, "employee.updated", me, { type: "employee", id }, { fields: Object.keys(b) });
    return { ok: true };
  }

  /** "Add missing names": many names in one save. */
  @Post("names") @Needs("employees.manage") @HttpCode(200)
  async names(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ items: z.array(z.object({ id: Id, name: Name.min(1) })).min(1).max(500) }), body);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      let n = 0;
      for (const it of b.items) {
        const r = await client.query("UPDATE employee SET name = $3, edited_at = now() WHERE id = $1 AND tenant_id = $2", [it.id, DEFAULT_TENANT_ID, it.name]);
        n += r.rowCount ?? 0;
      }
      await auditSql(client, "employee.updated", me, null, { fields: ["name"], count: n });
      await client.query("COMMIT");
      return { updated: n };
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }
}

@Controller("enrolments")
export class EnrolmentsController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** Enrolled numbers that need HR: not linked, suggested, or shared by more than one record (duplicate codes). */
  @Get() @Needs("attendance.view")
  async list(@Query() query: unknown) {
    const q = parse(z.object({ state: z.enum(["open", "ambiguous", "suggested", "unmatched"]).default("open"), ...Paging }), query);
    const states = q.state === "open" ? ["suggested", "unmatched", "ambiguous"] : [q.state];
    const r = await this.pool.query(
      `SELECT x.source_id "sourceId", s.name "sourceName", x.enrolled, x.state,
              sg.id "suggestedId", sg.code "suggestedCode", sg.name "suggestedName",
              coalesce(pp.people, '[]') people, coalesce(st.punches, 0)::int punches, to_char(st.last, 'YYYY-MM-DD HH24:MI:SS') "lastPunch",
              count(*) OVER () total
         FROM enrolment x JOIN source s ON s.id = x.source_id
         LEFT JOIN employee sg ON sg.id = x.suggested_employee_id
         LEFT JOIN LATERAL (SELECT json_agg(json_build_object('code', p.code, 'status', p.status,
                                 -- same rule as isMissingName: a name that is only the code or the number is no name
                                 'name', CASE WHEN lower(btrim(coalesce(p.name, ''))) IN ('', lower(btrim(coalesce(p.code, ''))), lower(x.enrolled)) THEN NULL ELSE p.name END) ORDER BY p.code) people
                              FROM source_person p WHERE p.source_id = x.source_id AND p.device_code = x.enrolled) pp ON true
         LEFT JOIN LATERAL (SELECT count(*) punches, max(r.punch_at) last FROM machine m JOIN raw_punch r ON r.machine_id = m.id AND r.enrolled = x.enrolled
                             WHERE m.source_id = x.source_id) st ON true
        WHERE s.tenant_id = $1 AND x.state = ANY($2)
        ORDER BY st.punches DESC NULLS LAST, s.no, x.enrolled LIMIT $3 OFFSET $4`,
      [DEFAULT_TENANT_ID, states, q.pageSize, (q.page - 1) * q.pageSize]);
    const counts = await this.pool.query(
      `SELECT x.state, count(*)::int n FROM enrolment x JOIN source s ON s.id = x.source_id WHERE s.tenant_id = $1 GROUP BY x.state`, [DEFAULT_TENANT_ID]);
    return { enrolments: r.rows.map(({ total, ...x }) => x), total: Number(r.rows[0]?.total ?? 0), page: q.page, pageSize: q.pageSize,
      counts: Object.fromEntries(counts.rows.map((c) => [c.state, c.n])) };
  }

  /** HR links a number to an existing employee (the only way numbers from two sources reach one person). */
  @Post("link") @Needs("employees.manage") @HttpCode(200)
  async link(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ sourceId: Id, enrolled: z.string().min(1).max(32), employeeId: Id }), body);
    const e = await this.pool.query("SELECT 1 FROM employee WHERE id = $1 AND tenant_id = $2", [b.employeeId, DEFAULT_TENANT_ID]);
    if (!e.rowCount) throw new AppError("not_found", 404);
    const r = await this.pool.query(
      `UPDATE enrolment SET employee_id = $3, state = 'linked', suggested_employee_id = NULL, linked_by = $4
        WHERE source_id = $1 AND enrolled = $2 RETURNING enrolled`, [b.sourceId, b.enrolled, b.employeeId, me.id]);
    if (!r.rowCount) throw new AppError("not_found", 404);
    await auditSql(this.pool, "enrolment.linked", me, { type: "enrolment", id: `${b.sourceId}:${b.enrolled}` }, { employeeId: b.employeeId });
    return { ok: true };
  }

  /** Create employees for numbers nobody matched (bulk), and link them. */
  @Post("create-employees") @Needs("employees.manage") @HttpCode(200)
  async createEmployees(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ items: z.array(z.object({ sourceId: Id, enrolled: z.string().min(1).max(32), code: Code, name: Name.default("") })).min(1).max(500) }), body);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const it of b.items) {
        const en = await client.query("SELECT state FROM enrolment WHERE source_id = $1 AND enrolled = $2 FOR UPDATE", [it.sourceId, it.enrolled]);
        if (!en.rowCount) throw new AppError("not_found", 404);
        if (en.rows[0].state === "linked") throw new AppError("enrolment_already_linked", 409, [{ field: it.enrolled, problem: "linked" }]);
        const e = await client.query(
          "INSERT INTO employee (tenant_id, code, name, origin_source_id, edited_at) VALUES ($1, $2, $3, $4, now()) RETURNING id",
          [DEFAULT_TENANT_ID, it.code, it.name, it.sourceId]).catch((err) => {
            if ((err as { code?: string }).code === "23505") throw new AppError("employee_code_taken", 409, [{ field: it.code, problem: "taken" }]);
            throw err;
          });
        await client.query(
          "UPDATE enrolment SET employee_id = $3, state = 'linked', suggested_employee_id = NULL, linked_by = $4 WHERE source_id = $1 AND enrolled = $2",
          [it.sourceId, it.enrolled, e.rows[0].id, me.id]);
      }
      await auditSql(client, "employee.created", me, null, { count: b.items.length, linked: true });
      await client.query("COMMIT");
      return { created: b.items.length };
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }

  @Post("unlink") @Needs("employees.manage") @HttpCode(200)
  async unlink(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(z.object({ sourceId: Id, enrolled: z.string().min(1).max(32) }), body);
    const r = await this.pool.query(
      "UPDATE enrolment SET employee_id = NULL, state = 'unmatched', linked_by = $3 WHERE source_id = $1 AND enrolled = $2 RETURNING enrolled",
      [b.sourceId, b.enrolled, me.id]);
    if (!r.rowCount) throw new AppError("not_found", 404);
    await auditSql(this.pool, "enrolment.unlinked", me, { type: "enrolment", id: `${b.sourceId}:${b.enrolled}` });
    return { ok: true };
  }
}

@Controller("punches")
export class PunchesController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** Raw punches as stored (every repeat included), with the employee each number is linked to. Paged on the server. */
  @Get() @Needs("attendance.view")
  async list(@Query() query: unknown) {
    const q = parse(z.object({ from: Day, to: Day, q: z.string().trim().max(80).default(""), machineId: Id.optional(), ...Paging }), query);
    if (q.from > q.to) throw new AppError("validation_failed", 400, [{ field: "range", problem: "invalid_range" }]);
    const args: unknown[] = [DEFAULT_TENANT_ID, q.from, q.to];
    const where = ["m.tenant_id = $1", "r.punch_at >= $2::date", "r.punch_at < $3::date + 1"];
    if (q.machineId) { args.push(q.machineId); where.push(`m.id = $${args.length}`); }
    if (q.q) {
      args.push(`%${q.q.replace(/[\\%_]/g, "\\$&")}%`, q.q);
      where.push(`(e.code ILIKE $${args.length - 1} OR e.name ILIKE $${args.length - 1} OR r.enrolled = $${args.length})`);
    }
    args.push(q.pageSize, (q.page - 1) * q.pageSize);
    const r = await this.pool.query(
      `SELECT r.id::text, to_char(r.punch_at, 'YYYY-MM-DD HH24:MI:SS') at, r.enrolled, r.direction, m.id "machineId", m.name "machine",
              e.id "employeeId", e.code, e.name, count(*) OVER () total
         FROM raw_punch r JOIN machine m ON m.id = r.machine_id
         LEFT JOIN enrolment x ON x.source_id = m.source_id AND x.enrolled = r.enrolled
         LEFT JOIN employee e ON e.id = x.employee_id
        WHERE ${where.join(" AND ")}
        ORDER BY r.punch_at, m.name, r.enrolled LIMIT $${args.length - 1} OFFSET $${args.length}`, args);
    return { punches: r.rows.map(({ total, ...x }) => x), total: Number(r.rows[0]?.total ?? 0), page: q.page, pageSize: q.pageSize };
  }

  /** Home: last successful import and simple totals. */
  @Get("summary") @Needs("attendance.view")
  async summary() {
    const r = await this.pool.query(
      `SELECT (SELECT count(*)::int FROM raw_punch) punches, (SELECT count(*)::int FROM machine WHERE tenant_id = $1) machines,
              (SELECT count(*)::int FROM employee WHERE tenant_id = $1) employees,
              (SELECT count(*)::int FROM enrolment x JOIN source s ON s.id = x.source_id WHERE s.tenant_id = $1 AND x.state <> 'linked') "openNumbers",
              (SELECT count(*)::int FROM employee e WHERE e.tenant_id = $1 AND ${MISSING_NAME}) "missingNames",
              (SELECT json_build_object('at', b.finished_at, 'added', b.punches_new, 'source', s.name, 'fileName', b.file_name,
                                        'lastPunch', to_char(b.last_punch, 'YYYY-MM-DD HH24:MI:SS'))
                 FROM import_batch b JOIN source s ON s.id = b.source_id WHERE b.tenant_id = $1 AND b.finished_at IS NOT NULL
                ORDER BY b.finished_at DESC LIMIT 1) "lastImport",
              to_char((SELECT max(punch_at) FROM raw_punch), 'YYYY-MM-DD HH24:MI:SS') "lastPunch"`, [DEFAULT_TENANT_ID]);
    return r.rows[0];
  }
}

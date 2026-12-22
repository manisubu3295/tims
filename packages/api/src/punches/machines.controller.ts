import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from "@nestjs/common";
import type { Pool } from "pg";
import { z } from "zod";
import { DEFAULT_TENANT_ID, PAIRINGS } from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";

const Name = z.string().trim().min(1).max(80);
const Id = z.uuid();
const Paging = z.object({ page: z.coerce.number().int().min(1).max(100_000).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) });

@Controller("sources")
export class SourcesController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get() @Needs("machines.view")
  async list() {
    const r = await this.pool.query(
      `SELECT s.id, s.name, s.no, s.kind, s.enabled, s.created_at "createdAt",
              (SELECT count(*)::int FROM machine m WHERE m.source_id = s.id) machines,
              (SELECT count(*)::int FROM enrolment e WHERE e.source_id = s.id AND e.state <> 'linked') "unlinked",
              (SELECT max(finished_at) FROM import_batch b WHERE b.source_id = s.id) "lastImport"
         FROM source s WHERE s.tenant_id = $1 ORDER BY s.no`, [DEFAULT_TENANT_ID]);
    return { sources: r.rows };
  }

  /** A source is one system with its own list of enrolled numbers (for example "Head office eSSL"). */
  @Post() @Needs("punches.import") @HttpCode(201)
  async create(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const { name } = parse(z.object({ name: Name }), body);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("LOCK TABLE source IN SHARE ROW EXCLUSIVE MODE");
      const dup = await client.query("SELECT 1 FROM source WHERE tenant_id = $1 AND lower(btrim(name)) = lower(btrim($2))", [DEFAULT_TENANT_ID, name]);
      if (dup.rowCount) throw new AppError("source_name_taken", 409, [{ field: "name", problem: "taken" }]);
      const r = await client.query(
        `INSERT INTO source (tenant_id, no, name, created_by)
         VALUES ($1, (SELECT coalesce(max(no), 0) + 1 FROM source WHERE tenant_id = $1), $2, $3) RETURNING id, name, no`,
        [DEFAULT_TENANT_ID, name, me.id]);
      await auditSql(client, "source.created", me, { type: "source", id: r.rows[0].id });
      await client.query("COMMIT");
      return { source: r.rows[0] };
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }

  @Patch(":id") @Needs("machines.manage")
  async rename(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const { name } = parse(z.object({ name: Name }), body);
    try {
      const r = await this.pool.query("UPDATE source SET name = $3 WHERE id = $1 AND tenant_id = $2 RETURNING id, name, no", [parse(Id, id), DEFAULT_TENANT_ID, name]);
      if (!r.rowCount) throw new AppError("not_found", 404);
      await auditSql(this.pool, "source.renamed", me, { type: "source", id });
      return { source: r.rows[0] };
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new AppError("source_name_taken", 409, [{ field: "name", problem: "taken" }]);
      throw e;
    }
  }
}

@Controller("machines")
export class MachinesController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** Every machine with its last punch and punch count, so a silent machine is easy to see. */
  @Get() @Needs("machines.view")
  async list() {
    const r = await this.pool.query(
      `SELECT m.id, m.name, m.serial, m.site, m.status, m.reviewed, m.pairing, to_char(m.complete_until, 'YYYY-MM-DD HH24:MI:SS') "completeUntil",
              m.source_id "sourceId", s.name "sourceName", m.created_at "createdAt",
              coalesce(st.punches, 0)::int punches, to_char(st.last, 'YYYY-MM-DD HH24:MI:SS') "lastPunch",
              (SELECT array_agg(l.vendor_key ORDER BY l.vendor_key) FROM machine_link l WHERE l.machine_id = m.id) "vendorKeys"
         FROM machine m JOIN source s ON s.id = m.source_id
         LEFT JOIN LATERAL (SELECT count(*) punches, max(punch_at) last FROM raw_punch r WHERE r.machine_id = m.id) st ON true
        WHERE m.tenant_id = $1 ORDER BY s.no, m.status, m.name`, [DEFAULT_TENANT_ID]);
    return { machines: r.rows };
  }

  @Patch(":id") @Needs("machines.manage")
  async update(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const b = parse(z.object({ name: Name.optional(), site: z.string().trim().max(80).nullable().optional(), status: z.enum(["included", "ignored"]).optional(),
      pairing: z.enum(PAIRINGS).optional() }).refine((v) => Object.keys(v).length > 0), body);
    // First-and-last pairing cannot see breaks: refuse it while any shift measures breaks from punches.
    if (b.pairing === "first_last" || b.status === "included") {
      const cur = await this.pool.query("SELECT pairing FROM machine WHERE id = $1 AND tenant_id = $2", [parse(Id, id), DEFAULT_TENANT_ID]);
      const pairing = b.pairing ?? cur.rows[0]?.pairing;
      if (pairing === "first_last" && await measuredBreakShifts(this.pool)) throw new AppError("measured_break_needs_alternate", 409);
    }
    const r = await this.pool.query(
      `UPDATE machine SET name = coalesce($3, name), site = CASE WHEN $4::boolean THEN $5 ELSE site END, status = coalesce($6, status),
              pairing = coalesce($7, pairing), reviewed = true
        WHERE id = $1 AND tenant_id = $2 RETURNING id, name, serial, site, status, pairing`,
      [parse(Id, id), DEFAULT_TENANT_ID, b.name ?? null, b.site !== undefined, b.site || null, b.status ?? null, b.pairing ?? null]);
    if (!r.rowCount) throw new AppError("not_found", 404);
    await auditSql(this.pool, "machine.updated", me, { type: "machine", id }, { fields: Object.keys(b) });
    return { machine: r.rows[0] };
  }

  /**
   * "This machine's data is complete up to ...": the Admin states it when a quiet machine really had no punches
   * (a closed site, a holiday), so its days stop waiting. Never moves backwards past punches already stored.
   */
  @Post(":id/complete") @Needs("machines.manage") @HttpCode(200)
  async complete(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const b = parse(z.object({ until: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/), reason: z.string().trim().min(1).max(300) }), body);
    const r = await this.pool.query(
      `UPDATE machine m SET complete_until = greatest($3::timestamp, (SELECT max(punch_at) FROM raw_punch WHERE machine_id = m.id))
        WHERE id = $1 AND tenant_id = $2 RETURNING to_char(complete_until, 'YYYY-MM-DD HH24:MI:SS') "completeUntil"`,
      [parse(Id, id), DEFAULT_TENANT_ID, b.until]);
    if (!r.rowCount) throw new AppError("not_found", 404);
    await auditSql(this.pool, "machine.complete_set", me, { type: "machine", id }, { until: b.until, reason: b.reason });
    return r.rows[0];
  }
}

/** Is any active shift measuring a break from punches? */
export async function measuredBreakShifts(db: Pool): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM shift_break b JOIN shift s ON s.id = b.shift_id WHERE s.tenant_id = $1 AND s.active AND b.mode = 'measured' LIMIT 1`, [DEFAULT_TENANT_ID]);
  return !!r.rowCount;
}

@Controller("imports")
export class ImportsController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get() @Needs("machines.view")
  async list(@Query() query: unknown) {
    const { page, pageSize } = parse(Paging, query);
    const r = await this.pool.query(
      `SELECT b.id, b.kind, b.file_name "fileName", b.format, b.profile, s.name "sourceName", u.display_name "byName",
              to_char(b.range_from, 'YYYY-MM-DD') "rangeFrom", to_char(b.range_to, 'YYYY-MM-DD') "rangeTo",
              b.rows_read "rowsRead", b.rows_rejected "rowsRejected", b.punches_in_range "inRange", b.punches_new "added",
              b.punches_existing "alreadyStored", b.punches_ignored "ignored", b.employees_created "employeesCreated",
              to_char(b.first_punch, 'YYYY-MM-DD HH24:MI:SS') "firstPunch", to_char(b.last_punch, 'YYYY-MM-DD HH24:MI:SS') "lastPunch",
              b.started_at "startedAt", b.finished_at "finishedAt", count(*) OVER () total
         FROM import_batch b JOIN source s ON s.id = b.source_id LEFT JOIN app_user u ON u.id = b.created_by
        WHERE b.tenant_id = $1 AND b.finished_at IS NOT NULL ORDER BY b.started_at DESC LIMIT $2 OFFSET $3`,
      [DEFAULT_TENANT_ID, pageSize, (page - 1) * pageSize]);
    return { imports: r.rows.map(({ total, ...x }) => x), total: Number(r.rows[0]?.total ?? 0), page, pageSize };
  }
}

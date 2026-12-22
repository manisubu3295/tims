import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put } from "@nestjs/common";
import type { Pool } from "pg";
import { z } from "zod";
import { DEFAULT_TENANT_ID } from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";
import { RangeChoice, TimesheetService } from "../timesheet/timesheet.service";
import { FilesConfig, MssqlConfig, lockSecrets, openSecrets, secretTarget, type Secrets } from "./config";

const Id = z.uuid();
const Common = {
  enabled: z.boolean(),
  intervalMinutes: z.number().int().min(1).max(1440).default(5),
  lookbackDays: z.number().int().min(1).max(400).default(45),
  /** left out: keep the stored one */
  password: z.string().max(200).optional(),
  filePassword: z.string().max(200).optional(),
};
const Reading = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("manual") }),
  z.object({ kind: z.literal("access"), config: FilesConfig, ...Common }),
  z.object({ kind: z.literal("folder"), config: FilesConfig, ...Common }),
  z.object({ kind: z.literal("mssql"), config: MssqlConfig, ...Common }),
]);
const JobBody = z.object({ kind: z.enum(["test", "preview", "read"]), range: RangeChoice.optional() });

/** Automatic reading: how a source is read, and work for the reading service to do now. */
@Controller("sources")
export class ReaderController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(TimesheetService) private readonly timesheet: TimesheetService) {}

  /** Is the service alive, and how did each source's last run go. */
  @Get("status") @Needs("machines.view")
  async status() {
    const s = (await this.pool.query(`SELECT heartbeat_at > now() - interval '60 seconds' running, heartbeat_at "seenAt" FROM reader_status`)).rows[0];
    const r = await this.pool.query(
      `SELECT s.id, s.name, s.kind, s.enabled, t.last_attempt "lastAttempt", t.last_success "lastSuccess", t.last_added "lastAdded", coalesce(t.failures, 0) failures,
              t.error, t.error_details "errorDetails", t.warning, t.next_run_at "nextRun",
              (SELECT count(*)::int FROM machine m WHERE m.source_id = s.id AND NOT m.reviewed) "newMachines"
         FROM source s LEFT JOIN source_state t ON t.source_id = s.id WHERE s.tenant_id = $1 ORDER BY s.no`, [DEFAULT_TENANT_ID]);
    return { running: !!s?.running, seenAt: s?.seenAt ?? null, sources: r.rows };
  }

  @Get(":id/reading") @Needs("machines.manage")
  async get(@Param("id") id: string) {
    const r = await this.pool.query(`SELECT id, name, kind, config, enabled, interval_minutes "intervalMinutes", lookback_days "lookbackDays", secret IS NOT NULL "hasPassword"
      FROM source WHERE id = $1 AND tenant_id = $2`, [parse(Id, id), DEFAULT_TENANT_ID]);
    if (!r.rowCount) throw new AppError("not_found", 404);
    return { reading: r.rows[0] };
  }

  @Put(":id/reading") @Needs("machines.manage")
  async set(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const b = parse(Reading, body), sid = parse(Id, id);
    const cur = (await this.pool.query<{ kind: string; config: Record<string, unknown>; secret: string | null }>(
      "SELECT kind, config, secret FROM source WHERE id = $1 AND tenant_id = $2", [sid, DEFAULT_TENANT_ID])).rows[0];
    if (!cur) throw new AppError("not_found", 404);
    const v = b.kind === "manual" ? { config: {}, enabled: false, intervalMinutes: 5, lookbackDays: 45, password: undefined, filePassword: undefined } : b;
    let secret: string | null = null;
    if (b.kind !== "manual") {
      // A stored password is only ever sent where it was meant to go: another server, share or user needs it typed again.
      const sameTarget = cur.secret !== null && cur.kind === b.kind && secretTarget(cur.kind, cur.config) === secretTarget(b.kind, b.config);
      const needsLogin = b.kind === "mssql" || (!!b.config.user && b.config.folder.startsWith("\\\\"));
      if (sameTarget && v.password === undefined && v.filePassword === undefined) secret = cur.secret;
      else {
        const old: Secrets = sameTarget ? await openSecrets(cur.secret).catch((): Secrets => ({})) : {};
        const next = { password: v.password ?? old.password, filePassword: v.filePassword ?? old.filePassword };
        if (needsLogin && !next.password) throw new AppError("validation_failed", 400, [{ field: "password", problem: "required" }]);
        secret = await lockSecrets(next);
      }
    }
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("UPDATE source SET kind = $2, config = $3, secret = $4, enabled = $5, interval_minutes = $6, lookback_days = $7 WHERE id = $1",
        [sid, b.kind, JSON.stringify(v.config), secret, v.enabled, v.intervalMinutes, v.lookbackDays]);
      // changed settings: start fresh; reading again adds nothing twice
      await c.query("DELETE FROM source_state WHERE source_id = $1", [sid]);
      await c.query("DELETE FROM source_file WHERE source_id = $1 AND status = 'failed'", [sid]);
      await auditSql(c, "source.reading_changed", me, { type: "source", id: sid }, { kind: b.kind, enabled: v.enabled, intervalMinutes: v.intervalMinutes, lookbackDays: v.lookbackDays, passwordChanged: v.password !== undefined || v.filePassword !== undefined });
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
    return this.get(sid);
  }

  /** Test, look at a date range, or read now. The service does it; the screen asks for the outcome. */
  @Post(":id/jobs") @Needs("punches.import") @HttpCode(202)
  async ask(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const b = parse(JobBody, body), sid = parse(Id, id);
    const s = (await this.pool.query<{ kind: string }>("SELECT kind FROM source WHERE id = $1 AND tenant_id = $2", [sid, DEFAULT_TENANT_ID])).rows[0];
    if (!s) throw new AppError("not_found", 404);
    if (s.kind === "manual") throw new AppError("source_is_manual", 409);
    const range = b.kind === "test" || !b.range ? null : b.range.preset === "all" ? { from: "2000-01-01", to: "2099-12-31" } : await this.timesheet.chosenRange(b.range);
    if (range && s.kind === "folder") throw new AppError("range_not_for_folder", 409);
    if (b.kind === "preview" && !range) throw new AppError("validation_failed", 400, [{ field: "range", problem: "required" }]);
    const open = await this.pool.query<{ id: string }>(
      `SELECT id FROM reader_job WHERE source_id = $1 AND kind = $2 AND status = 'queued' AND range_from IS NOT DISTINCT FROM $3 AND range_to IS NOT DISTINCT FROM $4`, [sid, b.kind, range?.from ?? null, range?.to ?? null]);
    if (open.rows[0]) return { job: { id: open.rows[0].id } };                                            // pressed twice
    const r = await this.pool.query<{ id: string }>("INSERT INTO reader_job (source_id, kind, range_from, range_to, requested_by) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [sid, b.kind, range?.from ?? null, range?.to ?? null, me.id]);
    return { job: { id: r.rows[0]!.id } };
  }

  @Get("jobs/:job") @Needs("punches.import")
  async job(@Param("job") job: string) {
    const r = await this.pool.query(`SELECT id, source_id "sourceId", kind, status, result, error, error_details "errorDetails" FROM reader_job WHERE id = $1`, [parse(Id, job)]);
    if (!r.rowCount) throw new AppError("not_found", 404);
    return { job: r.rows[0] };
  }
}

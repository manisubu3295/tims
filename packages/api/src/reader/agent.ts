import type { Pool } from "pg";
import { ConnectorError } from "@tims/connectors";
import { DEFAULT_TENANT_ID } from "@tims/domain";
import { AppError } from "../errors";
import type { Actor } from "../audit.service";
import { SourceReader, type ReaderOptions, type SourceRecord } from "./reader";

/** Minutes to wait after 1, 2, 3 ... failures in a row. */
const BACKOFF = [1, 2, 5, 10, 30, 60];
export const backoffMinutes = (failures: number) => BACKOFF[Math.min(Math.max(failures, 1), BACKOFF.length) - 1]!;

interface Job { id: string; source_id: string; kind: "test" | "preview" | "read"; from: string | null; to: string | null; by: string | null; username: string | null }
const SOURCE = `s.id, s.name, s.no, s.kind, s.config, s.secret, s.lookback_days "lookbackDays"`;

/** A stable code for the screens, and details without passwords. Anything unexpected goes to the log with its stack. */
function describe(e: unknown): { code: string; details: unknown } {
  if (e instanceof ConnectorError || e instanceof AppError) return { code: e.code, details: e.details ?? null };
  console.error("[reader]", e);
  return { code: "unexpected", details: null };
}

/**
 * The reading service: runs sources when they are due and does the work asked for on the screens.
 * Each source runs on its own; a slow or broken one never holds up another.
 */
export class ReaderAgent {
  readonly reader: SourceReader;
  private readonly busy = new Map<string, Promise<void>>();
  private readonly startedAt = new Date();
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  constructor(private readonly pool: Pool, private readonly o: ReaderOptions & { version: string; parallel?: number }) { this.reader = new SourceReader(pool, o); }

  /** Work cut off by a crash or power cut starts again: reading twice adds nothing. */
  async recover() {
    await this.pool.query("UPDATE reader_job SET status = 'queued', started_at = NULL WHERE status = 'running'");
    await this.reader.clearWork();
  }

  private room() { return this.busy.size < (this.o.parallel ?? 3); }

  private launch(sourceId: string, work: () => Promise<void>) {
    this.busy.set(sourceId, work().catch((e) => { console.error("[reader]", e); }).finally(() => { this.busy.delete(sourceId); }));
  }

  /** One look at what is waiting. Starts work and returns; `idle()` waits for it. */
  async tick() {
    await this.pool.query(
      `INSERT INTO reader_status (heartbeat_at, started_at, version) VALUES (now(), $1, $2)
       ON CONFLICT (only_one) DO UPDATE SET heartbeat_at = now(), started_at = $1, version = $2`, [this.startedAt, this.o.version]);
    while (this.room()) {
      const j = (await this.pool.query<Job>(
        `UPDATE reader_job j SET status = 'running', started_at = now()
          WHERE id = (SELECT id FROM reader_job WHERE status = 'queued' AND NOT source_id = ANY($1::uuid[]) ORDER BY requested_at LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING id, source_id, kind, to_char(range_from, 'YYYY-MM-DD') "from", to_char(range_to, 'YYYY-MM-DD') "to", requested_by "by",
                    (SELECT username FROM app_user u WHERE u.id = j.requested_by) username`, [[...this.busy.keys()]])).rows[0];
      if (!j) break;
      this.launch(j.source_id, () => this.job(j));
    }
    if (!this.room()) return;
    const due = await this.pool.query<SourceRecord>(
      `SELECT ${SOURCE} FROM source s LEFT JOIN source_state t ON t.source_id = s.id
        WHERE s.tenant_id = $1 AND s.enabled AND s.kind <> 'manual' AND coalesce(t.next_run_at, now()) <= now() AND NOT s.id = ANY($2::uuid[])
        ORDER BY t.next_run_at NULLS FIRST LIMIT $3`, [DEFAULT_TENANT_ID, [...this.busy.keys()], (this.o.parallel ?? 3) - this.busy.size]);
    for (const s of due.rows) this.launch(s.id, async () => { await this.run(s, null, { id: null, username: null }); });
  }

  async idle() { while (this.busy.size) await Promise.all(this.busy.values()); }

  /** Read and note how it went. Returns the error, if any, for the job that asked. */
  private async run(s: SourceRecord, range: { from: string; to: string } | null, who: Actor) {
    await this.pool.query("INSERT INTO source_state (source_id, last_attempt) VALUES ($1, now()) ON CONFLICT (source_id) DO UPDATE SET last_attempt = now()", [s.id]);
    try {
      const r = await this.reader.read(s, range, who);
      await this.pool.query(
        `UPDATE source_state t SET last_success = now(), last_added = $2, failures = 0, error = NULL, error_details = NULL, warning = $3,
                next_run_at = now() + make_interval(mins => s.interval_minutes) FROM source s WHERE s.id = t.source_id AND t.source_id = $1`, [s.id, r.added, r.warning]);
      return { result: r, error: null };
    } catch (e) {
      const d = describe(e);
      const f = (await this.pool.query<{ failures: number }>("UPDATE source_state SET failures = failures + 1, error = $2, error_details = $3 WHERE source_id = $1 RETURNING failures",
        [s.id, d.code, JSON.stringify(d.details)])).rows[0]?.failures ?? 1;
      await this.pool.query("UPDATE source_state SET next_run_at = now() + make_interval(mins => $2) WHERE source_id = $1", [s.id, backoffMinutes(f)]);
      return { result: null, error: d };
    }
  }

  private async job(j: Job) {
    const s = (await this.pool.query<SourceRecord>(`SELECT ${SOURCE} FROM source s WHERE s.id = $1`, [j.source_id])).rows[0]!;
    let result: unknown = null, error: { code: string; details: unknown } | null = null;
    const range = j.from && j.to ? { from: j.from, to: j.to } : null;
    if (j.kind === "read") ({ result, error } = await this.run(s, range, { id: j.by, username: j.username }));
    else try { result = j.kind === "test" ? await this.reader.test(s) : await this.reader.preview(s, range!); } catch (e) { error = describe(e); }
    await this.pool.query("UPDATE reader_job SET status = $2, result = $3, error = $4, error_details = $5, finished_at = now() WHERE id = $1",
      [j.id, error ? "failed" : "done", JSON.stringify(result), error?.code ?? null, JSON.stringify(error?.details ?? null)]);
  }

  /** Looks for work every `everyMs`. If our own database is away it keeps trying. */
  start(everyMs = 2000) {
    let n = 0;
    const loop = async () => {
      try {
        await this.tick();
        if (n++ % 1800 === 0) await this.pool.query("DELETE FROM reader_job WHERE status IN ('done', 'failed') AND finished_at < now() - interval '30 days'");
      } catch (e) { console.warn(`[reader] ${String((e as Error).message).slice(0, 200)}`); }
      if (!this.stopping) this.timer = setTimeout(loop, everyMs);
    };
    void loop();
  }
  async stop() { this.stopping = true; if (this.timer) clearTimeout(this.timer); await this.idle(); }
}

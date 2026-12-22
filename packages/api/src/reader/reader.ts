import type { Pool } from "pg";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  ConnectorError, copyWhenStill, inspectIsolated, listFiles, mappingProblems, openMssql, parseIsolated, readSql, sqlProfile, sqlTables, PROFILES,
  type FoundFile, type Mapping, type ParsedPunch, type ParseResult, type SqlConnection, type TableMark,
} from "@tims/connectors";
import { addDays, type DayRange } from "@tims/domain";
import { AppError } from "../errors";
import type { Actor } from "../audit.service";
import { ImportPipeline, IMPORT_LOCK, type FileFacts } from "../punches/pipeline";
import { layoutSignature } from "../punches/uploads.service";
import { TimesheetService } from "../timesheet/timesheet.service";
import { openSecrets, type FilesConfig, type MssqlConfig, type Secrets } from "./config";
import { connectShare, shareOf } from "./share";

export interface SourceRecord {
  id: string; name: string; no: number; kind: "manual" | "access" | "folder" | "mssql"; config: Record<string, unknown>; secret: string | null; lookbackDays: number;
}
interface Cursor {
  /** the last file read well: name, size and time */
  file?: string;
  marks?: Record<string, TableMark>;
  /** a file whose tables shrank, and how often we have seen exactly that */
  shrunk?: { marks: string; times: number };
}
export interface ReadResult { unchanged?: true; files: number; found: number; added: number; employeesCreated: number; adjustments: number; warning: string | null; failedFiles?: string[]; failedFilesMore?: boolean }
export interface ReaderOptions {
  workDir: string;
  openSql?: (c: MssqlConfig, s: Secrets) => Promise<SqlConnection>;
  /** how long a file must stay the same before it is copied */
  settleMs?: number;
  /** the PC's own date; set by tests */
  today?: () => string;
}

const SHRUNK_ACCEPT = 3, FILE_ATTEMPTS = 5;
const stamp = (f: FoundFile) => `${f.name}|${f.size}|${f.modifiedMs}`;
const isAccess = (n: string) => /\.(mdb|accdb)$/i.test(n);
const SUPPORTED = /\.(csv|txt|dat|xlsx|xlsm|mdb|accdb)$/i;

/** Reads one source once. Never writes to the source; what it finds goes through the same pipeline as a manual upload. */
export class SourceReader {
  private readonly pipeline: ImportPipeline;
  private readonly openSql: NonNullable<ReaderOptions["openSql"]>;
  private readonly secrets = new Map<string, Secrets>();
  private readonly today: () => string;
  constructor(private readonly pool: Pool, private readonly o: ReaderOptions) {
    mkdirSync(o.workDir, { recursive: true });
    this.pipeline = new ImportPipeline(new TimesheetService(pool));
    this.today = o.today ?? (() => new Date().toLocaleDateString("sv-SE"));
    this.openSql = o.openSql ?? ((c, s) => openMssql({ ...c, password: s.password ?? "" }));
  }

  /** Copies left behind by a power cut. */
  async clearWork() { for (const f of await readdir(this.o.workDir)) await rm(join(this.o.workDir, f), { force: true }); }

  private async secretsOf(s: SourceRecord): Promise<Secrets> {
    if (!s.secret) return {};
    let v = this.secrets.get(s.secret);
    if (!v) { v = await openSecrets(s.secret); if (this.secrets.size > 100) this.secrets.clear(); this.secrets.set(s.secret, v); }
    return v;
  }

  private async cursor(id: string): Promise<Cursor> {
    return (await this.pool.query<{ cursor: Cursor }>("SELECT cursor FROM source_state WHERE source_id = $1", [id])).rows[0]?.cursor ?? {};
  }
  /** Only while the state row of this run exists: if the source was changed meanwhile, the next run starts fresh. */
  private async saveCursor(id: string, c: Cursor) {
    await this.pool.query("UPDATE source_state SET cursor = $2 WHERE source_id = $1", [id, JSON.stringify(c)]);
  }

  /** `range` null: the usual run, new punches plus the look-back period. */
  async read(s: SourceRecord, range: DayRange | null, who: Actor): Promise<ReadResult> {
    if (s.kind === "mssql") return this.readDatabase(s, range, who);
    if (s.kind === "folder") return this.readFolder(s, who);
    if (s.kind === "access") return this.readNewest(s, await this.files(s), range, who);
    throw new AppError("source_is_manual", 409);
  }

  private usual(s: SourceRecord): DayRange { return { from: addDays(this.today(), -s.lookbackDays), to: addDays(this.today(), 1) }; }

  /** Old punches that arrived since the last run: their record number is higher than any seen before. */
  private lateOnes(before: Record<string, TableMark> | undefined, now: Record<string, TableMark> | undefined) {
    if (!before || !now) return undefined;
    // numbers that went backwards: the vendor's file was compacted, replaced or restored, so read that table from its start
    const from = new Map(Object.entries(now).map(([t, m]) => [t, before[t] && m.max >= before[t].max ? before[t].max : 0]));
    return (p: ParsedPunch) => !!p.ref && p.ref.id > (from.get(p.ref.table) ?? Infinity);
  }

  // ---------- files ----------

  private async files(s: SourceRecord): Promise<FoundFile[]> {
    const c = s.config as FilesConfig, share = shareOf(c.folder);
    if (share && c.user) await connectShare(share, c.user, (await this.secretsOf(s)).password ?? "");
    return listFiles(c.folder, c.pattern);
  }

  private async withCopy<T>(f: FoundFile, fn: (path: string) => Promise<T>): Promise<T> {
    const copy = join(this.o.workDir, `${randomUUID()}.tmp`);
    try { await copyWhenStill(f, copy, this.o.settleMs); return await fn(copy); }
    finally { await rm(copy, { force: true }).catch(() => { /* cleared at the next start */ }); }
  }

  /** A known system is recognised; any other layout must have been matched once by hand on the Upload page. */
  private async parseCopy(s: SourceRecord, f: FoundFile, copy: string): Promise<ParseResult> {
    const password = (await this.secretsOf(s)).filePassword;
    const saved = (await this.pool.query<{ signature: string; mapping: Mapping; container: string | null }>(
      "SELECT signature, mapping, container FROM upload_mapping WHERE source_id = $1 ORDER BY updated_at DESC", [s.id])).rows;
    for (const container of new Set([undefined, ...saved.map((x) => x.container ?? undefined)])) {
      let i;
      try { i = await inspectIsolated(copy, f.name, { password, container }); }
      catch (e) { if (container && e instanceof ConnectorError && e.code === "table_not_found") continue; throw e; }
      if (i.profile !== null) return i.parsed;
      const sig = layoutSignature(i), m = saved.find((x) => x.signature === sig);
      if (m && !mappingProblems(m.mapping, i.columns.length).length) return parseIsolated(copy, f.name, { password, container: i.container ?? undefined, mapping: m.mapping });
    }
    throw new AppError("mapping_needed", 422, { name: f.name });
  }

  private async facts(f: FoundFile, copy: string): Promise<FileFacts> {
    const h = createHash("sha256");
    await pipeline(createReadStream(copy), h);
    return { name: f.name, size: f.size, sha256: h.digest("hex") };
  }

  /** Access: the newest complete file holds everything, so only that one is read. */
  private async readNewest(s: SourceRecord, files: FoundFile[], range: DayRange | null, who: Actor): Promise<ReadResult> {
    if (!files.length) throw new AppError("no_matching_file", 422, { folder: s.config.folder, pattern: s.config.pattern });
    const cur = await this.cursor(s.id);
    let first: unknown = null;
    for (const f of files.slice(0, 3)) {
      if (!range && cur.file === stamp(f)) {
        if (first) throw first;                                              // the newest is not readable and this one is already in
        return { unchanged: true, files: 1, found: 0, added: 0, employeesCreated: 0, adjustments: 0, warning: null };
      }
      try { return await this.readAccess(s, f, range, who, cur, first ? "newest_file_skipped" : null); }
      catch (e) {
        const code = (e as { code?: string }).code ?? "";
        if (!["file_still_changing", "file_in_use", "file_damaged", "empty_file"].includes(code) && !(first && code === "counts_dropped")) throw e;
        first ??= e;
      }
    }
    throw first;
  }

  private async readAccess(s: SourceRecord, f: FoundFile, range: DayRange | null, who: Actor, cur: Cursor, warning: string | null): Promise<ReadResult> {
    const { parsed, file } = await this.withCopy(f, async (copy) => ({ parsed: await this.parseCopy(s, f, copy), file: await this.facts(f, copy) }));
    const now = parsed.marks ?? { "": { rows: parsed.rowsRead, max: 0 } };
    const shrunk = Object.entries(cur.marks ?? {}).some(([t, m]) => (now[t]?.rows ?? 0) < m.rows);
    if (shrunk) {
      // Fewer punches than before is usually a damaged copy: keep the last good read and try again.
      // The same smaller file several times running is a real clean-up or restore by the vendor.
      const marks = createHash("sha256").update(JSON.stringify(now)).digest("hex"), times = cur.shrunk?.marks === marks ? cur.shrunk.times + 1 : 1;
      if (times < SHRUNK_ACCEPT) { await this.saveCursor(s.id, { ...cur, shrunk: { marks, times } }); throw new AppError("counts_dropped", 422, { name: f.name, attempt: times, of: SHRUNK_ACCEPT }); }
      warning ??= "source_shrank";
    }
    const r = await this.store(s, parsed, range ?? this.usual(s), file, who, range ? undefined : this.lateOnes(cur.marks, parsed.marks));
    // A chosen range does not cover everything new, so only the usual run moves the marks.
    if (!range) await this.saveCursor(s.id, { file: stamp(f), marks: now });
    return { files: 1, ...r, warning };
  }

  /** Watched folder: every new or changed file once, oldest first; of Access files only the newest. One bad file does not stop the others. */
  private async readFolder(s: SourceRecord, who: Actor): Promise<ReadResult> {
    const all = (await this.files(s)).filter((f) => SUPPORTED.test(f.name));
    const known = new Map((await this.pool.query<{ name: string; size: string; modified_ms: string; status: string; attempts: number }>(
      "SELECT name, size, modified_ms, status, attempts FROM source_file WHERE source_id = $1", [s.id])).rows.map((x) => [x.name, x]));
    const total: ReadResult = { files: 0, found: 0, added: 0, employeesCreated: 0, adjustments: 0, warning: null };
    const sum = (r: Pick<ReadResult, "found" | "added" | "employeesCreated" | "adjustments">) => { total.found += r.found; total.added += r.added; total.employeesCreated += r.employeesCreated; total.adjustments += r.adjustments; };
    const access = all.filter((f) => isAccess(f.name));
    let accessError: unknown = null;
    if (access.length) try { const r = await this.readNewest(s, access, null, who); sum(r); if (!r.unchanged) total.files++; total.warning = r.warning; } catch (e) { accessError = e; }

    let failed: unknown = null;
    for (const f of all.filter((x) => !isAccess(x.name)).reverse()) {
      const k = known.get(f.name), sameFile = k && Number(k.size) === f.size && Number(k.modified_ms) === f.modifiedMs;
      if (sameFile && (k.status === "done" || k.attempts >= FILE_ATTEMPTS)) continue;
      let status = "done", error: string | null = null, importId: string | null = null;
      try {
        const { parsed, file } = await this.withCopy(f, async (copy) => ({ parsed: await this.parseCopy(s, f, copy), file: await this.facts(f, copy) }));
        const r = await this.store(s, parsed, null, file, who);
        sum(r); total.files++; importId = r.importId;
      } catch (e) {
        const code = e instanceof ConnectorError || e instanceof AppError ? e.code : null;
        if (!code) throw e;                                                     // our own database is down: nothing is recorded, all is retried
        if (code === "file_still_changing" || code === "file_in_use") { failed ??= e; continue; }
        status = "failed"; error = code; failed ??= e;
      }
      await this.pool.query(
        `INSERT INTO source_file (source_id, name, size, modified_ms, status, error, import_id) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (source_id, name) DO UPDATE SET size = $3, modified_ms = $4, status = $5, error = $6, import_id = coalesce($7, source_file.import_id), attempts = $8, seen_at = now()`,
        [s.id, f.name, f.size, f.modifiedMs, status, error, importId, sameFile ? k.attempts + 1 : 1]);
    }
    if (failed || accessError) throw failed ?? accessError;                     // the good files are in; the bad one is shown and tried again
    const given = await this.pool.query<{ name: string }>("SELECT name FROM source_file WHERE source_id = $1 AND status = 'failed' ORDER BY seen_at DESC LIMIT 6", [s.id]);
    if (given.rowCount) { total.warning = "files_failed"; total.failedFiles = given.rows.slice(0, 5).map((x) => x.name); total.failedFilesMore = given.rowCount > 5; }
    else if (!total.files) total.unchanged = true;
    return total;
  }

  // ---------- database ----------

  private async withDatabase<T>(s: SourceRecord, fn: (c: SqlConnection) => Promise<T>): Promise<T> {
    const c = await this.openSql(s.config as unknown as MssqlConfig, await this.secretsOf(s));
    try { return await fn(c); } finally { await c.close().catch(() => { /* already gone */ }); }
  }

  /** Everything is fetched first and stored afterwards in one transaction, so a line that drops half way stores nothing. */
  private async readDatabase(s: SourceRecord, range: DayRange | null, who: Actor): Promise<ReadResult> {
    const cur = await this.cursor(s.id), custom = (s.config as unknown as MssqlConfig).custom, r = range ?? this.usual(s);
    const parsed = await this.withDatabase(s, (c) => readSql(c, { ...r, custom, ...(range ? {} : { marks: cur.marks }) }));
    const restarted = !range && Object.entries(cur.marks ?? {}).some(([t, m]) => !parsed.marks![t] || parsed.marks![t].max < m.max);
    const stored = await this.store(s, parsed, null, null, who, undefined, r);
    if (!range) await this.saveCursor(s.id, { marks: parsed.marks! });
    return { files: 0, ...stored, warning: restarted ? "source_restarted" : null };
  }

  // ---------- storing ----------

  private async store(s: SourceRecord, parsed: ParseResult, range: DayRange | null, file: FileFacts | null, who: Actor, also?: (p: ParsedPunch) => boolean, shown?: DayRange) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [IMPORT_LOCK]);
      const p = await this.pipeline.prepare(client, { source: s, parsed, range, file, auto: true, ...(also ? { also } : {}) });
      const found = p.punches.length;
      // Most runs find nothing new: leave no empty import behind.
      if (found === await this.pipeline.alreadyStored(client, p)) { await client.query("ROLLBACK"); return { found, added: 0, employeesCreated: 0, adjustments: 0, importId: null }; }
      if (shown) p.range = shown;
      const r = await this.pipeline.commit(client, p, { me: who, kind: "auto" });
      await client.query("COMMIT");
      return { found, added: r.counts.added, employeesCreated: r.employeesCreated, adjustments: r.adjustments, importId: r.importId as string | null };
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; }
    finally { client.release(); }
  }

  // ---------- test and preview: change nothing ----------

  private async parsedFor(s: SourceRecord, range: DayRange): Promise<{ parsed: ParseResult; file: FileFacts | null }> {
    if (s.kind === "mssql") return { parsed: await this.withDatabase(s, (c) => readSql(c, { ...range, custom: (s.config as unknown as MssqlConfig).custom })), file: null };
    if (s.kind !== "access") throw new AppError("range_not_for_folder", 409);
    const f = (await this.files(s))[0];
    if (!f) throw new AppError("no_matching_file", 422, { folder: s.config.folder, pattern: s.config.pattern });
    return { parsed: await this.withCopy(f, (copy) => this.parseCopy(s, f, copy)), file: { name: f.name, size: f.size, sha256: null } };
  }

  async preview(s: SourceRecord, range: DayRange) {
    const { parsed, file } = await this.parsedFor(s, range);
    const { sample, resignedPunching, ...r } = await this.pipeline.preview(this.pool, await this.pipeline.prepare(this.pool, { source: s, parsed, range, file, auto: true }));
    return { ...r, file: { ...r.file, rejected: [] }, resigned: resignedPunching.length };                    // names stay out of the job record
  }

  async test(s: SourceRecord) {
    if (s.kind === "mssql") return this.withDatabase(s, async (c) => {
      const tables = await sqlTables(c), custom = (s.config as unknown as MssqlConfig).custom, profile = custom ? null : sqlProfile(tables);
      const canWrite = (await c.canWrite?.()) ?? false;
      const base = { tables: tables.length, profile: profile?.id ?? null, verified: profile ? PROFILES[profile.id as keyof typeof PROFILES].verified.sql : false, canWrite };
      if (!custom && !profile) return { ...base, ready: false, choices: tables.slice(0, 400).map((t) => ({ table: `${t.schema}.${t.name}`, columns: t.columns.slice(0, 100) })) };
      return { ...base, ready: true, ...facts(await readSql(c, { from: addDays(this.today(), -7), to: addDays(this.today(), 1), custom })), days: 7 };
    });
    if (s.kind === "manual") throw new AppError("source_is_manual", 409);
    const files = (await this.files(s)).filter((f) => s.kind === "access" || SUPPORTED.test(f.name)), f = files[0];
    if (!f) return { ready: s.kind === "folder", files: 0 };
    const base = { files: files.length, newest: f.name, size: f.size, modifiedMs: f.modifiedMs };
    const parsed = await this.withCopy(f, (copy) => this.parseCopy(s, f, copy));
    return { ...base, ready: true, profile: parsed.profile, verified: parsed.profile ? PROFILES[parsed.profile].verified.access : false, ...facts(parsed) };
  }
}

function facts(p: ParseResult) {
  let first: string | null = null, last: string | null = null;
  for (const x of p.punches) { if (!first || x.at < first) first = x.at; if (!last || x.at > last) last = x.at; }
  return { punches: p.punches.length, employees: new Set(p.punches.map((x) => x.enrolled)).size, machines: p.machines.filter((m) => m.punches).length, first, last };
}

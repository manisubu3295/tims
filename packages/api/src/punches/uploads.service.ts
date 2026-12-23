import { Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { createHash, randomUUID } from "node:crypto";
import { stat, truncate, writeFile } from "node:fs/promises";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform, type Readable } from "node:stream";
import { z } from "zod";
import {
  ConnectorError, inspectIsolated, mappingProblems, parseIsolated, rowsIsolated, MAX_FILE_BYTES, MAX_LIST_ROWS,
  type InspectResult, type Mapping, type ParseResult, type ReadOptions,
} from "@tims/connectors";
import { DEFAULT_TENANT_ID } from "@tims/domain";
import { PG_POOL, UPLOAD_DIR } from "../tokens";
import { AppError, parse } from "../errors";
import type { SessionUser } from "../auth/session";
import { ImportPipeline, IMPORT_LOCK, type SourceRow } from "./pipeline";
import { RangeChoice, TimesheetService } from "../timesheet/timesheet.service";

type Q = Pick<PoolClient, "query">;

const MappingSchema = z.object({
  hasHeader: z.boolean(),
  enrolled: z.number().int().min(0).max(500),
  datetime: z.number().int().min(0).max(500).nullable(),
  date: z.number().int().min(0).max(500).nullable(),
  time: z.number().int().min(0).max(500).nullable(),
  code: z.number().int().min(0).max(500).nullable(),
  name: z.number().int().min(0).max(500).nullable(),
  machine: z.number().int().min(0).max(500).nullable(),
  direction: z.number().int().min(0).max(500).nullable(),
  dateOrder: z.enum(["DMY", "MDY", "YMD"]),
});
export const ReadBody = z.object({
  sourceId: z.uuid(),
  password: z.string().max(200).optional(),
  container: z.string().max(200).optional(),
  hasHeader: z.boolean().optional(),
  mapping: MappingSchema.optional(),
});
const Choice = z.union([
  z.object({ machineId: z.uuid() }).strict(),
  z.object({ newName: z.string().trim().min(1).max(80) }).strict(),
  z.object({ ignore: z.literal(true) }).strict(),
]);
export const PrepareBody = ReadBody.extend({
  machines: z.record(z.string().max(200), Choice).default({}),
  range: RangeChoice,
});
type ReadBodyT = z.infer<typeof ReadBody>;

interface UploadRow { id: string; file_name: string; file_size: string; file_sha256: string; stored_name: string; imported_at: Date | null; created_by: string | null }
/** One parse result per upload and options, kept briefly so preview and import do not read the file twice. */
class ParseCache {
  private m = new Map<string, { at: number; v: ParseResult }>();
  get(k: string) { const e = this.m.get(k); if (e && Date.now() - e.at < 15 * 60_000) return e.v; this.m.delete(k); return undefined; }
  set(k: string, v: ParseResult) {
    this.m.set(k, { at: Date.now(), v });
    while (this.m.size > 3) this.m.delete(this.m.keys().next().value!);
  }
  drop(prefix: string) { for (const k of [...this.m.keys()]) if (k.startsWith(prefix)) this.m.delete(k); }
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** The layout of a file, for remembering its column match. */
export const layoutSignature = (i: Extract<InspectResult, { profile: null }>) =>
  sha(`${i.format}|${i.container ?? ""}|${i.hasHeader}|${i.columns.map((c) => c.toLowerCase()).join("\u0001")}`);

function connectorToApp(e: unknown): never {
  if (e instanceof ConnectorError) throw new AppError(e.code, 422, e.details);
  throw e;
}

@Injectable()
export class UploadsService {
  private cache = new ParseCache();
  private readonly pipeline: ImportPipeline;
  /** layout signature seen at inspect, per upload and sheet/table, for remembering the column match */
  private signatures = new Map<string, string>();
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(UPLOAD_DIR) private readonly dir: string,
              @Inject(TimesheetService) private readonly timesheet: TimesheetService) {
    mkdirSync(dir, { recursive: true });
    this.pipeline = new ImportPipeline(timesheet);
  }

  // ---------- storing ----------

  /** Stream the body to disk with a size limit and a checksum. Nothing is parsed in the API process. */
  async store(me: SessionUser, body: Readable, fileNameRaw: string): Promise<UploadRow> {
    const fileName = fileNameRaw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 200) || "file";
    const r = await this.pool.query<{ id: string }>("SELECT gen_random_uuid() id");
    const id = r.rows[0]!.id;
    const part = join(this.dir, `${id}.part`);
    const hash = createHash("sha256");
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _e, cb) {
        size += chunk.length;
        if (size > MAX_FILE_BYTES) return cb(new AppError("file_too_large", 413, { maxMb: MAX_FILE_BYTES / 1048576 }));
        hash.update(chunk); cb(null, chunk);
      },
    });
    try { await pipeline(body, meter, createWriteStream(part)); }
    catch (e) { rmSync(part, { force: true }); throw e instanceof AppError ? e : new AppError("upload_interrupted", 400); }
    if (size === 0) { rmSync(part, { force: true }); throw new AppError("empty_file", 422); }
    renameSync(part, join(this.dir, id));
    const ins = await this.pool.query<UploadRow>(
      `INSERT INTO upload (id, tenant_id, created_by, file_name, file_size, file_sha256, stored_name)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $1::text) RETURNING *`,
      [id, DEFAULT_TENANT_ID, me.id, fileName, size, hash.digest("hex")]);
    return ins.rows[0]!;
  }

  /** Large files arrive in parts: some connections in front of TIMS refuse one large request. */
  private receiving = new Map<string, { by: string; busy: boolean; at: number }>();

  async begin(me: SessionUser): Promise<{ id: string }> {
    const id = randomUUID();
    await writeFile(join(this.dir, `${id}.part`), "");
    this.receiving.set(id, { by: me.id, busy: false, at: Date.now() });
    return { id };
  }

  private incoming(me: SessionUser, id: string) {
    const r = this.receiving.get(id);
    if (!r || r.by !== me.id) throw new AppError("upload_expired", 410);
    if (r.busy) throw new AppError("upload_interrupted", 409);
    return r;
  }

  /** Writes one part at its place. Sending the same part again is safe: whatever follows its start is written anew. */
  async part(me: SessionUser, id: string, offset: number, body: Readable): Promise<{ received: number }> {
    const r = this.incoming(me, id), file = join(this.dir, `${id}.part`);
    r.busy = true; r.at = Date.now();
    try {
      const have = (await stat(file)).size;
      if (offset > have) throw new AppError("upload_interrupted", 409, { received: have });
      await truncate(file, offset);
      let size = offset;
      const meter = new Transform({
        transform(chunk: Buffer, _e, cb) {
          size += chunk.length;
          cb(size > MAX_FILE_BYTES ? new AppError("file_too_large", 413, { maxMb: MAX_FILE_BYTES / 1048576 }) : null, chunk);
        },
      });
      await pipeline(body, meter, createWriteStream(file, { flags: "r+", start: offset }));
      return { received: size };
    } catch (e) {
      if (e instanceof AppError && e.code === "file_too_large") { this.receiving.delete(id); rmSync(file, { force: true }); }
      throw e instanceof AppError ? e : new AppError("upload_interrupted", 400);
    } finally { r.busy = false; }
  }

  /** All parts are here: check the size, then treat it as any uploaded file. */
  async finish(me: SessionUser, id: string, size: number, fileName: string): Promise<UploadRow> {
    const r = this.incoming(me, id), file = join(this.dir, `${id}.part`);
    r.busy = true;
    try {
      const have = (await stat(file)).size;
      if (have !== size) throw new AppError("upload_interrupted", 409, { received: have });
      const u = await this.store(me, createReadStream(file), fileName);
      this.receiving.delete(id); rmSync(file, { force: true, maxRetries: 5, retryDelay: 100 });
      return u;
    } finally { r.busy = false; }
  }

  private async upload(q: Q, me: SessionUser, id: string, lock = false): Promise<UploadRow> {
    const r = await q.query<UploadRow>(`SELECT * FROM upload WHERE id = $1 AND tenant_id = $2 ${lock ? "FOR UPDATE" : ""}`, [id, DEFAULT_TENANT_ID]);
    const u = r.rows[0];
    if (!u || (u.created_by !== me.id && me.role !== "admin")) throw new AppError("not_found", 404);
    if (u.imported_at) throw new AppError("upload_already_imported", 409);
    if (!existsSync(join(this.dir, u.stored_name))) throw new AppError("upload_expired", 410);
    return u;
  }

  /** A stored file as plain rows (an employee list). */
  async table(me: SessionUser, id: string, container?: string) {
    const u = await this.upload(this.pool, me, id);
    const t = await rowsIsolated(join(this.dir, u.stored_name), u.file_name, container ? { container } : {}).catch(connectorToApp);
    if (t.rows.length > MAX_LIST_ROWS) throw new AppError("list_too_long", 422, { max: MAX_LIST_ROWS });
    return t;
  }

  private async source(q: Q, id: string): Promise<SourceRow> {
    const r = await q.query<SourceRow>("SELECT id, name, no FROM source WHERE id = $1 AND tenant_id = $2", [id, DEFAULT_TENANT_ID]);
    if (!r.rows[0]) throw new AppError("source_not_found", 404);
    return r.rows[0];
  }

  async discard(me: SessionUser, id: string) {
    const u = await this.upload(this.pool, me, id).catch((e) => { if (e instanceof AppError && e.code === "upload_expired") return null; throw e; });
    if (u) rmSync(join(this.dir, u.stored_name), { force: true });
    await this.pool.query("DELETE FROM upload WHERE id = $1 AND imported_at IS NULL", [id]);
    this.cache.drop(`${id}|`);
  }

  /** Files never imported are removed after a day. */
  async cleanup(): Promise<number> {
    const old = await this.pool.query<{ id: string; stored_name: string }>(
      "DELETE FROM upload WHERE imported_at IS NULL AND created_at < now() - interval '1 day' RETURNING id, stored_name");
    for (const u of old.rows) rmSync(join(this.dir, u.stored_name), { force: true });
    for (const [id, r] of this.receiving) if (!r.busy && Date.now() - r.at > 3_600_000) this.receiving.delete(id);
    const known = new Set((await this.pool.query<{ stored_name: string }>("SELECT stored_name FROM upload WHERE imported_at IS NULL")).rows.map((r) => r.stored_name));
    for (const f of readdirSync(this.dir)) {
      const p = join(this.dir, f);
      if (!known.has(f) && Date.now() - statSync(p).mtimeMs > 3_600_000) rmSync(p, { force: true });
    }
    return old.rowCount ?? 0;
  }

  // ---------- reading ----------

  private options(b: ReadBodyT): ReadOptions {
    return { password: b.password || undefined, container: b.container, hasHeader: b.hasHeader, mapping: b.mapping as Mapping | undefined };
  }
  private key(u: UploadRow, o: ReadOptions) {
    return `${u.id}|${o.container ?? ""}|${JSON.stringify(o.mapping ?? null)}|${o.password ? sha(o.password) : ""}`;
  }

  async inspect(me: SessionUser, id: string, body: unknown) {
    const b = parse(ReadBody, body);
    const u = await this.upload(this.pool, me, id);
    await this.source(this.pool, b.sourceId);
    const o = this.options(b);
    let i: InspectResult;
    try { i = await inspectIsolated(join(this.dir, u.stored_name), u.file_name, { ...o, mapping: undefined }); }
    catch (e) { connectorToApp(e); }
    if (i.profile !== null) {
      this.cache.set(this.key(u, { ...o, container: undefined, mapping: undefined }), i.parsed);
      return { upload: publicUpload(u), inspect: { format: i.format, profile: i.profile, tables: i.tables, summary: summarize(i.parsed) } };
    }
    this.signatures.set(`${u.id}|${b.container ?? ""}`, layoutSignature(i));
    while (this.signatures.size > 50) this.signatures.delete(this.signatures.keys().next().value!);
    let remembered = false;
    const saved = await this.pool.query<{ mapping: Mapping }>(
      "SELECT mapping FROM upload_mapping WHERE source_id = $1 AND signature = $2", [b.sourceId, layoutSignature(i)]);
    const s = saved.rows[0]?.mapping;
    if (s && mappingProblems(s, i.columns.length).length === 0) { i = { ...i, suggested: s }; remembered = true; }
    return { upload: publicUpload(u), inspect: { ...i, remembered } };
  }

  private async parsed(u: UploadRow, o: ReadOptions): Promise<ParseResult> {
    const k = this.key(u, o);
    const hit = this.cache.get(k);
    if (hit) return hit;
    let r: ParseResult;
    try { r = await parseIsolated(join(this.dir, u.stored_name), u.file_name, o); }
    catch (e) { connectorToApp(e); }
    this.cache.set(k, r);
    return r;
  }

  private async prepare(q: Q, me: SessionUser, id: string, body: unknown, lock = false) {
    const b = parse(PrepareBody, body);
    const upload = await this.upload(q, me, id, lock);
    const source = await this.source(q, b.sourceId);
    const o = this.options(b);
    if (o.mapping) {
      const probs = mappingProblems(o.mapping, 501);
      if (probs.length) throw new AppError("mapping_invalid", 422, probs);
    }
    const parsed = await this.parsed(upload, o);
    const p = await this.pipeline.prepare(q, { source, parsed, range: await this.timesheet.chosenRange(b.range), choices: b.machines,
      file: { name: upload.file_name, size: Number(upload.file_size), sha256: upload.file_sha256 } });
    return { b, upload, p };
  }

  async preview(me: SessionUser, id: string, body: unknown) {
    return this.pipeline.preview(this.pool, (await this.prepare(this.pool, me, id, body)).p);
  }

  async import(me: SessionUser, id: string, body: unknown) {
    const client = await this.pool.connect();
    let result: Awaited<ReturnType<ImportPipeline["commit"]>>, stored: string;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [IMPORT_LOCK]);
      const { b, upload, p } = await this.prepare(client, me, id, body, true);
      stored = upload.stored_name;
      result = await this.pipeline.commit(client, p, { me, kind: "upload", choices: b.machines, mapping: b.mapping as Mapping | undefined });
      await client.query("UPDATE upload SET imported_at = now(), import_id = $2 WHERE id = $1", [upload.id, result.importId]);
      const sig = this.signatures.get(`${upload.id}|${b.container ?? ""}`);
      if (b.mapping && sig) {
        await client.query(
          `INSERT INTO upload_mapping (source_id, signature, mapping, container) VALUES ($1, $2, $3, $4)
           ON CONFLICT (source_id, signature) DO UPDATE SET mapping = EXCLUDED.mapping, container = EXCLUDED.container, updated_at = now()`,
          [p.source.id, sig, JSON.stringify(b.mapping), b.container ?? null]);
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    // The source file is kept only as history (name, size, checksum); the file itself is removed.
    rmSync(join(this.dir, stored), { force: true });
    this.cache.drop(`${id}|`);
    return result;
  }
}

function publicUpload(u: UploadRow) { return { id: u.id, fileName: u.file_name, size: Number(u.file_size) }; }

function summarize(r: ParseResult) {
  let first: string | null = null, last: string | null = null;
  for (const p of r.punches) { if (!first || p.at < first) first = p.at; if (!last || p.at > last) last = p.at; }
  return { punches: r.punches.length, rowsRead: r.rowsRead, rejectedCount: r.rejectedCount, people: r.people.length, first, last,
    machines: r.machines.map((m) => ({ key: m.key, name: m.name, serial: m.serial, punches: m.punches })) };
}

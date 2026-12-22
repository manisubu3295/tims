import { Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform, type Readable } from "node:stream";
import { z } from "zod";
import {
  ConnectorError, inspectIsolated, mappingProblems, parseIsolated, MAX_FILE_BYTES,
  type InspectResult, type Mapping, type ParseResult, type ParsedMachine, type ParsedPunch, type ReadOptions,
} from "@tims/connectors";
import { canImport, coverage, inRange, isDay, periodFor, isMissingName, presetRange, punchesAfterLeaving, DEFAULT_TENANT_ID, RANGE_PRESETS, type DayRange } from "@tims/domain";
import { PG_POOL, UPLOAD_DIR } from "../tokens";
import { AppError, parse } from "../errors";
import { auditSql } from "../audit.service";
import type { SessionUser } from "../auth/session";
import { applyMatches, loadPeople, planMatches, type PersonRow } from "./relink";
import { TimesheetService } from "../timesheet/timesheet.service";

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
  range: z.object({ preset: z.enum(RANGE_PRESETS), from: z.string().optional(), to: z.string().optional() }),
});
type ReadBodyT = z.infer<typeof ReadBody>;
type PrepareBodyT = z.infer<typeof PrepareBody>;

interface UploadRow { id: string; file_name: string; file_size: string; file_sha256: string; stored_name: string; imported_at: Date | null; created_by: string | null }
interface SourceRow { id: string; name: string; no: number }

type MachineRes =
  | { kind: "existing"; how: "serial" | "linked" | "chosen"; machineId: string; name: string; ignored: boolean; ownerSourceId: string; ownerSourceName: string }
  | { kind: "new"; name: string; serial: string | null; ignored: boolean }
  | { kind: "needed" };

interface Prepared {
  upload: UploadRow; source: SourceRow; parsed: ParseResult; range: DayRange | null;
  machines: { m: ParsedMachine; res: MachineRes }[];
  /** in range, one per unique key, on machines not ignored */
  punches: ParsedPunch[];
  counts: { outside: number; duplicates: number; ignored: number };
  fileFirst: string | null; fileLast: string | null;
  /** source of each machine key whose numbers the punches use */
  ownerOf: Map<string, string>;
  people: PersonRow[];
}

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
const localToday = () => new Date().toLocaleDateString("sv-SE"); // the PC's own date, YYYY-MM-DD
const IMPORT_LOCK = 7315004010;

function connectorToApp(e: unknown): never {
  if (e instanceof ConnectorError) throw new AppError(e.code, 422, e.details);
  throw e;
}

@Injectable()
export class UploadsService {
  private cache = new ParseCache();
  /** layout signature seen at inspect, per upload and sheet/table, for remembering the column match */
  private signatures = new Map<string, string>();
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(UPLOAD_DIR) private readonly dir: string,
              @Inject(TimesheetService) private readonly timesheet: TimesheetService) {
    mkdirSync(dir, { recursive: true });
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

  private async upload(q: Q, me: SessionUser, id: string, lock = false): Promise<UploadRow> {
    const r = await q.query<UploadRow>(`SELECT * FROM upload WHERE id = $1 AND tenant_id = $2 ${lock ? "FOR UPDATE" : ""}`, [id, DEFAULT_TENANT_ID]);
    const u = r.rows[0];
    if (!u || (u.created_by !== me.id && me.role !== "admin")) throw new AppError("not_found", 404);
    if (u.imported_at) throw new AppError("upload_already_imported", 409);
    if (!existsSync(join(this.dir, u.stored_name))) throw new AppError("upload_expired", 410);
    return u;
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

  private signature(i: Extract<InspectResult, { profile: null }>) {
    return sha(`${i.format}|${i.container ?? ""}|${i.hasHeader}|${i.columns.map((c) => c.toLowerCase()).join("\u0001")}`);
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
    this.signatures.set(`${u.id}|${b.container ?? ""}`, this.signature(i));
    while (this.signatures.size > 50) this.signatures.delete(this.signatures.keys().next().value!);
    let remembered = false;
    const saved = await this.pool.query<{ mapping: Mapping }>(
      "SELECT mapping FROM upload_mapping WHERE source_id = $1 AND signature = $2", [b.sourceId, this.signature(i)]);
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

  private async range(b: PrepareBodyT): Promise<DayRange | null> {
    if (b.range.preset === "pay_period") {
      const groups = await this.timesheet.payGroups();
      return periodFor(groups.find((g) => g.isDefault) ?? groups[0]!, localToday());
    }
    if (b.range.preset !== "custom") return presetRange(b.range.preset, localToday());
    const { from, to } = b.range;
    if (!isDay(from) || !isDay(to) || from > to) throw new AppError("validation_failed", 400, [{ field: "range", problem: "invalid_range" }]);
    return { from, to };
  }

  private async resolveMachines(q: Q, source: SourceRow, machines: ParsedMachine[], choices: PrepareBodyT["machines"]) {
    const out: { m: ParsedMachine; res: MachineRes }[] = [];
    for (const m of machines) {
      if (m.punches === 0) continue;
      const choice = choices[m.key];
      const ignoreChoice = !!choice && "ignore" in choice;
      const existing = async (how: "serial" | "linked" | "chosen", where: string, arg: string) => {
        const r = await q.query<{ id: string; name: string; status: string; source_id: string; source_name: string }>(
          `SELECT m.id, m.name, m.status, m.source_id, s.name source_name FROM machine m JOIN source s ON s.id = m.source_id
            WHERE m.tenant_id = $1 AND ${where}`, [DEFAULT_TENANT_ID, arg]);
        const x = r.rows[0];
        return x ? { kind: "existing" as const, how, machineId: x.id, name: x.name, ignored: x.status === "ignored" || ignoreChoice,
          ownerSourceId: x.source_id, ownerSourceName: x.source_name } : null;
      };
      let res: MachineRes | null = null;
      if (m.serial) res = await existing("serial", "upper(m.serial) = upper($2)", m.serial)
        ?? { kind: "new", name: m.name || `Machine ${m.serial}`, serial: m.serial, ignored: ignoreChoice };
      // The user's choice beats a remembered link: files without a machine column may come from a different machine each time.
      if (!res && !choice) {
        const link = await q.query<{ machine_id: string }>("SELECT machine_id FROM machine_link WHERE source_id = $1 AND vendor_key = $2", [source.id, m.key]);
        if (link.rows[0]) res = await existing("linked", "m.id = $2", link.rows[0].machine_id);
      }
      if (!res && choice) {
        if ("machineId" in choice) {
          res = await existing("chosen", "m.id = $2", choice.machineId);
          // A machine reads its enrolled numbers from one source, so only that source's machines can be chosen.
          if (!res || res.kind !== "existing" || res.ownerSourceId !== source.id) throw new AppError("validation_failed", 400, [{ field: `machines.${m.key}`, problem: "machine_not_in_source" }]);
        } else if ("newName" in choice) res = { kind: "new", name: choice.newName, serial: null, ignored: false };
        else res = { kind: "new", name: m.name || (m.key ? `Machine ${m.key}` : "Ignored machine"), serial: null, ignored: true };
      }
      out.push({ m, res: res ?? { kind: "needed" } });
    }
    return out;
  }

  private async prepare(q: Q, me: SessionUser, id: string, body: unknown, lock = false): Promise<Prepared> {
    const b = parse(PrepareBody, body);
    const upload = await this.upload(q, me, id, lock);
    const source = await this.source(q, b.sourceId);
    const o = this.options(b);
    if (o.mapping) {
      const probs = mappingProblems(o.mapping, 501);
      if (probs.length) throw new AppError("mapping_invalid", 422, probs);
    }
    const parsed = await this.parsed(upload, o);
    const range = await this.range(b);
    const machines = await this.resolveMachines(q, source, parsed.machines, b.machines);
    const byKey = new Map(machines.map((x) => [x.m.key, x.res]));
    const ownerOf = new Map<string, string>();
    for (const [k, r] of byKey) ownerOf.set(k, r.kind === "existing" ? r.ownerSourceId : source.id);

    const seen = new Set<string>();
    const punches: ParsedPunch[] = [];
    let outside = 0, duplicates = 0, ignored = 0, fileFirst: string | null = null, fileLast: string | null = null;
    for (const p of parsed.punches) {
      if (!fileFirst || p.at < fileFirst) fileFirst = p.at;
      if (!fileLast || p.at > fileLast) fileLast = p.at;
      if (!inRange(p.at, range)) { outside++; continue; }
      const res = byKey.get(p.machineKey);
      if (res && res.kind !== "needed" && res.ignored) { ignored++; continue; }
      const k = `${p.machineKey}\u0001${p.enrolled}\u0001${p.at}`;
      if (seen.has(k)) { duplicates++; continue; }
      seen.add(k); punches.push(p);
    }
    // the source's stored person list, overlaid with this file's list
    const people = new Map((await loadPeople(q, source.id)).map((p) => [p.key, p]));
    for (const p of parsed.people) people.set(p.key, { ...p });
    return { upload, source, parsed, range, machines, punches, counts: { outside, duplicates, ignored }, fileFirst, fileLast, ownerOf, people: [...people.values()] };
  }

  /** Punches of this file already stored (same machine, number and time). */
  private async alreadyStored(q: Q, p: Prepared): Promise<number> {
    const ids = new Map<string, string>();
    for (const x of p.machines) if (x.res.kind === "existing") ids.set(x.m.key, x.res.machineId);
    const rows = p.punches.filter((x) => ids.has(x.machineKey));
    let total = 0;
    for (let i = 0; i < rows.length; i += 20_000) {
      const c = rows.slice(i, i + 20_000);
      const r = await q.query<{ n: string }>(
        `SELECT count(*) n FROM unnest($1::uuid[], $2::text[], $3::timestamp[]) t(m, e, a)
           JOIN raw_punch r ON r.machine_id = t.m AND r.enrolled = t.e AND r.punch_at = t.a`,
        [c.map((x) => ids.get(x.machineKey)), c.map((x) => x.enrolled), c.map((x) => x.at)]);
      total += Number(r.rows[0]!.n);
    }
    return total;
  }

  private resigned(p: Prepared) {
    const last = new Map<string, string>();
    for (const x of p.punches) if ((p.ownerOf.get(x.machineKey) ?? p.source.id) === p.source.id) {
      const d = x.at.slice(0, 10); if ((last.get(x.enrolled) ?? "") < d) last.set(x.enrolled, d);
    }
    return p.people.filter((x) => punchesAfterLeaving(x.status, x.leftOn, last.get(x.deviceCode) ?? null))
      .map((x) => ({ enrolled: x.deviceCode, code: x.code, name: x.name, leftOn: x.leftOn, lastPunch: last.get(x.deviceCode)! }))
      .sort((a, b) => a.enrolled.localeCompare(b.enrolled, "en", { numeric: true }));
  }

  private enrolledBySource(p: Prepared): Map<string, Set<string>> {
    const m = new Map<string, Set<string>>([[p.source.id, new Set(p.people.map((x) => x.deviceCode))]]);
    for (const x of p.punches) {
      const s = p.ownerOf.get(x.machineKey) ?? p.source.id;
      if (!m.has(s)) m.set(s, new Set());
      m.get(s)!.add(x.enrolled);
    }
    return m;
  }

  async preview(me: SessionUser, id: string, body: unknown) {
    const p = await this.prepare(this.pool, me, id, body);
    const existing = await this.alreadyStored(this.pool, p);
    const plan = await planMatches(this.pool, p.source.id, p.people, this.enrolledBySource(p).get(p.source.id)!);
    const people = new Map(p.people.map((x) => [x.deviceCode, x]));
    const machineName = new Map(p.machines.map((x) => [x.m.key, x.res.kind === "needed" ? null : x.res.name]));
    const sample = [...p.punches].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).slice(0, 50)
      .map((x) => {
        const who = people.get(x.enrolled);
        // a person in the file with an empty name (or only the code) is "no name", not "not matched"
        return { at: x.at, enrolled: x.enrolled, inFile: !!who, code: who?.code ?? null,
          name: who && !isMissingName(who.name, who.code ?? "", x.enrolled) ? who.name : null, machine: machineName.get(x.machineKey) ?? null, direction: x.direction };
      });
    const cov = coverage(p.range, p.fileFirst?.slice(0, 10) ?? null, p.fileLast?.slice(0, 10) ?? null);
    return {
      source: { id: p.source.id, name: p.source.name },
      file: { name: p.upload.file_name, first: p.fileFirst, last: p.fileLast, rowsRead: p.parsed.rowsRead, punches: p.parsed.punches.length,
        rejectedCount: p.parsed.rejectedCount, rejected: p.parsed.rejected.slice(0, 20), profile: p.parsed.profile, format: p.parsed.format },
      range: p.range, coverage: cov,
      machines: p.machines.map(({ m, res }) => ({ key: m.key, name: m.name, serial: m.serial, punches: m.punches, first: m.first, last: m.last,
        resolution: res.kind === "existing"
          ? { kind: res.how, machineId: res.machineId, machineName: res.name, ignored: res.ignored, otherSource: res.ownerSourceId !== p.source.id ? res.ownerSourceName : null }
          : res.kind === "new" ? { kind: "new", machineName: res.name, ignored: res.ignored } : { kind: "needed" } })),
      needsMachineChoice: p.machines.some((x) => x.res.kind === "needed"),
      counts: { inRange: p.punches.length, new: p.punches.length - existing, alreadyStored: existing, ...p.counts,
        employees: new Set(p.punches.map((x) => `${p.ownerOf.get(x.machineKey)}|${x.enrolled}`)).size },
      matching: plan.counts,
      resignedPunching: this.resigned(p).slice(0, 50),
      sample,
    };
  }

  async import(me: SessionUser, id: string, body: unknown) {
    if (!canImport().allowed) throw new AppError("licence_import_blocked", 403);
    const t0 = Date.now();
    const client = await this.pool.connect();
    let result: Record<string, unknown>;
    let upload: UploadRow;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [IMPORT_LOCK]);
      const p = await this.prepare(client, me, id, body, true);
      upload = p.upload;
      if (p.machines.some((x) => x.res.kind === "needed")) throw new AppError("machine_choice_needed", 422, p.machines.filter((x) => x.res.kind === "needed").map((x) => x.m.key));
      const b = parse(PrepareBody, body);

      // machines
      const machineId = new Map<string, string>();
      for (const { m, res } of p.machines) {
        if (res.kind === "existing") {
          machineId.set(m.key, res.machineId);
          await client.query(
            `INSERT INTO machine_link (source_id, vendor_key, machine_id) VALUES ($1, $2, $3)
             ON CONFLICT (source_id, vendor_key) DO UPDATE SET machine_id = EXCLUDED.machine_id`, [p.source.id, m.key, res.machineId]);
          if (res.how === "chosen" && b.machines[m.key] && "ignore" in b.machines[m.key]!) await client.query("UPDATE machine SET status = 'ignored' WHERE id = $1", [res.machineId]);
        } else if (res.kind === "new") {
          const r = await client.query<{ id: string }>(
            "INSERT INTO machine (tenant_id, source_id, name, serial, status) VALUES ($1, $2, $3, $4, $5) RETURNING id",
            [DEFAULT_TENANT_ID, p.source.id, res.name.slice(0, 80), res.serial, res.ignored ? "ignored" : "included"]);
          machineId.set(m.key, r.rows[0]!.id);
          await client.query("INSERT INTO machine_link (source_id, vendor_key, machine_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [p.source.id, m.key, r.rows[0]!.id]);
        }
      }

      const batch = await client.query<{ id: string }>(
        `INSERT INTO import_batch (tenant_id, source_id, kind, file_name, file_size, file_sha256, format, profile, mapping, range_from, range_to, created_by)
         VALUES ($1, $2, 'upload', $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [DEFAULT_TENANT_ID, p.source.id, p.upload.file_name, p.upload.file_size, p.upload.file_sha256, p.parsed.format, p.parsed.profile,
         b.mapping ? JSON.stringify(b.mapping) : null, p.range?.from ?? null, p.range?.to ?? null, me.id]);
      const importId = batch.rows[0]!.id;

      // the source's person list (allow-listed fields only)
      const fp = p.parsed.people;
      for (let i = 0; i < fp.length; i += 5000) {
        const c = fp.slice(i, i + 5000);
        await client.query(
          `INSERT INTO source_person (source_id, key, code, device_code, name, status, department, joined_on, left_on)
           SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::date[], $9::date[])
           ON CONFLICT (source_id, key) DO UPDATE SET code = COALESCE(EXCLUDED.code, source_person.code), device_code = EXCLUDED.device_code,
             name = COALESCE(EXCLUDED.name, source_person.name), status = COALESCE(EXCLUDED.status, source_person.status),
             department = COALESCE(EXCLUDED.department, source_person.department), joined_on = COALESCE(EXCLUDED.joined_on, source_person.joined_on),
             left_on = COALESCE(EXCLUDED.left_on, source_person.left_on), seen_at = now()`,
          [p.source.id, c.map((x) => x.key), c.map((x) => x.code), c.map((x) => x.deviceCode), c.map((x) => x.name?.slice(0, 120) ?? null),
           c.map((x) => x.status), c.map((x) => x.department), c.map((x) => x.joinedOn), c.map((x) => x.leftOn)]);
      }

      // punches: only ever added; the unique key makes a repeat import add nothing
      let added = 0, first: string | null = null, last: string | null = null;
      for (let i = 0; i < p.punches.length; i += 20_000) {
        const c = p.punches.slice(i, i + 20_000);
        for (const x of c) { if (!first || x.at < first) first = x.at; if (!last || x.at > last) last = x.at; }
        const r = await client.query(
          `INSERT INTO raw_punch (machine_id, enrolled, punch_at, direction, import_id)
           SELECT m, e, a, d, $5 FROM unnest($1::uuid[], $2::text[], $3::timestamp[], $4::text[]) t(m, e, a, d)
           ON CONFLICT (machine_id, enrolled, punch_at) DO NOTHING`,
          [c.map((x) => machineId.get(x.machineKey)), c.map((x) => x.enrolled), c.map((x) => x.at), c.map((x) => x.direction?.slice(0, 20) ?? null), importId]);
        added += r.rowCount ?? 0;
      }

      // the vendor's own day results: for the comparison report only
      const vd = (p.parsed.vendorDays ?? []).filter((v) => inRange(v.day, p.range));
      for (let i = 0; i < vd.length; i += 10_000) {
        const c = vd.slice(i, i + 10_000);
        await client.query(
          `INSERT INTO vendor_day (source_id, enrolled, day, first_in, last_out, status, import_id)
           SELECT $1, e, d, i, o, s, $2 FROM unnest($3::text[], $4::date[], $5::timestamp[], $6::timestamp[], $7::text[]) t(e, d, i, o, s)
           ON CONFLICT (source_id, enrolled, day) DO UPDATE SET first_in = EXCLUDED.first_in, last_out = EXCLUDED.last_out, status = EXCLUDED.status, import_id = EXCLUDED.import_id`,
          [p.source.id, importId, c.map((x) => x.deviceCode), c.map((x) => x.day), c.map((x) => x.firstIn), c.map((x) => x.lastOut), c.map((x) => x.status)]);
      }

      // enrolled numbers and employees
      let created = 0;
      const matching = { linked: 0, create: 0, suggested: 0, unmatched: 0, ambiguous: 0 };
      for (const [sourceId, nums] of this.enrolledBySource(p)) {
        await client.query(
          "INSERT INTO enrolment (source_id, enrolled, state) SELECT $1, e, 'unmatched' FROM unnest($2::text[]) e ON CONFLICT DO NOTHING",
          [sourceId, [...nums]]);
        const open = await client.query<{ enrolled: string }>("SELECT enrolled FROM enrolment WHERE source_id = $1 AND state <> 'linked'", [sourceId]);
        const people = await loadPeople(client, sourceId);
        const plan = await planMatches(client, sourceId, people, open.rows.map((r) => r.enrolled));
        created += await applyMatches(client, sourceId, plan, people);
        if (sourceId === p.source.id) Object.assign(matching, plan.counts);
      }
      const states = await client.query<{ state: string; n: string }>("SELECT state, count(*) n FROM enrolment WHERE source_id = $1 GROUP BY state", [p.source.id]);
      const enrolments = Object.fromEntries(states.rows.map((r) => [r.state, Number(r.n)]));

      const resigned = this.resigned(p).length;

      // machines' data now known complete up to their newest punch; punches for locked periods become adjustments
      await this.timesheet.advanceComplete(client, importId);
      const span = (await client.query(
        `SELECT to_char(min(punch_at), 'YYYY-MM-DD HH24:MI:SS') a, to_char(max(punch_at), 'YYYY-MM-DD HH24:MI:SS') b FROM raw_punch WHERE import_id = $1`,
        [importId])).rows[0];
      const adjustments = span.a ? await this.timesheet.adjustLocked(client, span.a, span.b) : 0;
      await client.query(
        `UPDATE import_batch SET rows_read = $2, rows_rejected = $3, punches_in_range = $4, punches_new = $5, punches_existing = $6,
           punches_ignored = $7, employees_created = $8, rejected_sample = $9, first_punch = $10, last_punch = $11, finished_at = now() WHERE id = $1`,
        [importId, p.parsed.rowsRead, p.parsed.rejectedCount, p.punches.length, added, p.punches.length - added, p.counts.ignored, created,
         JSON.stringify(p.parsed.rejected.slice(0, 20)), first, last]);
      await client.query("UPDATE upload SET imported_at = now(), import_id = $2 WHERE id = $1", [p.upload.id, importId]);
      const sig = this.signatures.get(`${p.upload.id}|${b.container ?? ""}`);
      if (b.mapping && sig) {
        await client.query(
          `INSERT INTO upload_mapping (source_id, signature, mapping, container) VALUES ($1, $2, $3, $4)
           ON CONFLICT (source_id, signature) DO UPDATE SET mapping = EXCLUDED.mapping, container = EXCLUDED.container, updated_at = now()`,
          [p.source.id, sig, JSON.stringify(b.mapping), b.container ?? null]);
      }
      await auditSql(client, "import.completed", me, { type: "import", id: importId }, {
        format: p.parsed.format, profile: p.parsed.profile, inRange: p.punches.length, added, existing: p.punches.length - added,
        rejected: p.parsed.rejectedCount, employeesCreated: created, adjustments, ms: Date.now() - t0,
      });
      await client.query("COMMIT");
      result = {
        importId, counts: { inRange: p.punches.length, added, alreadyStored: p.punches.length - added, ignored: p.counts.ignored,
          outside: p.counts.outside, duplicates: p.counts.duplicates, rejected: p.parsed.rejectedCount },
        employeesCreated: created, matching, enrolments, resignedPunching: resigned, first, last, adjustments, seconds: (Date.now() - t0) / 1000,
      };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    // The source file is kept only as history (name, size, checksum); the file itself is removed.
    rmSync(join(this.dir, upload!.stored_name), { force: true });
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

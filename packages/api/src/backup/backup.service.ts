import { Inject, Injectable } from "@nestjs/common";
import type { Pool } from "pg";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { copyFile, open, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createPool, dpapi, type DbConfig } from "@tims/db";
import { ConnectorError } from "@tims/connectors";
import { AppError } from "../errors";
import { auditSql, type Actor } from "../audit.service";
import { PG_POOL } from "../tokens";
import { connectShare, shareOf } from "../reader/share";
import { checkSeal, decryptTo, deriveKey, keyFits, readHeader, writeBackup, type BackupKind } from "./file";
import { dropFresh, dropPrevious, dump, loadBeside, readThrough, swap, type DbTools } from "./database";

export const BACKUP = Symbol("BACKUP");
export interface BackupOptions { tools: DbTools; dir: string; version: string; now?: () => Date }

const EXT = ".timsbackup", KEEP = 14, DAY = 86_400_000;
export const COPY_WARN_DAYS = 7, OLD_WARN_DAYS = 3;

/** Kept in a file, not in the database: these belong to this PC and must survive a restore. */
interface Settings {
  hour: number;
  key: string; salt: string;                                   // the key made from the password, locked to this PC
  second: { path: string; user: string | null; secret: string | null } | null;
}
interface State {
  since: string;                                               // when this PC first ran TIMS with backups in it
  lastOk?: string; lastFile?: string; lastTry?: string; error?: string | null;
  lastCopy?: string; copiedFile?: string; copyTry?: string; copyError?: string | null;
  restoredAt?: string;
}
export interface BackupFile { name: string; at: string; kind: BackupKind; size: number; version: string }
export type RestoreStep = "checking" | "saving_current" | "loading" | "switching";
export interface RestoreState { state: "idle" | "running" | "done" | "failed"; step: RestoreStep | null; code: string | null }
export type BackupWarning = "not_set" | "failed" | "old" | "no_copy" | "copy_failed";

const read = <T>(f: string): T | null => { try { return JSON.parse(readFileSync(f, "utf8")) as T; } catch { return null; } };
const save = (f: string, v: unknown) => { writeFileSync(`${f}.new`, JSON.stringify(v, null, 2), { flush: true }); renameSync(`${f}.new`, f); };
const code = (e: unknown): string => {
  if (e instanceof AppError || e instanceof ConnectorError) return e.code;
  const c = (e as { code?: string }).code ?? "";
  if (c === "ENOSPC") return "disk_full";
  if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ENETUNREACH", "EHOSTUNREACH", "UNKNOWN", "EBUSY", "EIO"].includes(c)) return "folder_unreachable";
  return "backup_failed";
};

/** Nightly encrypted backups with a check that each opens, a second copy elsewhere, and restore with the old data kept until it worked. */
@Injectable()
export class BackupService {
  private readonly files: string; private readonly incoming: string;
  private readonly settingsFile: string; private readonly stateFile: string;
  private job: Promise<unknown> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private restoring: RestoreState = { state: "idle", step: null, code: null };

  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(BACKUP) private readonly o: BackupOptions) {
    this.files = join(o.dir, "files"); this.incoming = join(o.dir, "incoming");
    mkdirSync(this.files, { recursive: true }); mkdirSync(this.incoming, { recursive: true });
    this.settingsFile = join(o.dir, "settings.json"); this.stateFile = join(o.dir, "state.json");
    if (!existsSync(this.stateFile)) save(this.stateFile, { since: this.now().toISOString() });
  }
  private now() { return this.o.now?.() ?? new Date(); }
  private settings() { return read<Settings>(this.settingsFile); }
  private state(): State { return read<State>(this.stateFile) ?? { since: this.now().toISOString() }; }
  private note(s: Partial<State>) { save(this.stateFile, { ...this.state(), ...s }); }

  // ---------- what the screens show ----------

  async overview() {
    const s = this.settings(), t = this.state();
    return {
      ready: s !== null, hour: s?.hour ?? 20, folder: this.files, keep: KEEP, busy: this.job !== null,
      second: s?.second ? { path: s.second.path, user: s.second.user, hasPassword: s.second.secret !== null } : null,
      lastOk: t.lastOk ?? null, error: t.error ?? null, lastCopy: t.lastCopy ?? null, copyError: t.copyError ?? null,
      warnings: this.warnings(), files: await this.list(),
    };
  }

  warnings(): BackupWarning[] {
    const s = this.settings(), t = this.state(), age = (iso?: string) => this.now().getTime() - new Date(iso ?? t.since).getTime();
    if (!s) return ["not_set"];
    const w: BackupWarning[] = [];
    if (t.error) w.push("failed"); else if (age(t.lastOk) > OLD_WARN_DAYS * DAY) w.push("old");
    if (age(t.lastCopy) > COPY_WARN_DAYS * DAY) w.push(s.second && t.copyError ? "copy_failed" : "no_copy");
    return w;
  }

  private async list(): Promise<BackupFile[]> {
    const out: BackupFile[] = [];
    for (const name of await readdir(this.files)) {
      if (!name.endsWith(EXT)) continue;
      try { const { header: h, size } = await readHeader(join(this.files, name)); out.push({ name, at: h.created, kind: h.kind, size, version: h.version }); }
      catch { /* not a whole backup: never offered for restore */ }
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }

  // ---------- setting up ----------

  async configure(b: { hour: number; password?: string | undefined; second: { path: string; user?: string | null | undefined; password?: string | undefined } | null }, who: Actor) {
    const cur = this.settings();
    let key = cur?.key, salt = cur?.salt;
    if (b.password) {
      const s = randomBytes(16);
      key = await dpapi("protect", (await deriveKey(b.password, s)).toString("base64")); salt = s.toString("base64");
    }
    if (!key || !salt) throw new AppError("validation_failed", 400, [{ field: "password", problem: "required" }]);
    let second: Settings["second"] = null;
    if (b.second) {
      const path = b.second.path.trim(), user = b.second.user?.trim() || null;
      if (!isAbsolute(path) || !/^([a-z]:\\|\\\\[^\\]+\\[^\\]+)/i.test(path)) throw new AppError("folder_not_full", 400, [{ field: "second.path", problem: "folder_not_full" }]);
      // a stored password goes only to the share it was typed for
      const same = cur?.second && shareOf(cur.second.path)?.toLowerCase() === shareOf(path)?.toLowerCase() && cur.second.user === user;
      const secret = !user ? null : b.second.password ? await dpapi("protect", b.second.password) : same ? cur!.second!.secret : null;
      if (user && !secret) throw new AppError("validation_failed", 400, [{ field: "second.password", problem: "required" }]);
      second = { path, user, secret };
      await this.reachSecond(second);
    }
    save(this.settingsFile, { hour: b.hour, key, salt, second } satisfies Settings);
    this.note({ copyError: null, copiedFile: undefined });
    await auditSql(this.pool, "backup.settings_changed", who, null, { hour: b.hour, secondCopy: second !== null, newPassword: !!b.password });
  }

  /** Signs in if needed, then writes and removes a small file: the only honest test that copies can be stored there. */
  private async reachSecond(s: NonNullable<Settings["second"]>) {
    const share = shareOf(s.path);
    if (share && s.user && s.secret) await connectShare(share, s.user, await dpapi("unprotect", s.secret).catch(() => { throw new AppError("login_needed_again", 409); }));
    try {
      const there = await stat(s.path);
      if (!there.isDirectory()) throw new AppError("folder_unreachable", 400);
      if (there.dev === (await stat(this.files)).dev) throw new AppError("same_disk", 400);
      const probe = join(s.path, `.tims-${randomBytes(4).toString("hex")}`);
      const f = await open(probe, "wx"); await f.close(); await rm(probe, { force: true });
    } catch (e) { throw e instanceof AppError ? e : new AppError("folder_unreachable", 400, { reason: (e as { code?: string }).code }); }
  }

  // ---------- making a backup ----------

  private only<T>(work: () => Promise<T>): Promise<T> {
    if (this.job) throw new AppError("backup_busy", 409);
    const p = work().finally(() => { this.job = null; });
    this.job = p.catch(() => {});
    return p;
  }

  private async storedKey(s: Settings): Promise<Buffer> {
    try { return Buffer.from(await dpapi("unprotect", s.key), "base64"); } catch { throw new AppError("backup_password_again", 409); }
  }

  run(kind: BackupKind, who: Actor) { return this.only(() => this.make(kind, who)); }

  private async make(kind: BackupKind, who: Actor): Promise<string> {
    const s = this.settings();
    if (!s) throw new AppError("backup_not_set", 409);
    const at = this.now();
    this.note({ lastTry: at.toISOString() });
    try {
      const key = await this.storedKey(s);
      const need = Number((await this.pool.query<{ n: string }>("SELECT pg_database_size(current_database()) n")).rows[0]!.n);
      const disk = await statfs(this.files);
      if (disk.bavail * disk.bsize < need + 200 * 1024 * 1024) throw new AppError("disk_full", 507);
      const two = (n: number) => String(n).padStart(2, "0");
      const stamp = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}_${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
      const name = `TIMS_${stamp}_${kind}${EXT}`, file = join(this.files, name), draft = `${file}.unchecked`;
      try {
        const d = dump(this.o.tools);
        await Promise.all([writeBackup(draft, d.out, key, Buffer.from(s.salt, "base64"), { created: at, version: this.o.version, kind }), d.done]);
        await checkSeal(draft, key);
        await readThrough(this.o.tools, (to) => decryptTo(draft, key, to));
        await rename(draft, file);                             // only a backup that opened gets its final name
      } finally { await rm(draft, { force: true }); }
      this.note({ lastOk: at.toISOString(), lastFile: name, error: null });
      await this.prune(this.files);
      await auditSql(this.pool, "backup.made", who, null, { file: name, kind });
      await this.copyAway();
      return name;
    } catch (e) {
      if (!(e instanceof AppError)) console.error("[backup]", (e as Error).message);
      this.note({ error: code(e) });
      throw e instanceof AppError ? e : new AppError(code(e), 500);
    }
  }

  /** The last 14 nightly ones, and separately the last 14 others, so many manual backups never push out the nightly ones. */
  private async prune(dir: string) {
    const mine = (await readdir(dir)).filter((n) => /^TIMS_\d{4}-\d{2}-\d{2}_\d{6}_(nightly|manual|before_restore)\.timsbackup$/.test(n)).sort().reverse();
    for (const g of [mine.filter((n) => n.includes("_nightly")), mine.filter((n) => !n.includes("_nightly"))])
      for (const n of g.slice(KEEP)) await rm(join(dir, n), { force: true });
  }

  /** Copies the newest backup to the second place and compares sizes. A missing USB stick is noted, not an error of the backup itself. */
  private async copyAway() {
    const s = this.settings(), t = this.state();
    if (!s?.second || !t.lastFile || t.copiedFile === t.lastFile) return;
    this.note({ copyTry: this.now().toISOString() });
    try {
      await this.reachSecond(s.second);
      const from = join(this.files, t.lastFile), to = join(s.second.path, t.lastFile), part = `${to}.part`;
      try {
        await copyFile(from, part);
        const f = await open(part, "r+"); try { await f.sync(); } finally { await f.close(); }
        await checkSeal(part, await this.storedKey(s));        // reads the copy back
        await rename(part, to);
      } finally { await rm(part, { force: true }).catch(() => {}); }
      this.note({ lastCopy: this.now().toISOString(), copiedFile: t.lastFile, copyError: null });
      await this.prune(s.second.path);
    } catch (e) { this.note({ copyError: code(e) }); }
  }

  // ---------- the clock ----------

  /** The latest time a nightly backup should have run. A PC that was off then catches up when it is next on. */
  static lastDue(now: Date, hour: number): Date {
    const d = new Date(now); d.setHours(hour, 0, 0, 0);
    if (d > now) d.setDate(d.getDate() - 1);
    return d;
  }

  async tick() {
    const s = this.settings(), t = this.state(), now = this.now();
    if (!s || this.job) return;
    const ago = (iso?: string) => (iso ? now.getTime() - new Date(iso).getTime() : Infinity);
    const due = !t.lastOk || new Date(t.lastOk) < BackupService.lastDue(now, s.hour);
    if (due && (!t.error || ago(t.lastTry) > 3_600_000)) await this.run("nightly", { id: null, username: null }).catch(() => {});
    else if (s.second && t.lastFile && t.copiedFile !== t.lastFile && ago(t.copyTry) > 900_000) await this.only(() => this.copyAway()).catch(() => {});
    if (t.restoredAt && ago(t.restoredAt) > 7 * DAY) { await dropPrevious(this.o.tools).catch(() => {}); this.note({ restoredAt: undefined }); }
  }
  start() {
    const loop = async () => { await this.tick().catch((e) => console.error("[backup]", (e as Error).message)); this.timer = setTimeout(loop, 60_000); };
    this.timer = setTimeout(loop, 120_000);                    // not while the PC is still starting
  }
  async stop() { if (this.timer) clearTimeout(this.timer); await this.idle(); }
  async idle() { while (this.job) await this.job; }

  // ---------- restoring ----------

  /** A backup file from a USB stick or another PC, stored until it is restored. One at a time. */
  async receive(body: Readable): Promise<BackupFile> {
    if (this.job) throw new AppError("backup_busy", 409);
    for (const f of await readdir(this.incoming)) await rm(join(this.incoming, f), { force: true });
    const name = `${randomBytes(8).toString("hex")}${EXT}`, file = join(this.incoming, name);
    try { await pipeline(body, createWriteStream(file)); }
    catch (e) { await rm(file, { force: true }); throw new AppError(code(e) === "disk_full" ? "disk_full" : "upload_interrupted", 400); }
    try { const { header: h, size } = await readHeader(file); return { name, at: h.created, kind: h.kind, size, version: h.version }; }
    catch (e) { await rm(file, { force: true }); throw e; }
  }

  restoreState(): RestoreState { return this.restoring; }

  /** Starts the restore and returns once the password is known to fit; the rest is followed with `restoreState`. */
  async restore(name: string, password: string | undefined, who: Actor): Promise<void> {
    if (basename(name) !== name || !name.endsWith(EXT)) throw new AppError("not_found", 404);
    const file = [join(this.files, name), join(this.incoming, name)].map((f) => resolve(f)).find((f) => existsSync(f));
    if (!file) throw new AppError("not_found", 404);
    const { header } = await readHeader(file), s = this.settings();
    let key: Buffer;
    if (password) key = await deriveKey(password, Buffer.from(header.salt, "base64"), header.kdf);
    else if (s && s.salt === header.salt) key = await this.storedKey(s);
    else throw new AppError("backup_password_needed", 400);
    if (!keyFits(key, header)) throw new AppError("backup_wrong_password", 400);
    void this.only(async () => {
      const step = (x: RestoreStep) => { this.restoring = { state: "running", step: x, code: null }; };
      try {
        step("checking");
        await checkSeal(file, key);
        // the data being replaced can be brought back in the same way
        const inUse = Number((await this.pool.query<{ n: string }>("SELECT count(*) n FROM app_user")).rows[0]!.n) > 0;
        if (inUse && s) { step("saving_current"); await this.make("before_restore", who); }
        step("loading");
        const fresh = await loadBeside(this.o.tools, (to) => decryptTo(file, key, to));
        await this.adjust(fresh, header.created, who);
        step("switching");
        await swap(this.o.tools);
        this.note({ restoredAt: this.now().toISOString() });
        await rm(join(this.incoming, name), { force: true });
        this.restoring = { state: "done", step: null, code: null };
      } catch (e) {
        if (!(e instanceof AppError)) console.error("[restore]", (e as Error).message);
        await dropFresh(this.o.tools).catch(() => {});
        this.restoring = { state: "failed", step: this.restoring.step, code: e instanceof AppError ? e.code : "restore_failed" };
      }
    });
    this.restoring = { state: "running", step: "checking", code: null };
  }

  /** Before the switch: work that was waiting is not done twice, everyone signs in again, and the restore is on record. */
  private async adjust(fresh: DbConfig, created: string, who: Actor) {
    const p = createPool(fresh, 1);
    try {
      await p.query("DELETE FROM user_session");
      await p.query("DELETE FROM reader_job WHERE status IN ('queued', 'running')");
      await p.query("UPDATE source_state SET next_run_at = now()");
      // the person may not exist in the backup, so only the name is kept
      await auditSql(p as never, "backup.restored", { id: null, username: who.username }, null, { backupFrom: created });
    } finally { await p.end(); }
  }
}

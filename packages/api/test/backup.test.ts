import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { MIGRATIONS_DIR, createPool, loadConnection, migrate, type DbConfig } from "@tims/db";
import { createApp } from "../src/app";
import { BackupService } from "../src/backup/backup.service";
import { defaultPgBin, finishSwap, names, type DbTools } from "../src/backup/database";
import { clean } from "../src/backup/support";
import { ReaderAgent } from "../src/reader/agent";

const repo = join(__dirname, "..", "..", "..");
const connFile = join(repo, ".dev", "connection.json");
const PW = "blue-lamp-over-river", LOGIN = { username: "lakshmi", password: "monsoon-ledger-42" };

describe.skipIf(!existsSync(connFile))("Phase 7: backup and restore (needs dev db)", () => {
  let admin: Pool, owner: DbConfig, cfg: DbConfig, root: string, usb: string;
  const made: string[] = [], open: { app: NestFastifyApplication; pool: Pool }[] = [];
  let clock: Date | null = null;

  /** one "PC": its own database, data folder and running application */
  async function pc(name: string, migrations?: string) {
    const db = `tims_test_bk_${name}_${process.pid}`, dir = join(root, name);
    for (const d of Object.values(names(db))) made.push(d);
    await admin.query(`CREATE DATABASE ${db} OWNER ${cfg.user} TEMPLATE template0`);
    const app: DbConfig = { ...cfg, database: db }, pool = createPool(app, 5);
    await migrate(pool, migrations);
    const tools: DbTools = { bin: defaultPgBin(), app, owner: () => owner };
    const web = await createApp({ pool, webDir: null, port: 0, quiet: true, dataDir: dir, backup: { tools, dir: join(dir, "backup"), version: "0.1.0", now: () => clock ?? new Date() } });
    open.push({ app: web, pool });
    let cookie = "";
    const call = async (method: string, url: string, body?: unknown, raw = false, as?: string) => {
      const r = await web.getHttpAdapter().getInstance().inject({ method: method as any, url: `/api/v1${url}`, payload: body as any,
        headers: { "x-tims-request": "1", cookie: as ?? cookie, ...(raw ? { "content-type": "application/octet-stream" } : {}) } });
      const set = r.cookies.find((c) => c.name === "tims_sid"), sid = set ? `tims_sid=${set.value}` : "";
      if (sid && as === undefined) cookie = sid;
      let j: any = r.body; try { j = JSON.parse(r.body); } catch { /* text */ }
      return { status: r.statusCode, body: j, code: j?.error?.code, sid };
    };
    const ok = async (m: string, u: string, b?: unknown, raw = false) => { const r = await call(m, u, b, raw); expect(r.status, `${m} ${u} ${JSON.stringify(r.body)}`).toBeLessThan(300); return r.body; };
    const restored = async () => { for (let i = 0; i < 300; i++) { const s = (await call("GET", "/backup/restore", undefined, false, "none=1")).body; if (s.state !== "running") return s; await new Promise((r) => setTimeout(r, 100)); } throw new Error("restore did not end"); };
    return { db, dir, files: join(dir, "backup", "files"), pool, tools, call, ok, restored, service: web.get(BackupService) };
  }
  let a: Awaited<ReturnType<typeof pc>>;
  const people = async (p: Pool) => (await p.query("SELECT string_agg(name, ',' ORDER BY name) n FROM employee")).rows[0].n;
  const addPerson = (p: Pool, code: string, name: string) => p.query("INSERT INTO employee (tenant_id, code, name) VALUES ('00000000-0000-0000-0000-000000000001', $1, $2)", [code, name]);

  beforeAll(async () => {
    owner = loadConnection(connFile, "owner"); cfg = loadConnection(connFile, "app");
    admin = new Pool({ ...owner, database: "postgres", max: 1 });
    root = mkdtempSync(join(repo, ".dev", "backup-test-"));      // the temporary folder is on another disk here
    usb = mkdtempSync(join(tmpdir(), "tims-usb-"));
    a = await pc("a");
    await a.ok("POST", "/setup", { company: { name: "Sample Textiles" }, admin: { displayName: "Lakshmi", ...LOGIN } });
    await addPerson(a.pool, "E1", "Kumaravel Testperson");
  }, 60_000);
  afterAll(async () => {
    for (const o of open) { await o.app.close(); await o.pool.end(); }
    for (const d of made) await admin.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`);
    await admin.end();
    rmSync(root, { recursive: true, force: true }); rmSync(usb, { recursive: true, force: true });
  }, 60_000);

  it("asks for set-up first, and refuses places that are no second copy", async () => {
    expect((await a.ok("GET", "/backup/warnings")).warnings).toEqual(["not_set"]);
    expect((await a.call("POST", "/backup/run")).code).toBe("backup_not_set");
    expect((await a.call("PUT", "/backup/settings", { hour: 20, second: null })).code).toBe("validation_failed");
    const set = (path: string) => a.call("PUT", "/backup/settings", { hour: 20, password: PW, second: { path } });
    expect((await set("backups")).code).toBe("folder_not_full");
    expect((await set(join(usb, "not there"))).code).toBe("folder_unreachable");
    expect(statSync(usb).dev, "this test needs two disks").not.toBe(statSync(root).dev);
    expect((await set(root)).code).toBe("same_disk");
  });

  it("makes an encrypted backup, checks that it opens, and keeps a second copy", async () => {
    await a.ok("PUT", "/backup/settings", { hour: 20, password: PW, second: { path: usb } });
    const v = await a.ok("POST", "/backup/run");
    expect(v).toMatchObject({ ready: true, error: null, copyError: null, warnings: [] });
    expect(v.files).toHaveLength(1);
    const f = v.files[0].name, bytes = readFileSync(join(a.files, f));
    expect(readFileSync(join(usb, f)).equals(bytes)).toBe(true);
    for (const secret of ["Kumaravel", "PGDMP", "lakshmi", PW]) expect(bytes.includes(secret)).toBe(false);
    expect(readFileSync(join(a.dir, "backup", "settings.json"), "utf8")).not.toContain(PW);
    expect(readdirSync(a.files).filter((n) => !n.endsWith(".timsbackup"))).toEqual([]);
  }, 60_000);

  it("restores in one click, with the replaced data saved first", async () => {
    const [f] = (await a.ok("GET", "/backup")).files;
    await a.pool.query("UPDATE employee SET name = 'Changed By Mistake'"); await addPerson(a.pool, "E2", "Added Later");
    expect((await a.call("POST", "/backup/restore", { file: f.name })).status).toBe(202);
    expect(await a.restored()).toEqual({ state: "done", step: null, code: null });
    expect(await people(a.pool)).toBe("Kumaravel Testperson");
    expect((await a.call("GET", "/backup")).status).toBe(401);
    await a.ok("POST", "/auth/login", LOGIN);
    expect((await a.pool.query("SELECT username FROM audit_log WHERE action = 'backup.restored'")).rows).toEqual([{ username: "lakshmi" }]);
    // and the restore itself can be undone
    const before = (await a.ok("GET", "/backup")).files.find((x: any) => x.kind === "before_restore");
    await a.ok("POST", "/backup/restore", { file: before.name });
    expect((await a.restored()).state).toBe("done");
    expect(await people(a.pool)).toBe("Added Later,Changed By Mistake");
    await a.ok("POST", "/auth/login", LOGIN);
  }, 90_000);

  it("refuses damaged, cut-off, foreign and newer files and wrong passwords, and leaves the data alone", async () => {
    const good = readFileSync(join(a.files, (await a.ok("GET", "/backup")).files[0].name)), now = await people(a.pool);
    const send = (b: Buffer) => a.call("POST", "/backup/upload", b, true);
    expect((await send(Buffer.from("this is not a backup, just some text that is long enough"))).code).toBe("backup_not_ours");
    const flipped = Buffer.from(good); flipped[Math.floor(good.length / 2)]! ^= 1;
    for (const bad of [flipped, good.subarray(0, good.length - 500)]) {
      const { file } = (await send(bad)).body;
      expect((await a.call("POST", "/backup/restore", { file: file.name, password: "not-the-password" })).code).toBe("backup_wrong_password");
      expect((await a.call("POST", "/backup/restore", { file: file.name, password: PW })).status).toBe(202);
      expect(await a.restored()).toMatchObject({ state: "failed", code: "backup_damaged" });
    }
    expect((await a.call("POST", "/backup/restore", { file: "../settings.json" })).code).toBe("not_found");
    // made by a later version of TIMS
    await a.pool.query("INSERT INTO schema_migration (version, checksum) VALUES ('9999_future.sql', 'x')");
    const newer = (await a.ok("POST", "/backup/run")).files[0].name;
    await a.pool.query("DELETE FROM schema_migration WHERE version = '9999_future.sql'");
    await a.call("POST", "/backup/restore", { file: newer });
    expect(await a.restored()).toMatchObject({ state: "failed", code: "backup_newer" });
    expect(await people(a.pool)).toBe(now);
    expect((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [names(a.db).fresh])).rowCount).toBe(0);
    rmSync(join(a.files, newer));
  }, 120_000);

  it("runs every night, catches up after a PC was off, keeps 14, and copies again when the USB stick is back", async () => {
    const due = (s: string) => BackupService.lastDue(new Date(s), 20).toString();
    expect(due("2026-12-23T19:59:00")).toBe(new Date("2026-12-22T20:00:00").toString());
    expect(due("2026-12-23T20:00:00")).toBe(new Date("2026-12-23T20:00:00").toString());
    const nightly = async () => (await a.service.overview()).files.filter((f) => f.kind === "nightly").length;
    clock = new Date("2027-01-10T09:00:00");                                    // off at 20:00, on in the morning
    await a.service.tick(); expect(await nightly()).toBe(1);
    await a.service.tick(); expect(await nightly()).toBe(1);                     // not twice
    clock = new Date("2027-01-10T20:01:00"); await a.service.tick(); expect(await nightly()).toBe(2);
    const any = readdirSync(a.files).find((n) => n.includes("nightly"))!;
    for (let d = 10; d < 26; d++) copyFileSync(join(a.files, any), join(a.files, `TIMS_2026-11-${d}_200000_nightly.timsbackup`));
    renameSync(usb, `${usb}-away`);
    clock = new Date("2027-01-11T20:01:00"); await a.service.tick();
    expect(await nightly()).toBe(14);
    expect(await a.service.overview()).toMatchObject({ error: null, copyError: "folder_unreachable", warnings: [] });
    clock = new Date("2027-01-19T10:00:00"); expect(a.service.warnings()).toContain("old");
    await a.service.tick(); expect(a.service.warnings()).toEqual(["copy_failed"]);
    renameSync(`${usb}-away`, usb);
    clock = new Date("2027-01-19T10:20:00"); await a.service.tick();
    expect(a.service.warnings()).toEqual([]);
    clock = null;
  }, 120_000);

  it("reports a backup that cannot be made", async () => {
    const f = join(a.dir, "backup", "settings.json"), keep = readFileSync(f, "utf8");
    writeFileSync(f, JSON.stringify({ ...JSON.parse(keep), key: "bm90IHJlYWw=" }));   // as after moving the disk to another PC
    expect((await a.call("POST", "/backup/run")).code).toBe("backup_password_again");
    expect(a.service.warnings()).toContain("failed");
    writeFileSync(f, keep);
    await a.ok("POST", "/backup/run");
    expect(a.service.warnings()).toEqual([]);
  }, 60_000);

  it("gets its database back after a power cut in the middle of the switch", async () => {
    const n = names(a.db), now = await people(a.pool);
    const kill = () => admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [a.db]);
    await admin.query(`DROP DATABASE IF EXISTS ${n.previous} WITH (FORCE)`);
    for (const cut of ["closed", "renamed"]) {
      await admin.query(`ALTER DATABASE ${n.live} WITH ALLOW_CONNECTIONS false`); await kill();
      await new Promise((r) => setTimeout(r, 500));
      if (cut === "renamed") await admin.query(`ALTER DATABASE ${n.live} RENAME TO ${n.previous}`);
      await expect(a.pool.query("SELECT 1")).rejects.toMatchObject({ code: cut === "closed" ? "55000" : "3D000" });
      expect(await finishSwap(a.tools)).toBe(true);
      expect(await people(a.pool)).toBe(now);
    }
    expect(await finishSwap(a.tools)).toBe(false);                               // nothing to do when all is well
  }, 60_000);
});

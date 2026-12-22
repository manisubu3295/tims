import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

describe.skipIf(!existsSync(connFile))("Phase 7: moving a backup, older versions and the support file (needs dev db)", () => {
  let admin: Pool, owner: DbConfig, cfg: DbConfig, root: string, usb: string;
  const made: string[] = [], open: { app: NestFastifyApplication; pool: Pool }[] = [];
  let clock: Date | null = null;

  /** one "PC": its own database, data folder and running application */
  async function pc(name: string, migrations?: string) {
    const db = `tims_test_bm_${name}_${process.pid}`, dir = join(root, name);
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

  it("is set up on the old PC", async () => { await a.ok("PUT", "/backup/settings", { hour: 20, password: PW, second: null }); }, 30_000);

  it("moves to a new PC: restore at first start, then the machine logins are asked for again", async () => {
    await a.pool.query("INSERT INTO source (tenant_id, name, no, kind, config, secret, enabled) VALUES ('00000000-0000-0000-0000-000000000001', 'Old server', 1, 'mssql', '{\"server\":\"x\"}', 'bG9ja2VkIHRvIG90aGVyIFBD', true)");
    const f = (await a.ok("POST", "/backup/run")).files[0].name, now = await people(a.pool);
    const b = await pc("b");
    const up = await b.ok("POST", "/backup/first/upload", readFileSync(join(a.files, f)), true);
    expect((await b.call("POST", "/backup/first/restore", { file: up.file.name })).code).toBe("backup_password_needed");
    expect((await b.call("POST", "/backup/first/restore", { file: up.file.name, password: "something-else" })).code).toBe("backup_wrong_password");
    await b.ok("POST", "/backup/first/restore", { file: up.file.name, password: PW });
    expect(await b.restored()).toMatchObject({ state: "done" });
    expect(await people(b.pool)).toBe(now);
    await b.ok("POST", "/auth/login", LOGIN);
    expect((await b.call("POST", "/backup/first/upload", readFileSync(join(a.files, f)), true)).code).toBe("setup_already_done");
    expect((await b.ok("GET", "/backup/warnings")).warnings).toEqual(["not_set"]);   // the backup password belongs to each PC
    mkdirSync(join(b.dir, "reading"), { recursive: true });
    const agent = new ReaderAgent(b.pool, { workDir: join(b.dir, "reading"), version: "t" });
    await agent.tick(); await agent.idle();
    expect((await b.ok("GET", "/sources/status")).sources[0].error).toBe("login_needed_again");
  }, 90_000);

  it("updates a backup made by an older version while restoring it", async () => {
    const old = join(root, "old-migrations"); mkdirSync(old);
    for (const f of readdirSync(MIGRATIONS_DIR).sort().slice(0, 3)) copyFileSync(join(MIGRATIONS_DIR, f), join(old, f));
    const c = await pc("c", old);
    await c.ok("POST", "/setup", { company: { name: "Old Mill" }, admin: { displayName: "Old Admin", username: "oldadmin", password: "monsoon-ledger-42" } });
    await c.ok("PUT", "/backup/settings", { hour: 20, password: PW, second: null });
    const file = (await c.ok("POST", "/backup/run")).files[0].name;
    await c.ok("POST", "/backup/restore", { file });
    expect(await c.restored()).toMatchObject({ state: "done" });
    expect(Number((await c.pool.query("SELECT count(*) n FROM schema_migration")).rows[0].n)).toBe(readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).length);
    expect((await c.pool.query("SELECT name FROM company")).rows).toEqual([{ name: "Old Mill" }]);
  }, 90_000);

  it("lets only the Admin near backups, and keeps people out of the support file", async () => {
    const hr = await a.ok("POST", "/users", { username: "hr.one", displayName: "HR One", role: "hr", salaryAccess: true });
    const s = await a.call("POST", "/auth/login", { username: "hr.one", password: hr.temporaryPassword }, false, "none=1");
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    await a.pool.query("UPDATE app_user SET must_change_password = false WHERE username = 'hr.one'");
    expect((await a.call("GET", "/backup/warnings", undefined, false, s.sid)).status).toBe(200);
    for (const [m, u] of [["GET", "/backup"], ["POST", "/backup/run"], ["POST", "/backup/restore"], ["PUT", "/backup/settings"], ["GET", "/backup/support-file"], ["POST", "/backup/upload"]] as const)
      expect((await a.call(m, u, m === "GET" ? undefined : {}, false, s.sid)).status, u).toBe(403);
    mkdirSync(join(a.dir, "logs"), { recursive: true });
    writeFileSync(join(a.dir, "logs", "TIMS-API.log"), "2026-12-23 ready\nERROR: bad value \"Kumaravel\"\nDETAIL: Key (name)=(Kumaravel)\nsent to someone@example.com from C:\\Users\\Kumaravel\\x\n");
    const text = await a.ok("GET", "/backup/support-file") as string;
    for (const t of ["TIMS 0.1.0", "employees=", "2026-12-23 ready", "0006_reader.sql"]) expect(text).toContain(t);
    for (const t of ["Kumaravel", "Changed By Mistake", "lakshmi", "Sample Textiles", "someone@", "Old server", PW]) expect(text).not.toContain(t);
    expect(clean("password=abc123 at 192.168.1.20 \\\\OFFICE\\share\\x 123456789012")).toBe("password=<hidden> at <ip> <network folder> <number>");
  }, 60_000);
});

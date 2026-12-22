import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client, Pool } from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createPool, loadConnection, migrate } from "@tims/db";
import { ConnectorError, type Dialect, type SqlConnection } from "@tims/connectors";
import { createApp } from "../src/app";
import { ReaderAgent, backoffMinutes } from "../src/reader/agent";

const repo = join(__dirname, "..", "..", "..");
const connFile = join(repo, ".dev", "connection.json");
const SAMPLE = join(repo, ".dev", "sample");

/**
 * No SQL Server is available here, so the SQL reader runs against PostgreSQL holding invented eSSL tables. The reading logic
 * and a real network line are tested; the SQL Server driver and its own SQL functions are not (see docs/PHASE5.md).
 */
const PG: Dialect = { name: "postgres", quote: (i) => `"${i.replace(/"/g, '""')}"`, param: (n) => `$${n}`,
  dateText: (e) => `to_char(${e}, 'YYYY-MM-DD HH24:MI:SS')`, toDate: (p) => `${p}::text::timestamp` };

describe.skipIf(!existsSync(connFile))("Phase 5: automatic reading (needs dev db)", () => {
  let app: NestFastifyApplication, pool: Pool, admin: Pool, vendor: Pool, agent: ReaderAgent, proxy: Server, expected: any;
  let dbName: string, vendorName: string, root: string, admCookie = "", viewCookie = "";
  const ids: Record<string, string> = {};
  /** the "network cable": closed = unplugged; cutAfter = unplug after that many bytes have arrived */
  const cable = { closed: false, cutAfter: Infinity, live: new Set<Socket>() };
  const sqlCalls: string[] = [];

  async function call(method: string, url: string, body?: unknown, cookie = admCookie, extra: Record<string, string> = {}) {
    const r = await app.getHttpAdapter().getInstance().inject({ method: method as any, url: `/api/v1${url}`, payload: body as any,
      headers: { ...(method !== "GET" ? { "x-tims-request": "1" } : {}), ...(cookie ? { cookie } : {}), ...extra } });
    const set = r.cookies.find((c) => c.name === "tims_sid");
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, cookie: set ? `tims_sid=${set.value}` : undefined };
  }
  const ok = async (method: string, url: string, body?: unknown) => { const r = await call(method, url, body); expect(r.status, JSON.stringify(r.body)).toBeLessThan(300); return r.body; };
  const source = async (name: string) => (await ok("POST", "/sources", { name })).source.id as string;
  const n = async (sql: string, p: unknown[] = []) => Number((await pool.query(sql, p)).rows[0].n);
  const punches = (src: string) => n("SELECT count(*) n FROM raw_punch r JOIN machine m ON m.id = r.machine_id WHERE m.source_id = $1", [src]);
  const state = async (src: string) => (await ok("GET", "/sources/status")).sources.find((s: any) => s.id === src);
  /** make the source due and let the service do its work */
  const run = async (src: string) => { await pool.query("UPDATE source_state SET next_run_at = now() WHERE source_id = $1", [src]); await agent.tick(); await agent.idle(); return state(src); };
  const job = async (src: string, body: unknown) => {
    const { job: j } = await ok("POST", `/sources/${src}/jobs`, body);
    for (let i = 0; i < 5; i++) { await agent.tick(); await agent.idle(); const r = (await ok("GET", `/sources/jobs/${j.id}`)).job; if (["done", "failed"].includes(r.status)) return r; }
    throw new Error("job did not finish");
  };
  const touch = (f: string, day: string) => utimesSync(f, new Date(day), new Date(day));

  beforeAll(async () => {
    if (!existsSync(join(SAMPLE, "expected.json"))) execFileSync(process.execPath, [join(repo, "tools", "sample-data", "generate.mjs"), SAMPLE]);
    expected = JSON.parse(readFileSync(join(SAMPLE, "expected.json"), "utf8"));
    const owner = loadConnection(connFile, "owner"), cfg = loadConnection(connFile, "app");
    admin = new Pool({ ...owner, database: "postgres", max: 1 });
    dbName = `tims_test_reader_${process.pid}`; vendorName = `tims_test_vendor_${process.pid}`;
    for (const d of [dbName, vendorName]) { await admin.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`); await admin.query(`CREATE DATABASE ${d} OWNER ${cfg.user} TEMPLATE template0`); }
    pool = createPool({ ...cfg, database: dbName }, 6);
    await migrate(pool);
    vendor = createPool({ ...cfg, database: vendorName }, 2);
    // invented eSSL tables, 20,000 punches
    await vendor.query(`
      CREATE TABLE "Devices" ("DeviceId" int, "DeviceFName" text, "SerialNumber" text);
      INSERT INTO "Devices" VALUES (7, 'Unit gate', 'TESTSER700001'), (8, 'New shed', NULL);
      CREATE TABLE "Departments" ("DepartmentId" int, "DepartmentFName" text); INSERT INTO "Departments" VALUES (1, 'Weaving');
      CREATE TABLE "Employees" ("EmployeeId" int, "EmployeeCode" text, "EmployeeName" text, "EmployeeCodeInDevice" text, "Status" text, "DepartmentId" int, "DOJ" timestamp, "DOR" timestamp, "AadhaarNumber" text);
      INSERT INTO "Employees" SELECT i, 'V' || i, 'Vendor Person ' || i, i::text, 'Working', 1, '2024-01-01', NULL, 'FAKE-AADHAAR' FROM generate_series(1, 100) i;
      CREATE TABLE "EmployeesBio" ("EmployeeId" int, "Template" bytea);
      CREATE TABLE "DeviceLogs_11_2026" ("DeviceLogId" int, "DeviceId" int, "UserId" text, "LogDate" timestamp, "Direction" text);
      INSERT INTO "DeviceLogs_11_2026" SELECT g, 7, (1 + g % 100)::text, timestamp '2026-11-20 08:00:00' + (g / 100) * interval '1 hour' + (g % 100) * interval '7 seconds', '' FROM generate_series(1, 20000) g`);

    proxy = createServer((a) => {
      if (cable.closed) return a.destroy();
      const b = connect(cfg.port, cfg.host); let got = 0;
      cable.live.add(a); cable.live.add(b);
      const drop = () => { a.destroy(); b.destroy(); cable.live.delete(a); cable.live.delete(b); };
      a.on("data", (d) => b.write(d));
      b.on("data", (d) => { got += d.length; if (got > cable.cutAfter) { cable.closed = true; drop(); } else a.write(d); });
      for (const s of [a, b]) { s.on("error", drop); s.on("close", drop); }
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const port = (proxy.address() as { port: number }).port;

    root = mkdtempSync(join(tmpdir(), "tims-reader-"));
    app = await createApp({ pool, webDir: null, port: 0, quiet: true, dataDir: root });
    admCookie = (await call("POST", "/setup", { company: { name: "Sample Textiles" }, admin: { username: "owner", displayName: "Owner", password: "monsoon-ledger-42" } }, "")).cookie!;
    const u = await call("POST", "/users", { username: "ravi.view", displayName: "Ravi", role: "viewer" });
    viewCookie = (await call("POST", "/auth/login", { username: "ravi.view", password: u.body.temporaryPassword }, "")).cookie!;
    viewCookie = (await call("POST", "/auth/password", { currentPassword: u.body.temporaryPassword, newPassword: "ravi-new-pass-1" }, viewCookie)).cookie ?? viewCookie;

    agent = new ReaderAgent(pool, {
      workDir: join(root, "reading"), version: "test", settleMs: 30, today: () => "2026-12-04",
      openSql: async (c, s): Promise<SqlConnection> => {
        if (s.password !== "vendor-pass") throw new ConnectorError("login_failed");
        const k = new Client({ ...cfg, host: "127.0.0.1", port, database: vendorName });
        k.on("error", () => {});
        try { await k.connect(); } catch { throw new ConnectorError("server_unreachable"); }
        return { dialect: PG, canWrite: async () => true, close: () => k.end(),
          query: async (q, p) => { sqlCalls.push(q); try { return (await k.query(q, p as any[])).rows; } catch (e) { throw new ConnectorError(cable.closed ? "server_unreachable" : "query_failed", { reason: String(e) }); } } };
      },
    });
  });
  afterAll(async () => {
    await agent?.stop(); await app?.close(); await pool?.end(); await vendor?.end();
    for (const s of cable.live) s.destroy();
    await new Promise((r) => (proxy ? proxy.close(r) : r(null)));
    for (const d of [dbName, vendorName]) await admin?.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`);
    await admin?.end();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  // ---------- setting up ----------

  const db = (o = {}) => ({ server: "vendor-pc", database: "etimetracklite1", user: "reader", encrypt: true, ...o });
  it("only an Admin sets up reading; the password is protected and never comes back", async () => {
    ids.sql = await source("Unit SQL");
    const body = { kind: "mssql", config: db(), password: "vendor-pass", enabled: false, intervalMinutes: 5, lookbackDays: 45 };
    expect((await call("PUT", `/sources/${ids.sql}/reading`, body, viewCookie)).status).toBe(403);
    expect((await call("PUT", `/sources/${ids.sql}/reading`, { ...body, password: undefined })).body.error.details[0]).toEqual({ field: "password", problem: "required" });
    const r = await ok("PUT", `/sources/${ids.sql}/reading`, body);
    expect(r.reading).toMatchObject({ kind: "mssql", enabled: false, hasPassword: true });
    expect(JSON.stringify(r)).not.toContain("vendor-pass");
    const row = JSON.stringify((await pool.query("SELECT config, secret FROM source WHERE id = $1", [ids.sql])).rows[0]) + JSON.stringify((await pool.query("SELECT detail FROM audit_log")).rows);
    expect(row).not.toContain("vendor-pass");
    // kept when left out, but never sent to another server
    expect((await ok("PUT", `/sources/${ids.sql}/reading`, { ...body, password: undefined, intervalMinutes: 10 })).reading).toMatchObject({ hasPassword: true, intervalMinutes: 10 });
    expect((await call("PUT", `/sources/${ids.sql}/reading`, { ...body, password: undefined, config: db({ server: "other-pc" }) })).status).toBe(400);
  });
  it("Test runs in the service and says what it found, including a login that can write", async () => {
    const r = await job(ids.sql!, { kind: "test" });
    expect(r).toMatchObject({ status: "done", result: { ready: true, profile: "essl", verified: false, canWrite: true, machines: 1 } });
    expect(await punches(ids.sql!)).toBe(0);
  });

  // ---------- pass mark: unplug the network mid-read ----------

  it("network unplugged mid-read: nothing is stored and the source waits before trying again", async () => {
    await ok("PUT", `/sources/${ids.sql}/reading`, { kind: "mssql", config: db(), enabled: true });
    cable.cutAfter = 400_000;
    await agent.tick(); await agent.idle();
    expect(cable.closed).toBe(true);                                       // it really was cut in the middle of the punches
    expect(await punches(ids.sql!)).toBe(0);
    expect(await n("SELECT count(*) n FROM import_batch")).toBe(0);
    expect(await state(ids.sql!)).toMatchObject({ error: "server_unreachable", failures: 1, lastSuccess: null });
    expect(await run(ids.sql!)).toMatchObject({ failures: 2 });            // still unplugged
    expect([1, 2, 3, 4, 5, 6, 99].map(backoffMinutes)).toEqual([1, 2, 5, 10, 30, 60, 60]);
    await agent.tick(); await agent.idle();
    expect((await state(ids.sql!)).failures).toBe(2);                      // not due yet
  });
  it("plugged in again: every punch once, times unchanged, machines listed for the Admin", async () => {
    cable.closed = false; cable.cutAfter = Infinity;
    expect(await run(ids.sql!)).toMatchObject({ error: null, failures: 0, lastAdded: 20000, newMachines: 1 });
    expect(await punches(ids.sql!)).toBe(20000);
    const mine = (await pool.query("SELECT enrolled || ' ' || to_char(punch_at, 'YYYY-MM-DD HH24:MI:SS') k FROM raw_punch ORDER BY 1")).rows.map((r) => r.k);
    const theirs = (await vendor.query(`SELECT "UserId" || ' ' || to_char("LogDate", 'YYYY-MM-DD HH24:MI:SS') k FROM "DeviceLogs_11_2026" ORDER BY 1`)).rows.map((r) => r.k);
    expect(mine.sort()).toEqual(theirs.sort());
    expect(await run(ids.sql!)).toMatchObject({ lastAdded: 0 });
    expect(await punches(ids.sql!)).toBe(20000);
    expect(await n("SELECT count(*) n FROM import_batch")).toBe(1);        // a run that finds nothing leaves no entry
    expect(await n("SELECT count(*) n FROM employee WHERE code LIKE 'V%'")).toBe(100);
  });
  it("only SELECT is ever sent, and template tables are never touched", () => {
    expect(sqlCalls.length).toBeGreaterThan(5);
    expect(sqlCalls.filter((q) => !/^\s*SELECT /i.test(q))).toEqual([]);
    expect(sqlCalls.join(" ")).not.toMatch(/EmployeesBio|Aadhaar/i);
  });
  it("an old punch that arrives late is found by its record number, outside the look-back period", async () => {
    await vendor.query(`INSERT INTO "DeviceLogs_11_2026" VALUES (20001, 7, '5', '2026-06-01 09:00:00', '')`);
    expect(await run(ids.sql!)).toMatchObject({ lastAdded: 1 });
  });
  it("a new machine without a serial number is added and listed; naming it settles that", async () => {
    await vendor.query(`INSERT INTO "DeviceLogs_11_2026" VALUES (20002, 8, '5', '2026-12-03 09:00:00', '')`);
    expect(await run(ids.sql!)).toMatchObject({ lastAdded: 1, newMachines: 2 });
    const m = (await ok("GET", "/machines")).machines.find((x: any) => x.name === "New shed");
    expect(m).toMatchObject({ reviewed: false, status: "included" });
    await ok("PATCH", `/machines/${m.id}`, { site: "Shed 2" });
    expect((await state(ids.sql!)).newMachines).toBe(1);
  });
  it("vendor database replaced, record numbers start again: noticed, and nothing is missed or doubled", async () => {
    const before = await punches(ids.sql!);
    await vendor.query(`DELETE FROM "DeviceLogs_11_2026" WHERE "DeviceLogId" > 50; INSERT INTO "DeviceLogs_11_2026" VALUES (51, 7, '6', '2026-05-05 09:00:00', '')`);
    expect(await run(ids.sql!)).toMatchObject({ lastAdded: 1, warning: "source_restarted", error: null });
    expect(await punches(ids.sql!)).toBe(before + 1);
  });
  it("a system without a profile: the Admin picks table and columns; a name that is not in the database is refused", async () => {
    await vendor.query(`CREATE TABLE "Swipes" ("Card" text, "When" timestamp, "Gate" text); INSERT INTO "Swipes" VALUES ('0009', '2026-12-01 08:01:02', 'G1')`);
    ids.custom = await source("Card gate");
    const set = (custom: object) => ok("PUT", `/sources/${ids.custom}/reading`, { kind: "mssql", config: db({ custom }), password: "vendor-pass", enabled: false });
    await set({ table: "public.Swipes", enrolled: `Card" FROM x; --`, at: "When" });
    expect(await job(ids.custom, { kind: "read" })).toMatchObject({ status: "failed", error: "profile_columns_missing" });
    await set({ table: "public.Swipes", enrolled: "Card", at: "When", machine: "Gate" });
    expect((await job(ids.custom, { kind: "read" })).result).toMatchObject({ added: 1 });
    expect((await pool.query("SELECT enrolled, to_char(punch_at, 'YYYY-MM-DD HH24:MI:SS') at FROM raw_punch r JOIN machine m ON m.id = r.machine_id WHERE m.source_id = $1", [ids.custom])).rows).toEqual([{ enrolled: "9", at: "2026-12-01 08:01:02" }]);
  });

  // ---------- Access file ----------

  it("Access: takes the newest file, leaves it alone, and the same file uploaded by hand adds nothing", async () => {
    const dir = join(root, "essl"); mkdirSync(dir);
    const older = join(dir, "eTimeTrackLite_2026_12_03_1.mdb"), newer = join(dir, "eTimeTrackLite_2026_12_04_1.mdb");
    writeFileSync(older, "old"); touch(older, "2026-12-03T18:00:00");
    copyFileSync(join(SAMPLE, "essl-etimetracklite.mdb"), newer); touch(newer, "2026-12-04T18:00:00");
    ids.mdb = await source("Head office eSSL"); ids.dir = dir;
    await ok("PUT", `/sources/${ids.mdb}/reading`, { kind: "access", config: { folder: dir, pattern: "eTimeTrackLite_*.mdb" }, enabled: true });
    const p = await job(ids.mdb, { kind: "preview", range: { preset: "custom", from: "2026-11-01", to: "2026-12-31" } });
    expect(p.result.counts).toMatchObject({ inRange: expected.essl.uniquePunches, new: expected.essl.uniquePunches });
    expect(p.result.coverage).toBeTruthy();
    expect(JSON.stringify(p.result)).not.toContain(" Test");               // no employee names in the job record
    expect(await punches(ids.mdb)).toBe(0);
    expect(await run(ids.mdb)).toMatchObject({ error: null, lastAdded: expected.essl.uniquePunches });
    expect(readFileSync(newer).equals(readFileSync(join(SAMPLE, "essl-etimetracklite.mdb")))).toBe(true);
    expect(readdirSync(join(root, "reading"))).toEqual([]);                // the copy is gone

    const u = await call("POST", `/uploads?sourceId=${ids.mdb}`, readFileSync(newer), admCookie, { "content-type": "application/octet-stream", "x-file-name": "same.mdb" });
    const i = await ok("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: ids.mdb, range: { preset: "all" } });
    expect(i.counts).toMatchObject({ added: 0, alreadyStored: expected.essl.uniquePunches });
  });
  it("a newer file that is damaged or half copied: the last good read stays, and the problem is shown", async () => {
    const bad = join(ids.dir!, "eTimeTrackLite_2026_12_05_1.mdb");
    writeFileSync(bad, readFileSync(join(SAMPLE, "essl-etimetracklite.mdb")).subarray(0, 40_000)); touch(bad, "2026-12-05T18:00:00");
    const s = await run(ids.mdb!);
    expect(s.error).toMatch(/file_damaged|parse_failed/);
    expect(await punches(ids.mdb!)).toBe(expected.essl.uniquePunches);
    rmSync(bad);
    expect(await run(ids.mdb!)).toMatchObject({ error: null, failures: 0, lastAdded: 0 });
  });
  it("a file with fewer punches than before is refused twice, then accepted if it stays the same", async () => {
    // the same file with a stored mark one higher than it holds
    await pool.query(`UPDATE source_state SET cursor = jsonb_set(cursor - 'file', '{marks,DeviceLogs_11_2026,rows}', '999999') WHERE source_id = $1`, [ids.mdb]);
    expect(await run(ids.mdb!)).toMatchObject({ error: "counts_dropped", errorDetails: { attempt: 1 } });
    expect(await run(ids.mdb!)).toMatchObject({ error: "counts_dropped", errorDetails: { attempt: 2 } });
    expect(await run(ids.mdb!)).toMatchObject({ error: null, warning: "source_shrank" });
  });
  it("a file with a password: asked for, never bypassed", async () => {
    const dir = join(root, "locked"); mkdirSync(dir); copyFileSync(join(SAMPLE, "essl-password.mdb"), join(dir, "a.mdb"));
    ids.pw = await source("Locked file");
    const body = { kind: "access", config: { folder: dir, pattern: "a.mdb" }, enabled: false };
    await ok("PUT", `/sources/${ids.pw}/reading`, body);
    expect(await job(ids.pw, { kind: "test" })).toMatchObject({ status: "failed", error: "password_needed" });
    await ok("PUT", `/sources/${ids.pw}/reading`, { ...body, filePassword: "not it" });
    expect(await job(ids.pw, { kind: "test" })).toMatchObject({ error: "password_wrong" });
  });

  // ---------- watched folder ----------

  it("watched folder: new files once, a changed file again, a bad one does not stop the others", async () => {
    const dir = join(root, "drop"); mkdirSync(dir);
    ids.drop = await source("Branch folder");
    const csv = (rows: string[]) => ["User ID,Log Date", ...rows].join("\r\n");
    await ok("PUT", `/sources/${ids.drop}/reading`, { kind: "folder", config: { folder: dir, pattern: "*" }, enabled: true });
    writeFileSync(join(dir, "mon.csv"), csv(["1,2026-11-02 08:00:00", "2,2026-11-02 08:01:00"]));
    expect(await run(ids.drop)).toMatchObject({ error: "mapping_needed" });          // columns are never guessed
    const u = await call("POST", `/uploads?sourceId=${ids.drop}`, Buffer.from(csv(["1,2026-11-01 08:00:00"])), admCookie, { "content-type": "application/octet-stream", "x-file-name": "first.csv" });
    const mapping = u.body.inspect.suggested;
    await ok("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: ids.drop, mapping, range: { preset: "all" }, machines: { "": { newName: "Branch gate" } } });
    expect(await run(ids.drop)).toMatchObject({ error: null, lastAdded: 2, newMachines: 0 });   // same layout, same machine
    expect(await run(ids.drop)).toMatchObject({ error: null, lastAdded: 0 });
    writeFileSync(join(dir, "bad.xlsx"), "this is not a workbook");
    writeFileSync(join(dir, "mon.csv"), csv(["1,2026-11-02 08:00:00", "2,2026-11-02 08:01:00", "2,2026-11-02 17:00:00"]));
    writeFileSync(join(dir, "notes.docx"), "ignored");
    expect(await run(ids.drop)).toMatchObject({ error: "file_damaged" });
    expect(await punches(ids.drop)).toBe(4);
    for (let i = 0; i < 4; i++) await run(ids.drop);
    expect(await run(ids.drop)).toMatchObject({ error: null, failures: 0, warning: "files_failed" });   // given up on, still shown
    expect((await call("POST", `/sources/${ids.drop}/jobs`, { kind: "read", range: { preset: "today" } })).status).toBe(409);
  });

  // ---------- staying alive ----------

  it("one broken source does not hold up another, and says what is wrong", async () => {
    ids.gone = await source("Old PC");
    await ok("PUT", `/sources/${ids.gone}/reading`, { kind: "access", config: { folder: join(root, "not-there"), pattern: "*.mdb" }, enabled: true });
    await vendor.query(`INSERT INTO "DeviceLogs_11_2026" VALUES (52, 7, '6', '2026-12-03 18:00:00', '')`);
    await pool.query("UPDATE source_state SET next_run_at = now()");
    await agent.tick(); await agent.idle(); await agent.tick(); await agent.idle();
    expect(await state(ids.gone)).toMatchObject({ error: "folder_not_found", failures: 1 });
    expect(await state(ids.sql!)).toMatchObject({ error: null, lastAdded: 1 });
  });
  it("work cut off by a power cut is done after the restart", async () => {
    const { job: j } = await ok("POST", `/sources/${ids.sql}/jobs`, { kind: "read" });
    await pool.query("UPDATE reader_job SET status = 'running', started_at = now() WHERE id = $1", [j.id]);
    writeFileSync(join(root, "reading", "left-behind.tmp"), "x");
    await agent.recover(); await agent.tick(); await agent.idle();
    expect((await ok("GET", `/sources/jobs/${j.id}`)).job.status).toBe("done");
    expect(readdirSync(join(root, "reading"))).toEqual([]);
  });
  it("the screens know whether the service is running", async () => {
    expect((await call("GET", "/sources/status", undefined, viewCookie)).body.running).toBe(true);
    await pool.query("UPDATE reader_status SET heartbeat_at = now() - interval '5 minutes'");
    expect((await ok("GET", "/sources/status")).running).toBe(false);
  });
  it("switched back to manual: nothing runs, punches stay, upload still works", async () => {
    const before = await punches(ids.sql!);
    await ok("PUT", `/sources/${ids.sql}/reading`, { kind: "manual" });
    expect((await pool.query("SELECT secret, enabled FROM source WHERE id = $1", [ids.sql])).rows[0]).toEqual({ secret: null, enabled: false });
    expect(await punches(ids.sql!)).toBe(before);
    expect((await call("POST", `/sources/${ids.sql}/jobs`, { kind: "read" })).status).toBe(409);
  });
});

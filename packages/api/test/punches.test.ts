import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Pool } from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createPool, loadConnection, migrate } from "@tims/db";
import { createApp } from "../src/app";

const repo = join(__dirname, "..", "..", "..");
const connFile = join(repo, ".dev", "connection.json");
const hasDb = existsSync(connFile);
const SAMPLE = join(repo, ".dev", "sample");

type Res = { status: number; body: any; cookie?: string };

describe.skipIf(!hasDb)("Phase 2: upload, column matching, raw store, employee matching (needs dev db)", () => {
  let app: NestFastifyApplication, pool: Pool, admin: Pool, dbName: string, dataDir: string, expected: any;
  let adminCookie = "", hrCookie = "", viewerCookie = "";
  const ids: Record<string, string> = {};

  async function call(method: string, url: string, body?: unknown, cookie = adminCookie, extra: Record<string, string> = {}): Promise<Res> {
    const r = await app.getHttpAdapter().getInstance().inject({
      method: method as any, url: `/api/v1${url}`, payload: body as any,
      headers: { ...(method !== "GET" ? { "x-tims-request": "1" } : {}), ...(cookie ? { cookie } : {}), ...extra },
    });
    const set = r.cookies.find((c) => c.name === "tims_sid");
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, cookie: set ? `tims_sid=${set.value}` : undefined };
  }
  const upload = (file: string, sourceId: string, cookie = adminCookie, bytes?: Buffer) =>
    call("POST", `/uploads?sourceId=${sourceId}`, bytes ?? readFileSync(join(SAMPLE, file)), cookie,
      { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file) });
  const all = { preset: "all" };
  const count = async (sql: string) => Number((await pool.query(sql)).rows[0].n);

  async function user(username: string, role: string) {
    const c = await call("POST", "/users", { username, displayName: username, role });
    const l = await call("POST", "/auth/login", { username, password: c.body.temporaryPassword }, "");
    await call("POST", "/auth/password", { currentPassword: c.body.temporaryPassword, newPassword: `${username}-new-pass-1` }, l.cookie);
    return l.cookie!;
  }

  beforeAll(async () => {
    if (!existsSync(join(SAMPLE, "expected.json"))) execFileSync(process.execPath, [join(repo, "tools", "sample-data", "generate.mjs"), SAMPLE]);
    expected = JSON.parse(readFileSync(join(SAMPLE, "expected.json"), "utf8"));
    const owner = loadConnection(connFile, "owner"), appCfg = loadConnection(connFile, "app");
    admin = new Pool({ ...owner, database: "postgres", max: 1 });
    dbName = `tims_test_punches_${process.pid}`;
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${appCfg.user} TEMPLATE template0`);
    pool = createPool({ ...appCfg, database: dbName }, 5);
    await migrate(pool);
    dataDir = mkdtempSync(join(tmpdir(), "tims-api-data-"));
    app = await createApp({ pool, webDir: null, port: 0, quiet: true, dataDir });
    const s = await call("POST", "/setup", { company: { name: "Sample Textiles" }, admin: { username: "owner", displayName: "Owner", password: "monsoon-ledger-42" } }, "");
    adminCookie = s.cookie!;
    hrCookie = await user("priya.hr", "hr");
    viewerCookie = await user("ravi.view", "viewer");
  });
  afterAll(async () => {
    await app?.close(); await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin?.end();
  });

  it("receives a large file in parts, safely when a part is sent twice", async () => {
    const src = (await call("POST", "/sources", { name: "Parts" }, hrCookie)).body.source.id;
    const file = Buffer.from("Card No,Name,Date Time\r\n" + Array.from({ length: 300 }, (_, i) => `${500 + (i % 9)},P${i % 9},2026-11-${String(1 + (i % 28)).padStart(2, "0")} 09:${String(i % 60).padStart(2, "0")}:00`).join("\r\n"));
    const oct = { "content-type": "application/octet-stream", "x-file-name": "big.csv" }, half = 4000;
    expect((await call("POST", "/uploads/parts", undefined, viewerCookie)).status).toBe(403);
    const id = (await call("POST", "/uploads/parts", undefined, hrCookie)).body.id;
    const part = (from: number, to: number, cookie = hrCookie) => call("POST", `/uploads/parts/${id}?offset=${from}`, file.subarray(from, to), cookie, oct);
    expect((await part(0, half, adminCookie)).status).toBe(410);                       // someone else's upload
    expect((await part(half, file.length)).status).toBe(409);                          // a gap is refused
    expect((await part(0, half)).body).toEqual({ received: half });
    expect((await part(0, half)).body).toEqual({ received: half });                    // the answer was lost, so it is sent again
    const finish = () => call("POST", `/uploads/parts/${id}/finish?size=${file.length}&sourceId=${src}`, undefined, hrCookie, { "x-file-name": "big.csv" });
    expect((await finish()).status).toBe(409);                                         // not all here yet
    expect((await part(half, file.length)).body).toEqual({ received: file.length });
    const done = await finish();
    expect(done.status).toBe(201);
    expect(done.body.inspect.columns).toEqual(["Card No", "Name", "Date Time"]);
    const stored = readFileSync(join(dataDir, "uploads", done.body.upload.id));
    expect(stored.equals(file)).toBe(true);
    expect((await finish()).status).toBe(410);
    await call("DELETE", `/uploads/${done.body.upload.id}`, undefined, hrCookie);
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([]);
    await pool.query("DELETE FROM source WHERE id = $1", [src]);
  });

  it("creates a source; viewers cannot", async () => {
    expect((await call("POST", "/sources", { name: "Head office eSSL" }, viewerCookie)).status).toBe(403);
    const r = await call("POST", "/sources", { name: "Head office eSSL" }, hrCookie);
    expect(r.status).toBe(201);
    ids.essl = r.body.source.id;
    expect((await call("POST", "/sources", { name: " head office essl " })).status).toBe(409);
    expect((await call("POST", `/uploads?sourceId=${ids.essl}`, Buffer.from("x"), viewerCookie, { "content-type": "application/octet-stream" })).status).toBe(403);
  });

  it("eSSL Access file: recognised, previewed, imported in one go", async () => {
    const u = await upload("essl-etimetracklite.mdb", ids.essl, hrCookie);
    expect(u.status).toBe(201);
    expect(u.body.inspect).toMatchObject({ format: "access", profile: "essl", summary: { punches: expected.essl.rawRows, people: expected.essl.employees } });
    expect(JSON.stringify(u.body)).not.toMatch(/FAKE-AADHAAR|FAKEPW|FAKE-FINGERPRINT/);
    const p = await call("POST", `/uploads/${u.body.upload.id}/preview`, { sourceId: ids.essl, range: all }, hrCookie);
    expect(p.status).toBe(200);
    expect(p.body.needsMachineChoice).toBe(false); // both machines with punches have real serials
    expect(p.body.counts).toMatchObject({ inRange: expected.essl.uniquePunches, new: expected.essl.uniquePunches, alreadyStored: 0, duplicates: 1 });
    expect(p.body.file.first).toBe(expected.essl.firstPunch);
    expect(p.body.matching).toEqual({ linked: 0, create: 40, suggested: 0, unmatched: 1, ambiguous: 1 });
    expect(p.body.resignedPunching.map((r: any) => r.enrolled)).toEqual(expected.essl.resignedPunching);
    expect(p.body.sample).toHaveLength(50);
    expect(await count("SELECT count(*) n FROM raw_punch")).toBe(0); // preview changes nothing

    const i = await call("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: ids.essl, range: all }, hrCookie);
    expect(i.status).toBe(200);
    expect(i.body.counts).toMatchObject({ inRange: expected.essl.uniquePunches, added: expected.essl.uniquePunches, alreadyStored: 0 });
    expect(i.body.employeesCreated).toBe(40);
    expect(i.body.enrolments).toEqual({ linked: 40, unmatched: 1, ambiguous: 1 });
    expect(await count("SELECT count(*) n FROM raw_punch")).toBe(expected.essl.uniquePunches);
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([]); // the file is not kept after import
    expect((await call("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: ids.essl, range: all }, hrCookie)).status).toBe(409);
  });

  it("comparison report: only the days where eSSL's own result differs, and it never touches the timesheet", async () => {
    const r = await call("GET", "/reports/compare?from=2026-11-01&to=2026-11-30", undefined, viewerCookie);
    expect(r.status).toBe(200);
    expect(r.body.rows.map((x: any) => ({ code: x.code, difference: x.difference }))).toEqual(expected.essl.compare);
    expect(new Set(r.body.rows.map((x: any) => x.date))).toEqual(new Set(["2026-11-03"]));       // the vendor's table covers one day only
    expect(r.body.compared).toBeGreaterThan(30);
    expect((await call("GET", "/reports/compare?from=2026-11-10&to=2026-11-12")).body).toMatchObject({ rows: [], compared: 0 });
  });

  it("stores the machine's wall-clock time unchanged", async () => {
    const r = await pool.query("SELECT to_char(min(punch_at), 'YYYY-MM-DD HH24:MI:SS') t FROM raw_punch");
    expect(r.rows[0].t).toBe(expected.essl.firstPunch);
  });

  it("importing the same Access file again adds nothing", async () => {
    const u = await upload("essl-etimetracklite.mdb", ids.essl);
    const p = await call("POST", `/uploads/${u.body.upload.id}/preview`, { sourceId: ids.essl, range: all });
    expect(p.body.counts).toMatchObject({ new: 0, alreadyStored: expected.essl.uniquePunches });
    expect(p.body.matching.create).toBe(0);
    const i = await call("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: ids.essl, range: all });
    expect(i.body.counts).toMatchObject({ added: 0, alreadyStored: expected.essl.uniquePunches });
    expect(i.body.employeesCreated).toBe(0);
    expect(await count("SELECT count(*) n FROM raw_punch")).toBe(expected.essl.uniquePunches);
    expect(await count("SELECT count(*) n FROM employee")).toBe(40);
  });

  it("CSV export of the same machine: user picks the machine, same punches are not doubled, broken lines are listed", async () => {
    const u = await upload("essl-export.csv", ids.essl);
    expect(u.body.inspect).toMatchObject({ format: "text", profile: null, hasHeader: true, remembered: false });
    const mapping = u.body.inspect.suggested;
    const machines = (await call("GET", "/machines")).body.machines;
    const mainGate = machines.find((m: any) => m.serial === expected.csv.machineSerial);
    expect(mainGate).toBeTruthy();
    const need = await call("POST", `/uploads/${u.body.upload.id}/preview`, { sourceId: ids.essl, mapping, range: all });
    expect(need.body.needsMachineChoice).toBe(true);
    expect((await call("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: ids.essl, mapping, range: all })).body.error.code).toBe("machine_choice_needed");
    const body = { sourceId: ids.essl, mapping, range: all, machines: { "": { machineId: mainGate.id } } };
    const p = await call("POST", `/uploads/${u.body.upload.id}/preview`, body);
    expect(p.body.counts).toMatchObject({ inRange: expected.csv.uniquePunches, new: 0, alreadyStored: expected.csv.uniquePunches });
    expect(p.body.file.rejectedCount).toBe(2);
    expect(p.body.file.rejected.map((r: any) => r.reason).sort()).toEqual(["date_invalid", "enrolled_missing"]);
    const i = await call("POST", `/uploads/${u.body.upload.id}/import`, body);
    expect(i.body.counts.added).toBe(0);
    expect(await count("SELECT count(*) n FROM raw_punch")).toBe(expected.essl.uniquePunches);
  });

  it("remembers the column match and the machine for next time", async () => {
    const u = await upload("essl-export.csv", ids.essl);
    expect(u.body.inspect.remembered).toBe(true);
    const p = await call("POST", `/uploads/${u.body.upload.id}/preview`, { sourceId: ids.essl, mapping: u.body.inspect.suggested, range: all });
    expect(p.body.needsMachineChoice).toBe(false);
    expect(p.body.machines[0].resolution).toMatchObject({ kind: "linked" });
    await call("DELETE", `/uploads/${u.body.upload.id}`);
  });

  it("date range: counts only the chosen days and says when the file does not cover them", async () => {
    const u = await upload("essl-etimetracklite.mdb", ids.essl);
    const id = u.body.upload.id;
    const r1 = await call("POST", `/uploads/${id}/preview`, { sourceId: ids.essl, range: { preset: "custom", from: "2026-11-20", to: "2026-11-25" } });
    expect(r1.body.coverage).toEqual({ none: false, startsBefore: false, endsAfter: false });
    expect(r1.body.counts.outside).toBeGreaterThan(0);
    expect(r1.body.sample.every((s: any) => s.at >= "2026-11-20" && s.at < "2026-11-26")).toBe(true);
    const r2 = await call("POST", `/uploads/${id}/preview`, { sourceId: ids.essl, range: { preset: "custom", from: "2026-11-01", to: "2026-11-30" } });
    expect(r2.body.coverage.startsBefore).toBe(true);
    const r3 = await call("POST", `/uploads/${id}/preview`, { sourceId: ids.essl, range: { preset: "custom", from: "2027-01-01", to: "2027-01-31" } });
    expect(r3.body.coverage.none).toBe(true);
    expect(r3.body.counts.inRange).toBe(0);
    expect((await call("POST", `/uploads/${id}/preview`, { sourceId: ids.essl, range: { preset: "custom", from: "2026-11-31", to: "2026-12-01" } })).status).toBe(400);
    await call("DELETE", `/uploads/${id}`);
  });

  it("text file in a new source: new machine by name, unmatched numbers, then HR creates employees in bulk", async () => {
    ids.branch = (await call("POST", "/sources", { name: "Branch attlog" })).body.source.id;
    const u = await upload("zk-attlog.dat", ids.branch);
    const mapping = u.body.inspect.suggested;
    expect(mapping).toMatchObject({ hasHeader: false, enrolled: 0, datetime: 1 });
    const body = { sourceId: ids.branch, mapping, range: all, machines: { "": { newName: "Branch door" } } };
    const i = await call("POST", `/uploads/${u.body.upload.id}/import`, body);
    expect(i.body.counts.added).toBe(expected.dat.rows);
    expect(i.body.employeesCreated).toBe(0); // no names or codes in this file: nobody is guessed
    const open = await call("GET", "/enrolments?state=unmatched");
    const branch = open.body.enrolments.filter((e: any) => e.sourceId === ids.branch);
    expect(branch.length).toBe(12);
    const c = await call("POST", "/enrolments/create-employees", { items: branch.map((e: any) => ({ sourceId: ids.branch, enrolled: e.enrolled, code: `BR-${e.enrolled}` })) }, hrCookie);
    expect(c.body.created).toBe(12);
    // same number in two sources stays two people
    const p = await call("GET", "/punches?from=2026-12-02&to=2026-12-02&q=1");
    const people = new Set(p.body.punches.filter((x: any) => x.enrolled === "1").map((x: any) => x.code));
    expect(people).toEqual(new Set(["EMP101", "BR-1"]));
    // again: nothing added
    const u2 = await upload("zk-attlog.dat", ids.branch);
    const i2 = await call("POST", `/uploads/${u2.body.upload.id}/import`, { ...body, mapping: u2.body.inspect.suggested, machines: {} });
    expect(i2.body.counts).toMatchObject({ added: 0, alreadyStored: expected.dat.rows });
  });

  it("ZKTeco Access file: machine by serial, employees with per-source codes", async () => {
    ids.zk = (await call("POST", "/sources", { name: "Branch ZKTeco" })).body.source.id;
    const u = await upload("zkteco-att2000.mdb", ids.zk);
    expect(u.body.inspect.profile).toBe("zkteco");
    // person 4 is in the file with an empty name: shown as "no name", not as an unknown number
    const pv = await call("POST", `/uploads/${u.body.upload.id}/preview`, { sourceId: ids.zk, range: all });
    const four = pv.body.sample.find((s: any) => s.enrolled === "4");
    expect(four).toMatchObject({ inFile: true, name: null });
    expect(pv.body.sample.find((s: any) => s.enrolled === "1")).toMatchObject({ inFile: true, name: "ZK Person 1" });
    const i = await call("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: ids.zk, range: all });
    expect(i.body.counts.added).toBe(expected.zk.punches);
    expect(i.body.employeesCreated).toBe(12);
    const codes = (await pool.query("SELECT code FROM employee WHERE origin_source_id = $1 ORDER BY code", [ids.zk])).rows.map((r) => r.code);
    expect(codes).toContain("S3-1");
    expect((await pool.query("SELECT serial FROM machine WHERE source_id = $1", [ids.zk])).rows[0].serial).toBe(expected.zk.serial);
  });

  it("asks for the password the client set, and never reads without it", async () => {
    const u = await upload("essl-password.mdb", ids.essl);
    expect(u.body.problem.code).toBe("password_needed");
    const wrong = await call("POST", `/uploads/${u.body.upload.id}/inspect`, { sourceId: ids.essl, password: "nope" });
    expect(wrong.body.problem.code).toBe("password_wrong");
    const ok = await call("POST", `/uploads/${u.body.upload.id}/inspect`, { sourceId: ids.essl, password: expected.password.password });
    expect(ok.body.inspect.summary.punches).toBe(expected.password.punchRows);
    expect((await call("POST", `/uploads/${u.body.upload.id}/preview`, { sourceId: ids.essl, range: all })).body.error.code).toBe("password_needed");
    await call("DELETE", `/uploads/${u.body.upload.id}`);
    const logs = (await pool.query("SELECT detail::text d FROM audit_log")).rows.map((r) => r.d).join(" ");
    expect(logs).not.toContain(expected.password.password);
  });

  it("explains unsupported files in plain codes", async () => {
    const sql = await upload("dump.sql", ids.essl, adminCookie, Buffer.from("CREATE TABLE x (a int);"));
    expect(sql.body.problem.code).toBe("sql_dump_later");
    const xls = await upload("old.xls", ids.essl, adminCookie, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4]));
    expect(xls.body.problem.code).toBe("xls_old");
    await call("DELETE", `/uploads/${sql.body.upload.id}`);
    await call("DELETE", `/uploads/${xls.body.upload.id}`);
  });

  it("duplicate codes, unmatched numbers, missing names and leavers are listed for HR", async () => {
    const amb = await call("GET", "/enrolments?state=ambiguous");
    const dup = amb.body.enrolments.find((e: any) => e.enrolled === "99");
    expect(dup.people.map((p: any) => p.code)).toEqual(["EMP141", "EMP142"]);
    // eSSL repeats the code in the name field when no name was entered: that is no name, not a name
    expect(dup.people.map((p: any) => p.name)).toEqual([null, null]);
    const un = await call("GET", "/enrolments?state=unmatched");
    expect(un.body.enrolments.find((e: any) => e.enrolled === "77" && e.sourceId === ids.essl).punches).toBeGreaterThan(0);
    const miss = await call("GET", "/employees?view=missing_names&pageSize=200");
    const missingEssl = miss.body.employees.filter((e: any) => e.code.startsWith("EMP"));
    expect(missingEssl.map((e: any) => e.code).sort()).toEqual(["EMP107", "EMP114", "EMP121", "EMP128", "EMP135"]);
    const saved = await call("POST", "/employees/names", { items: missingEssl.map((e: any) => ({ id: e.id, name: `Named ${e.code}` })) }, hrCookie);
    expect(saved.body.updated).toBe(5);
    const left = await call("GET", "/employees?view=left_punching");
    expect(left.body.employees.map((e: any) => e.code).sort()).toEqual(["EMP138", "EMP139"]);
    expect((await call("POST", "/employees/names", { items: [{ id: missingEssl[0].id, name: "x" }] }, viewerCookie)).status).toBe(403);
  });

  it("HR edits stay: a later import does not overwrite them", async () => {
    const e = (await pool.query("SELECT id FROM employee WHERE code = 'EMP107'")).rows[0];
    expect((await pool.query("SELECT edited_at FROM employee WHERE id = $1", [e.id])).rows[0].edited_at).not.toBeNull();
    const u = await upload("essl-etimetracklite.mdb", ids.essl);
    await call("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: ids.essl, range: all });
    expect((await pool.query("SELECT name FROM employee WHERE id = $1", [e.id])).rows[0].name).toBe("Named EMP107");
  });

  it("raw punches cannot be changed or deleted", async () => {
    await expect(pool.query("UPDATE raw_punch SET enrolled = 'x' WHERE id = (SELECT min(id) FROM raw_punch)")).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM raw_punch")).rejects.toThrow(/append-only/);
  });

  it("an import that fails part-way leaves nothing behind", async () => {
    ids.fail = (await call("POST", "/sources", { name: "Failing" })).body.source.id;
    const before = { punches: await count("SELECT count(*) n FROM raw_punch"), machines: await count("SELECT count(*) n FROM machine"),
      batches: await count("SELECT count(*) n FROM import_batch"), employees: await count("SELECT count(*) n FROM employee") };
    // test-only fault: the database refuses one punch near the end of the file
    await pool.query(`CREATE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.enrolled = '12' AND NEW.punch_at > '2026-12-13' THEN RAISE EXCEPTION 'simulated failure'; END IF; RETURN NEW; END $$`);
    await pool.query("CREATE TRIGGER test_fail BEFORE INSERT ON raw_punch FOR EACH ROW EXECUTE FUNCTION test_fail()");
    const u = await upload("zkteco-att2000.mdb", ids.fail);
    const r = await call("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: ids.fail, range: all });
    expect(r.status).toBe(500);
    expect(await count("SELECT count(*) n FROM raw_punch")).toBe(before.punches);
    expect(await count("SELECT count(*) n FROM machine")).toBe(before.machines);
    expect(await count("SELECT count(*) n FROM import_batch")).toBe(before.batches);
    expect(await count("SELECT count(*) n FROM employee")).toBe(before.employees);
    await pool.query("DROP TRIGGER test_fail ON raw_punch; DROP FUNCTION test_fail()");
    // the same upload can be imported once the fault is gone; punches already stored from another source's file stay single
    const ok = await call("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: ids.fail, range: all });
    expect(ok.status).toBe(200);
    expect(ok.body.counts.added).toBe(0); // same machine serial already in "Branch ZKTeco": nothing doubled
  });

  it("imports 100,000 punches in under 30 seconds", async () => {
    ids.big = (await call("POST", "/sources", { name: "Load test" })).body.source.id;
    const lines = ["User Id,Log Date"];
    for (let i = 0; i < 100_000; i++) {
      const d = 1 + (i % 28), h = 6 + (i % 14), m = i % 60, s = Math.floor(i / 60) % 60;
      lines.push(`${1 + (i % 1000)},${String(d).padStart(2, "0")}-10-2026 ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`);
    }
    const unique = new Set(lines.slice(1)).size;
    const t0 = Date.now();
    const u = await upload("big.csv", ids.big, adminCookie, Buffer.from(lines.join("\n")));
    const body = { sourceId: ids.big, mapping: u.body.inspect.suggested, range: all, machines: { "": { newName: "Load gate" } } };
    const i = await call("POST", `/uploads/${u.body.upload.id}/import`, body);
    const seconds = (Date.now() - t0) / 1000;
    // kept for the phase report (vitest hides console output of passing tests)
    appendFileSync(join(repo, ".dev", "perf.log"), `${new Date().toISOString()} import 100000 rows: ${seconds.toFixed(1)} s (${unique} unique)\n`);
    expect(i.body.counts.added).toBe(unique);
    expect(seconds).toBeLessThan(30);
  }, 120_000);
});

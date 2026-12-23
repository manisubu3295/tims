// Employee lists from Excel, different rules for some people, overtime limits, suggested shifts and company details, through the API.
// Calendar: 2026-11-02 is a Monday; the default pay group is weekly from Monday.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createPool, loadConnection, migrate } from "@tims/db";
import { createApp } from "../src/app";
import { toXlsx } from "../../web/src/export";

const connFile = join(__dirname, "..", "..", "..", ".dev", "connection.json");
const FILE = { "content-type": "application/octet-stream" };

describe.skipIf(!existsSync(connFile))("people and rules (needs dev db)", () => {
  let app: NestFastifyApplication, pool: Pool, admin: Pool, dbName: string, dataDir: string, adminCookie = "", hrCookie = "", viewerCookie = "";
  async function call(method: string, url: string, body?: unknown, cookie = adminCookie, extra: Record<string, string> = {}) {
    const r = await app.getHttpAdapter().getInstance().inject({ method: method as any, url: `/api/v1${url}`, payload: body as any, headers: { "x-tims-request": "1", ...(cookie ? { cookie } : {}), ...extra } });
    const set = r.cookies.find((c) => c.name === "tims_sid");
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, cookie: set ? `tims_sid=${set.value}` : "" };
  }
  const ok = async (method: string, url: string, body?: unknown, cookie = adminCookie) => { const r = await call(method, url, body, cookie); expect(r.status, `${method} ${url} ${JSON.stringify(r.body)}`).toBeLessThan(300); return r.body; };
  async function user(username: string, role: string) {
    const c = await ok("POST", "/users", { username, displayName: username, role }), l = await call("POST", "/auth/login", { username, password: c.temporaryPassword }, "");
    await call("POST", "/auth/password", { currentPassword: c.temporaryPassword, newPassword: `${username}-new-pass-1` }, l.cookie); return l.cookie;
  }
  const open = async (text: string | Buffer, name = "staff.csv") => { const r = await call("POST", "/employees/import", Buffer.from(text), hrCookie, { ...FILE, "x-file-name": name }); expect(r.status, JSON.stringify(r.body)).toBe(201); return r.body; };
  const plan = (l: any) => ({ headerRow: l.headerRow, columns: l.columns, dateOrder: l.dateOrder, ...(l.container ? { container: l.container } : {}) });
  const people = async () => Object.fromEntries((await ok("GET", "/employees/export", undefined, hrCookie)).employees.map((e: any) => [e.code, e]));

  beforeAll(async () => {
    const owner = loadConnection(connFile, "owner"), cfg = loadConnection(connFile, "app");
    admin = new Pool({ ...owner, database: "postgres", max: 1 }); dbName = `tims_test_people_${process.pid}`;
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin.query(`CREATE DATABASE ${dbName} OWNER ${cfg.user} TEMPLATE template0`);
    pool = createPool({ ...cfg, database: dbName }, 5); await migrate(pool); dataDir = mkdtempSync(join(tmpdir(), "tims-people-"));
    app = await createApp({ pool, webDir: null, port: 0, quiet: true, dataDir });
    adminCookie = (await call("POST", "/setup", { company: { name: "Sample Textiles" }, admin: { username: "owner", displayName: "Owner", password: "monsoon-ledger-42" } }, "")).cookie;
    hrCookie = await user("priya.hr", "hr"); viewerCookie = await user("ravi.view", "viewer");
  });
  afterAll(async () => { await app?.close(); await pool?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin?.end(); });

  it("adding one employee by hand keeps the site and the pay group", async () => {
    const g = (await ok("POST", "/settings/pay-groups", { name: "Monthly staff", frequency: "monthly" })).id;
    await ok("POST", "/employees", { code: "H1", name: "Devi", site: "Unit 2", payGroupId: g }, hrCookie);
    expect((await people()).H1).toMatchObject({ site: "Unit 2", payGroup: "Monthly staff" });
  });

  it("a list with a title above the headings: adds, updates, leaves out bad rows, and an empty cell clears nothing", async () => {
    const l = await open(["Staff list of November,,,,,,", "Emp Code,Employee Name,Department,Branch,Pay Group,Date of Joining,Leaving Date", "h1,Devi Raman,,,,,", "007,Arun,Packing,Unit 1,monthly staff,05/11/2025,",
      "K2,Mala,Packing,Unit 1,,13-02-2024,30-10-2026", ",No Code,,,,,", "007,Twice,,,,,", "K3,Bad Date,,,,31/02/2026,", "K4,Backwards,,,,01/05/2026,01/04/2026", "K5,No Group,,,Night club,,", ",,,,,,"].join("\r\n"));
    expect([l.headerRow, l.columns, l.dateOrder]).toEqual([1, { code: 0, name: 1, department: 2, site: 3, payGroup: 4, joinedOn: 5, leftOn: 6 }, "DMY"]);
    const c = await ok("POST", `/employees/import/${l.id}/check`, plan(l), hrCookie);
    expect([c.add, c.update, c.same, c.problems.map((p: any) => [p.row, p.problem])]).toEqual([2, 1, 0, [[6, "no_code"], [7, "repeated"], [8, "bad_date"], [9, "left_before_joined"], [10, "unknown_pay_group"]]]);
    expect(Object.keys(await people())).toEqual(["H1"]);                                                    // checking changes nothing
    expect(await ok("POST", `/employees/import/${l.id}/apply`, plan(l), hrCookie)).toEqual({ added: 2, updated: 1, leftOut: 5 });
    const p = await people();
    expect(p.H1).toMatchObject({ name: "Devi Raman", site: "Unit 2", payGroup: "Monthly staff" });
    expect(p["007"]).toMatchObject({ name: "Arun", department: "Packing", payGroup: "Monthly staff", joinedOn: "2025-11-05", status: "active" });
    expect(p.K2).toMatchObject({ joinedOn: "2024-02-13", leftOn: "2026-10-30", status: "left" });
    expect((await call("POST", `/employees/import/${l.id}/apply`, plan(l), hrCookie)).status).toBeGreaterThanOrEqual(400);   // the file is gone
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([]);
  });

  it("the downloaded Excel list, brought back unchanged, changes nothing; one edit changes one person", async () => {
    const all = Object.values(await people()) as any[], F = ["code", "name", "department", "site", "payGroup", "joinedOn", "leftOn"];
    for (const labels of [["Employee code", "Name", "Department", "Site", "Pay group", "Joined on", "Left on"], ["பணியாளர் குறியீடு", "பெயர்", "துறை", "இடம்", "சம்பளக் குழு", "சேர்ந்த தேதி", "விலகிய தேதி"]]) {
      const file = async (rows: any[]) => Buffer.from(await toXlsx({ title: "Employees", subtitle: "", plain: true, columns: labels.map((label) => ({ label, kind: "text" as const })), rows: rows.map((e) => F.map((f) => e[f] ?? "")) }).arrayBuffer());
      const l = await open(await file(all), "employees.xlsx");
      expect(l.columns).toEqual({ code: 0, name: 1, department: 2, site: 3, payGroup: 4, joinedOn: 5, leftOn: 6 });
      expect(await ok("POST", `/employees/import/${l.id}/check`, plan(l), hrCookie)).toMatchObject({ add: 0, update: 0, same: 3, problemCount: 0 });
      const l2 = await open(await file(all.map((e) => (e.code === "007" ? { ...e, department: "Cutting" } : e))), "employees.xlsx");
      expect((await ok("POST", `/employees/import/${l2.id}/check`, plan(l2), hrCookie)).sample).toEqual([{ row: all.findIndex((e) => e.code === "007") + 2, code: "007", isNew: false, changes: [{ field: "department", from: "Packing", to: "Cutting" }] }]);
    }
  });

  it("refuses files it cannot use, and people without the right", async () => {
    for (const [text, name, code] of [["", "a.csv", "empty_file"], ["\u00d0\u00cf\u0011\u00e0 old", "a.xls", "xls_old"]] as const) {
      const r = await call("POST", "/employees/import", Buffer.from(text, "latin1"), hrCookie, { ...FILE, "x-file-name": name }); expect([r.status, r.body.error.code]).toEqual([422, code]);
    }
    expect((await call("POST", "/employees/import", Buffer.from("a"), viewerCookie, { ...FILE, "x-file-name": "a.csv" })).status).toBe(403);
    expect((await call("GET", "/employees/export", undefined, viewerCookie)).status).toBe(403);
    const l = await open("Code,Name\r\nZ1,Zed");
    expect((await call("POST", `/employees/import/${l.id}/check`, { ...plan(l), columns: { ...l.columns, code: null } }, hrCookie)).status).toBe(400);
  });

  it("company name: changed by the Admin, shown on reports, never empty", async () => {
    await ok("PUT", "/settings/company", { name: "Sample Knits", address: "12 Mill Road" });
    expect(await ok("GET", "/settings/company")).toEqual({ name: "Sample Knits", address: "12 Mill Road" });
    expect((await ok("GET", "/reports/daily?from=2026-11-02&to=2026-11-02")).company).toBe("Sample Knits");
    expect((await call("PUT", "/settings/company", { name: " " })).status).toBe(400);
    expect((await call("PUT", "/settings/company", { name: "Mine" }, hrCookie)).status).toBe(403);
  });

  describe("with punches", () => {
    const at = async (code: string, day: string) => (await ok("GET", `/timesheet?from=${day}&to=${day}&q=${code}`)).employees.find((e: any) => e.employee.code === code).days[0];
    beforeAll(async () => {
      // 007 and P2: 08:00 to 20:00 for 26 days from Monday 2 November: 4 h overtime a day beyond 8 h
      const src = (await ok("POST", "/sources", { name: "Office" })).source.id, rows = ["Card No,Name,Date Time"];
      for (const who of ["007", "P2"]) for (let d = 2; d <= 27; d++) for (const t of ["08:00:00", "20:00:00"]) rows.push(`${who},${who},2026-11-${String(d).padStart(2, "0")} ${t}`);
      const u = await call("POST", `/uploads?sourceId=${src}`, Buffer.from(rows.join("\r\n")), hrCookie, { ...FILE, "x-file-name": "p.csv" });
      await ok("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: src, range: { preset: "all" }, machines: { "": { newName: "Gate" } }, mapping: { hasHeader: true, enrolled: 0, name: 1, datetime: 2, date: null, time: null, code: null, machine: null, direction: null, dateOrder: "YMD" } }, hrCookie);
      const known = await people();
      for (const code of ["007", "P2"]) {
        if (!known[code]) await ok("POST", "/employees", { code, name: code }, hrCookie);
        const id = (await pool.query("SELECT id FROM employee WHERE code = $1", [code])).rows[0].id;
        await pool.query("UPDATE enrolment SET employee_id = $1, state = 'linked', suggested_employee_id = NULL WHERE enrolled IN ($2, ltrim($2, '0'))", [id, code]);
      }
      await pool.query("UPDATE employee SET pay_group_id = NULL, department = CASE code WHEN '007' THEN 'Packing' END WHERE code IN ('007', 'P2')");
      const m = (await ok("GET", "/machines")).machines[0].id; await ok("POST", `/machines/${m}/complete`, { until: "2026-12-01 23:59:59", reason: "test" });
    });

    it("suggests the times people work, and says when a shift already has them", async () => {
      const one = async () => (await ok("GET", "/settings/shifts/suggested")).suggestions;
      expect(await one()).toEqual([{ start: "08:00", end: "20:00", crossesMidnight: false, days: 52, people: 2, share: 1, exists: false }]);
      expect((await call("GET", "/settings/shifts/suggested", undefined, hrCookie)).status).toBe(403);
      await ok("POST", "/settings/shifts", { name: "Long", start: "08:00", end: "20:00", crossesMidnight: false });
      expect((await one())[0].exists).toBe(true);
    });

    it("a department's own rules: from their date, for its people only, whatever the spelling, until stopped", async () => {
      const put = (b: object, cookie = adminCookie) => call("PUT", "/settings/rules", { scope: "department", scopeValue: "packing", ...b }, cookie);
      expect((await put({ effectiveFrom: "2026-11-09", rules: { weeklyOffDays: [2], overtime: { requireApproval: false } }, replace: true })).status).toBe(200);
      expect([(await at("007", "2026-11-03")).weeklyOff, (await at("007", "2026-11-10")).weeklyOff, (await at("P2", "2026-11-10")).weeklyOff]).toEqual([false, true, false]);   // Tuesdays
      expect([(await at("007", "2026-11-11")).otApprovedMinutes, (await at("P2", "2026-11-11")).otApprovedMinutes]).toEqual([240, null]);
      // the same date again, spelled differently: replaced, not merged, and still one department
      await put({ scopeValue: "PACKING", effectiveFrom: "2026-11-09", rules: { weeklyOffDays: [3] }, replace: true });
      expect([(await at("007", "2026-11-10")).weeklyOff, (await at("007", "2026-11-11")).weeklyOff, (await at("007", "2026-11-12")).otApprovedMinutes]).toEqual([false, true, null]);
      await put({ effectiveFrom: "2026-11-16", rules: {}, replace: true });
      expect([(await at("007", "2026-11-18")).weeklyOff, (await at("007", "2026-11-22")).weeklyOff]).toEqual([false, true]);       // Wednesday, Sunday
      expect((await ok("GET", "/settings/rules")).history.filter((h: any) => h.scope === "department").map((h: any) => h.scopeValue)).toEqual(["packing", "packing"]);
      expect((await put({ effectiveFrom: "2026-11-16", rules: {} }, hrCookie)).status).toBe(403);
      expect((await put({ scopeValue: "", effectiveFrom: "2026-11-16", rules: {} })).status).toBe(400);
      expect((await put({ scope: "company", scopeValue: "", effectiveFrom: "2026-11-16", rules: {}, replace: true })).status).toBe(400);   // the company's rules cannot be emptied
      expect(await ok("GET", "/settings/people-groups")).toEqual({ departments: ["Packing"], sites: ["Unit 1", "Unit 2"] });
    });

    it("overtime limits: a day over goes to HR; a week over is listed before approval; nothing is cut", async () => {
      await ok("PUT", "/settings/rules", { effectiveFrom: "2026-11-23", rules: { overtime: { maxDailyMinutes: 180, maxWeeklyMinutes: 1140, requireApproval: false } } });
      const d = await at("P2", "2026-11-24");
      expect([d.otMinutes, d.otApprovedMinutes, d.exceptions.map((e: any) => e.code)]).toEqual([240, null, ["ot_over_limit"]]);
      const group = (await ok("GET", "/periods")).payGroup.id;
      const c = await ok("GET", `/periods/check?payGroupId=${group}&from=2026-11-23`);                            // five days of 4 h = 20 h, over 19 h
      expect(c.overWeekly.map((x: any) => [x.code, x.from, x.otMinutes, x.limit])).toEqual([["007", "2026-11-23", 1200, 1140], ["P2", "2026-11-23", 1200, 1140]]);
      expect((await ok("GET", `/periods/check?payGroupId=${group}&from=2026-11-16`)).overWeekly).toEqual([]);
      await ok("PUT", "/settings/rules", { effectiveFrom: "2026-11-23", rules: { overtime: { maxDailyMinutes: null, maxWeeklyMinutes: null } } });
      expect((await at("P2", "2026-11-24")).otApprovedMinutes).toBe(240);
    });
  });
});

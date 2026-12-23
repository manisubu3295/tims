// Bulk corrections, the shift roster, leave balances, the yearly report and the company address, against a real database.
// 2026-11-02 is a Monday; the default pay group is weekly from Monday.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createPool, loadConnection, migrate } from "@tims/db";
import { createApp } from "../src/app";

const connFile = join(__dirname, "..", "..", "..", ".dev", "connection.json");

describe.skipIf(!existsSync(connFile))("bulk corrections, roster, leave, yearly report (needs dev db)", () => {
  let app: NestFastifyApplication, pool: Pool, admin: Pool, dbName: string, adminCookie = "", hrCookie = "", viewer = "";
  const id: Record<string, string> = {};
  async function call(method: string, url: string, body?: unknown, cookie = hrCookie, extra: Record<string, string> = {}) {
    const r = await app.getHttpAdapter().getInstance().inject({ method: method as any, url: `/api/v1${url}`, payload: body as any, headers: { ...(method !== "GET" ? { "x-tims-request": "1" } : {}), ...(cookie ? { cookie } : {}), ...extra } });
    const set = r.cookies.find((c) => c.name === "tims_sid");
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, cookie: set ? `tims_sid=${set.value}` : "" };
  }
  async function user(username: string, role: string) {
    const c = await call("POST", "/users", { username, displayName: username, role }, adminCookie);
    const l = await call("POST", "/auth/login", { username, password: c.body.temporaryPassword }, "");
    await call("POST", "/auth/password", { currentPassword: c.body.temporaryPassword, newPassword: `${username}-new-pass-1` }, l.cookie);
    return l.cookie;
  }
  const day = async (code: string, date: string) => (await call("GET", `/timesheet?from=${date}&to=${date}&q=${code}`)).body.employees[0].days[0];
  const plan = async (code: string, date: string) => (await call("GET", `/roster?from=${date}&to=${date}&q=${code}`)).body.employees[0].days[0];

  beforeAll(async () => {
    const owner = loadConnection(connFile, "owner"), cfg = loadConnection(connFile, "app");
    admin = new Pool({ ...owner, database: "postgres", max: 1 });
    dbName = `tims_test_roster_${process.pid}`;
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${cfg.user} TEMPLATE template0`);
    pool = createPool({ ...cfg, database: dbName }, 5);
    await migrate(pool);
    app = await createApp({ pool, webDir: null, port: 0, quiet: true, dataDir: mkdtempSync(join(tmpdir(), "tims-ro-data-")) });
    adminCookie = (await call("POST", "/setup", { company: { name: "Sample Textiles", address: "12 Mill Road\nTiruppur" }, admin: { username: "owner", displayName: "Owner", password: "monsoon-ledger-42" } }, "")).cookie;
    hrCookie = await user("priya.hr", "hr"); viewer = await user("ravi.view", "viewer");
    const src = (await call("POST", "/sources", { name: "Head office" }, adminCookie)).body.source.id;
    const rows = [
      // 1: only in-punches on Mon and Tue. 2: night shift Mon into Tue, morning on Tue
      ["1", "Asha", "2026-11-02 09:00:00"], ["1", "Asha", "2026-11-03 09:01:00"],
      ["2", "Bala", "2026-11-02 21:58:00"], ["2", "Bala", "2026-11-03 06:03:00"], ["2", "Bala", "2026-11-03 13:55:00"], ["2", "Bala", "2026-11-03 22:02:00"],
      ["3", "Chitra", "2026-11-08 09:00:00"], ["3", "Chitra", "2026-11-08 18:00:00"], ["3", "Chitra", "2026-12-01 09:00:00"], ["3", "Chitra", "2026-12-01 18:00:00"],
    ];
    const u = await call("POST", `/uploads?sourceId=${src}`, Buffer.from(["Card No,Name,Date Time", ...rows.map((r) => r.join(","))].join("\r\n")), hrCookie, { "content-type": "application/octet-stream", "x-file-name": "a.csv" });
    const i = await call("POST", `/uploads/${u.body.upload.id}/import`, { sourceId: src, range: { preset: "all" }, machines: { "": { newName: "Gate" } },
      mapping: { hasHeader: true, enrolled: 0, name: 1, datetime: 2, date: null, time: null, code: null, machine: null, direction: null, dateOrder: "YMD" } });
    expect(i.status, JSON.stringify(i.body)).toBe(200);
    for (const e of (await pool.query("SELECT id, name FROM employee")).rows) id[e.name] = e.id;
    for (const [n, s, e, x] of [["General", "09:00", "18:00", false], ["Night", "22:00", "06:00", true], ["Evening", "14:00", "22:00", false]] as const)
      id[n] = (await call("POST", "/settings/shifts", { name: n, start: s, end: e, crossesMidnight: x }, adminCookie)).body.id;
    await call("POST", "/settings/shift-assignments", { scope: "company", kind: "fixed", shiftIds: [id.General], effectiveFrom: "2026-01-01" }, adminCookie);
  });
  afterAll(async () => { await app?.close(); await pool?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin?.end(); });

  it("a Supervisor corrects days and reads reports, and is refused everything else", async () => {
    const sup = await user("site.super", "supervisor");
    const get = async (p: string) => (await call("GET", p, undefined, sup)).status;
    expect((await call("GET", "/reports/daily?from=2026-11-02&to=2026-11-02", undefined, sup)).body.rows.find((r: any) => r.name === "Asha").employeeId).toBe(id.Asha);
    const c = await call("POST", "/corrections", { kind: "add_punch", employeeId: id.Asha, day: "2026-11-02", punchAt: "2026-11-02 18:00", reason: "Forgot" }, sup);
    expect(c.status).toBe(201);
    expect((await call("POST", `/corrections/${c.body.id}/revoke`, { reason: "Test" }, sup)).status).toBe(200);
    // overtime is money: only someone who approves may allow it, or take it back
    const ot = { kind: "approve_ot", employeeId: id.Asha, day: "2026-11-02", otMinutes: 60, reason: "x" };
    expect((await call("POST", "/corrections", ot, sup)).status).toBe(403);
    const by = await call("POST", "/corrections", ot);
    expect(by.status).toBe(201);
    expect((await call("POST", `/corrections/${by.body.id}/revoke`, { reason: "x" }, sup)).status).toBe(403);
    expect((await call("POST", "/corrections/bulk-revoke", { ids: [by.body.id], reason: "x" }, sup)).status).toBe(403);
    expect((await call("POST", `/corrections/${by.body.id}/revoke`, { reason: "x" })).status).toBe(200);
    expect((await call("PUT", "/roster", { changes: [{ employeeId: id.Asha, day: "2026-11-02", plan: "off" }] }, sup)).status).toBe(403);
    expect((await call("POST", "/settings/shifts", { name: "X", start: "09:00", end: "18:00", crossesMidnight: false }, sup)).status).toBe(403);
    for (const p of ["/users", "/audit", "/salary/runs", "/employees/export"]) expect(await get(p), p).toBe(403);
    const u = await call("POST", `/uploads?sourceId=${(await pool.query("SELECT id FROM source")).rows[0].id}`, Buffer.from("Card No,Name,Date Time\r\n1,Asha,2026-11-02 09:00:00"), sup, { "content-type": "application/octet-stream", "x-file-name": "b.csv" });
    expect(u.status, JSON.stringify(u.body)).toBe(201);
  });

  it("adds many missing punches at once, and takes them all back", async () => {
    expect((await day("Asha", "2026-11-02")).status).toBe("exception");
    const items = ["2026-11-02", "2026-11-03"].map((d) => ({ employeeId: id.Asha, day: d, punchAt: `${d} 18:00`, direction: "out" }));
    expect((await call("POST", "/corrections/bulk", { kind: "add_punch", items, reason: "Machine off" }, viewer)).status).toBe(403);
    expect((await call("POST", "/corrections/bulk", { kind: "add_punch", items: [items[0], items[0]], reason: "x" })).status).toBe(400);
    expect((await call("POST", "/corrections/bulk", { kind: "add_punch", items: [{ ...items[0], punchAt: "2026-11-09 18:00" }], reason: "x" })).status).toBe(400);
    const r = await call("POST", "/corrections/bulk", { kind: "add_punch", items, reason: "Machine off" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.ids).toHaveLength(2);
    expect(await day("Asha", "2026-11-02")).toMatchObject({ status: "present", payableMinutes: 540 });
    expect((await day("Asha", "2026-11-03")).status).toBe("present");
    expect((await call("POST", "/corrections/bulk-revoke", { ids: r.body.ids, reason: "Mistake" })).body).toEqual({ withdrawn: 2 });
    expect((await day("Asha", "2026-11-02")).status).toBe("exception");
    expect((await call("POST", "/corrections/bulk-revoke", { ids: r.body.ids, reason: "Mistake" })).status).toBe(409);
  });

  it("marks many days; one unknown person refuses them all", async () => {
    const items = [{ employeeId: id.Asha, day: "2026-11-02" }, { employeeId: id.Asha, day: "2026-11-03" }];
    expect((await call("POST", "/corrections/bulk", { kind: "set_status", status: "present", items: [...items, { employeeId: "00000000-0000-4000-8000-000000000009", day: "2026-11-02" }], reason: "x" })).status).toBe(404);
    expect((await day("Asha", "2026-11-02")).status).toBe("exception");
    expect((await call("POST", "/corrections/bulk", { kind: "set_status", status: "present", items, reason: "Seen at work" })).status).toBe(201);
    expect((await day("Asha", "2026-11-03")).status).toBe("present");
  });

  it("the roster decides the shift, and a night shift keeps its punches whichever days are asked for", async () => {
    const changes = [{ employeeId: id.Bala, day: "2026-11-02", plan: "shift", shiftId: id.Night }, { employeeId: id.Bala, day: "2026-11-03", plan: "shift", shiftId: id.Evening }];
    expect((await call("PUT", "/roster", { changes }, viewer)).status).toBe(403);
    expect((await call("PUT", "/roster", { changes })).body).toEqual({ saved: 2 });
    expect(await day("Bala", "2026-11-02")).toMatchObject({ shiftIds: [id.Night], firstIn: "2026-11-02 21:58:00", lastOut: "2026-11-03 06:03:00", status: "present" });
    // asked for alone, Tuesday must not take Monday night's out-punch
    expect(await day("Bala", "2026-11-03")).toMatchObject({ shiftIds: [id.Evening], firstIn: "2026-11-03 13:55:00", lastOut: "2026-11-03 22:02:00", status: "present" });
    expect(await plan("Bala", "2026-11-02")).toMatchObject({ planned: true, off: false, shiftIds: [id.Night] });
    expect(await plan("Bala", "2026-11-04")).toMatchObject({ planned: false, shiftIds: [id.General] });
  });

  it("a planned Sunday is a working day; a planned day off is a weekly off; usual goes back", async () => {
    expect((await day("Chitra", "2026-11-08")).status).toBe("weekly_off");
    await call("PUT", "/roster", { changes: [{ employeeId: id.Chitra, day: "2026-11-08", plan: "shift", shiftId: id.General }, { employeeId: id.Chitra, day: "2026-11-09", plan: "off" }] });
    expect(await day("Chitra", "2026-11-08")).toMatchObject({ status: "present", otMinutes: 0 });
    expect((await day("Chitra", "2026-11-09")).status).toBe("weekly_off");
    await call("PUT", "/roster", { changes: [{ employeeId: id.Chitra, day: "2026-11-09", plan: "usual" }] });
    expect((await day("Chitra", "2026-11-09")).status).toBe("absent");
  });

  it("copies a week, keeps days already planned, and counts people per shift", async () => {
    await call("PUT", "/roster", { changes: [{ employeeId: id.Bala, day: "2026-11-10", plan: "off" }] });
    const r = await call("POST", "/roster/copy", { from: "2026-11-02", to: "2026-11-08", target: "2026-11-09" });
    expect(r.body).toEqual({ copied: 2 });           // Bala Monday, Chitra Sunday; Bala Tuesday already had a plan
    expect(await plan("Bala", "2026-11-09")).toMatchObject({ planned: true, shiftIds: [id.Night] });
    expect(await plan("Bala", "2026-11-10")).toMatchObject({ planned: true, off: true });
    const c = (await call("GET", "/roster?from=2026-11-09&to=2026-11-15")).body.coverage;
    expect(c[0]).toMatchObject({ shifts: { [id.Night!]: 1, [id.General!]: 2 }, off: 0 });
    expect(c[6]).toMatchObject({ shifts: { [id.General!]: 1 }, off: 2 });
    expect((await call("POST", "/roster/copy", { from: "2026-11-02", to: "2026-11-08", target: "2026-11-05" })).status).toBe(400);
  });

  it("a locked week refuses roster and bulk changes", async () => {
    const g = (await call("GET", "/periods")).body.payGroup.id;
    const l = await call("POST", "/periods/lock", { payGroupId: g, from: "2026-11-02", overrideReason: "test" }, adminCookie);
    expect(l.status, JSON.stringify(l.body)).toBe(200);
    expect((await call("PUT", "/roster", { changes: [{ employeeId: id.Bala, day: "2026-11-02", plan: "off" }] })).status).toBe(409);
    expect((await call("POST", "/corrections/bulk", { kind: "set_status", status: "absent", items: [{ employeeId: id.Asha, day: "2026-11-02" }, { employeeId: id.Asha, day: "2026-11-12" }], reason: "x" })).status).toBe(409);
    expect((await day("Asha", "2026-11-12")).overridden).toBe(false);
  });

  it("leave: monthly credit, carry-forward and opening balances", async () => {
    const T = { name: "Earned leave", paid: true, yearlyDays: 12, accrual: "monthly", carryMax: 5 };
    expect((await call("POST", "/settings/leave-types", T, adminCookie)).status).toBe(400);        // carrying needs a first year
    const t = (await call("POST", "/settings/leave-types", { ...T, balanceFrom: 2025 }, adminCookie)).body.id;
    await pool.query("UPDATE employee SET joined_on = '2025-07-01' WHERE id = $1", [id.Asha]);
    const get = async (year: number) => (await call("GET", `/leave/balances?employeeId=${id.Asha}&year=${year}`)).body;
    expect((await get(2025)).balances[0]).toMatchObject({ credited: 6, carried: 0, left: 6 });
    expect((await get(2026)).balances[0]).toMatchObject({ carried: 5 });
    expect((await call("POST", "/leave/adjust", { employeeId: id.Asha, typeId: t, year: 2025, days: -3, reason: "Taken before TIMS" }, viewer)).status).toBe(403);
    expect((await call("POST", "/leave/adjust", { employeeId: id.Asha, typeId: t, year: 2025, days: -3, reason: "Taken before TIMS" })).status).toBe(201);
    expect((await get(2026)).balances[0]).toMatchObject({ carried: 3 });
    expect((await get(2025)).adjustments).toMatchObject([{ days: -3, reason: "Taken before TIMS" }]);
    const rep = (await call("GET", "/reports/leave?from=2025-01-01&to=2025-12-31")).body;
    expect(rep.rows.find((x: any) => x.name === "Asha")).toMatchObject({ type: "Earned leave", credited: 6, adjusted: -3, taken: 0, left: 3 });
  });

  it("yearly report adds up to the monthly one; the address is on every report", async () => {
    const y = (await call("GET", "/reports/yearly?from=2026-01-01&to=2026-12-31")).body;
    expect(y.address).toBe("12 Mill Road\nTiruppur");
    expect(y.months).toHaveLength(12);
    const nov = (await call("GET", "/reports/summary?from=2026-11-01&to=2026-11-30")).body.rows;
    for (const r of y.rows) {
      const m = nov.find((x: any) => x.code === r.code);
      for (const k of ["presentDays", "absentDays", "payableMinutes", "lateDays"]) expect(r.months[10][k], `${r.name} ${k}`).toBe(m[k]);
      expect(r.months.reduce((a: number, x: any) => a + (x?.presentDays ?? 0), 0)).toBe(r.presentDays);
    }
    expect((await call("GET", "/reports/yearly?from=2025-01-01&to=2026-12-31")).status).toBe(400);
    expect((await call("GET", "/reports/summary?from=2026-01-01&to=2026-12-31")).status).toBe(400);
    const ro = (await call("GET", "/reports/roster?from=2026-11-09&to=2026-11-15")).body;
    expect(ro.rows.find((x: any) => x.name === "Bala").days[0]).toMatchObject({ shift: "Night", off: false });
  });
});

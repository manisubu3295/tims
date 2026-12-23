// Phase 3 through the API, against a real database: the cases that need storage (sources, machines, imports, locks).
// Calendar: 2026-11-02 is a Monday; the default pay group is weekly from Monday.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createPool, loadConnection, migrate } from "@tims/db";
import { createApp } from "../src/app";
import { absentRuns } from "../src/timesheet/timesheet.controller";

const repo = join(__dirname, "..", "..", "..");
const connFile = join(repo, ".dev", "connection.json");
const hasDb = existsSync(connFile);

type Res = { status: number; body: any; cookie?: string };
const MAP = (machine: boolean) => ({ hasHeader: true, enrolled: 0, name: 1, datetime: 2, date: null, time: null, code: null,
  machine: machine ? 3 : null, direction: null, dateOrder: "YMD" });

describe.skipIf(!hasDb)("Phase 3: timesheets through the API (needs dev db)", () => {
  let app: NestFastifyApplication, pool: Pool, admin: Pool, dbName: string;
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
  async function user(username: string, role: string) {
    const c = await call("POST", "/users", { username, displayName: username, role });
    const l = await call("POST", "/auth/login", { username, password: c.body.temporaryPassword }, "");
    await call("POST", "/auth/password", { currentPassword: c.body.temporaryPassword, newPassword: `${username}-new-pass-1` }, l.cookie);
    return l.cookie!;
  }
  /** Import punch rows [card, name, "YYYY-MM-DD HH:MM:SS", machine?] as a CSV file. */
  async function importCsv(sourceId: string, rows: string[][], machines: Record<string, unknown>, cookie = hrCookie) {
    const withMachine = rows[0]!.length === 4;
    const csv = [withMachine ? "Card No,Name,Date Time,Machine" : "Card No,Name,Date Time", ...rows.map((r) => r.join(","))].join("\r\n");
    const u = await call("POST", `/uploads?sourceId=${sourceId}`, Buffer.from(csv), cookie,
      { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent("punches.csv") });
    expect(u.status).toBe(201);
    const i = await call("POST", `/uploads/${u.body.upload.id}/import`, { sourceId, mapping: MAP(withMachine), range: { preset: "all" }, machines }, cookie);
    expect(i.status, JSON.stringify(i.body)).toBe(200);
    return i.body;
  }
  const day = async (code: string, date: string, cookie = hrCookie) => {
    const r = await call("GET", `/timesheet?from=${date}&to=${date}&q=${encodeURIComponent(code)}`, undefined, cookie);
    expect(r.status).toBe(200);
    const e = r.body.employees.find((x: any) => x.employee.code === code);
    return e?.days[0];
  };
  const machineId = async (name: string) => (await call("GET", "/machines")).body.machines.find((m: any) => m.name === name).id;
  const empId = async (code: string) => (await pool.query("SELECT id FROM employee WHERE code = $1", [code])).rows[0].id;

  beforeAll(async () => {
    const owner = loadConnection(connFile, "owner"), appCfg = loadConnection(connFile, "app");
    admin = new Pool({ ...owner, database: "postgres", max: 1 });
    dbName = `tims_test_timesheet_${process.pid}`;
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${appCfg.user} TEMPLATE template0`);
    pool = createPool({ ...appCfg, database: dbName }, 5);
    await migrate(pool);
    app = await createApp({ pool, webDir: null, port: 0, quiet: true, dataDir: mkdtempSync(join(tmpdir(), "tims-ts-data-")) });
    const s = await call("POST", "/setup", { company: { name: "Sample Textiles" }, admin: { username: "owner", displayName: "Owner", password: "monsoon-ledger-42" } }, "");
    adminCookie = s.cookie!;
    hrCookie = await user("priya.hr", "hr");
    viewerCookie = await user("ravi.view", "viewer");
    ids.head = (await call("POST", "/sources", { name: "Head office" })).body.source.id;
    ids.branch = (await call("POST", "/sources", { name: "Branch" })).body.source.id;
  });
  afterAll(async () => {
    await app?.close(); await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin?.end();
  });

  it("imports punches; each machine's data is complete up to its newest punch", async () => {
    await importCsv(ids.head, [
      ["101", "Selvi", "2026-11-02 08:55:00"], ["101", "Selvi", "2026-11-02 18:05:00"],
      ["101", "Selvi", "2026-11-03 09:02:00"],                                           // no out-punch
      ["101", "Selvi", "2026-11-04 09:00:00"], ["101", "Selvi", "2026-11-04 18:00:00"],
      ["101", "Selvi", "2026-11-05 09:00:00"], ["101", "Selvi", "2026-11-05 18:00:00"],
      ["101", "Selvi", "2026-11-06 09:00:00"], ["101", "Selvi", "2026-11-06 18:00:00"],
      ["101", "Selvi", "2026-11-16 09:00:00"],
    ], { "": { newName: "Main gate" } });
    await importCsv(ids.head, [
      ["102", "Meena", "2026-11-02 09:00:00"], ["102", "Meena", "2026-11-02 18:00:00"],
      ["102", "Meena", "2026-11-03 09:00:00"], ["102", "Meena", "2026-11-03 18:00:00"],
    ], { "": { newName: "Back gate" } });
    const m = (await call("GET", "/machines")).body.machines;
    expect(m.map((x: any) => [x.name, x.pairing, x.completeUntil]).sort()).toEqual([
      ["Back gate", "first_last", "2026-11-03 18:00:00"], ["Main gate", "first_last", "2026-11-16 09:00:00"]]);
  });

  it("shifts: Admin only; a measured break is refused while a machine pairs first-and-last", async () => {
    const lunch = { name: "Lunch", kind: "fixed", start: "13:00", end: "14:00", paid: false, mode: "auto", afterMinutes: 300 };
    const general = { name: "General", start: "09:00", end: "18:00", crossesMidnight: false, breaks: [lunch] };
    expect((await call("POST", "/settings/shifts", general, hrCookie)).status).toBe(403);
    const measured = { ...general, name: "Office", breaks: [{ ...lunch, mode: "measured", afterMinutes: null }] };
    const no = await call("POST", "/settings/shifts", measured);
    expect(no.status).toBe(409);
    expect(no.body.error.code).toBe("measured_break_needs_alternate");
    expect((await call("POST", "/settings/shifts", { ...general, end: "08:00" })).body.error.code).toBe("validation_failed"); // ends next day without saying so
    const r = await call("POST", "/settings/shifts", general);
    expect(r.status).toBe(201);
    ids.general = r.body.id;
    expect((await call("POST", "/settings/shift-assignments", { scope: "company", kind: "fixed", shiftIds: [ids.general], effectiveFrom: "2026-01-01" })).status).toBe(201);
    expect((await call("GET", "/settings/shifts", undefined, viewerCookie)).body.shifts.map((s: any) => s.name)).toEqual(["General"]);
  });

  it("normal day: 08:55 to 18:05 less automatic lunch = 490 payable", async () => {
    expect(await day("S1-101", "2026-11-02")).toMatchObject({ status: "present", dayValue: 1, payableMinutes: 490, breakMinutes: 60, otMinutes: 0, locked: false });
  });

  it("same number in two sources: never joined automatically", async () => {
    await importCsv(ids.branch, [["101", "Kumar", "2026-11-02 07:00:00"], ["101", "Kumar", "2026-11-02 15:00:00"]], { "": { newName: "Branch gate" } });
    const selvi = await day("S1-101", "2026-11-02"), kumar = await day("S2-101", "2026-11-02");
    expect(selvi.punches).toEqual(["2026-11-02 08:55:00", "2026-11-02 18:05:00"]);
    expect(kumar.punches).toEqual(["2026-11-02 07:00:00", "2026-11-02 15:00:00"]);
  });

  it("the same punches imported again, in another layout, are not doubled", async () => {
    const r = await importCsv(ids.head, [["101", "Selvi", "2026-11-02 18:05:00", "Gate"], ["101", "Selvi", "2026-11-02 08:55:00", "Gate"]],
      { Gate: { machineId: await machineId("Main gate") } });
    expect(r.counts).toMatchObject({ added: 0, alreadyStored: 2 });
    expect(await day("S1-101", "2026-11-02")).toMatchObject({ payableMinutes: 490, repeatsIgnored: 0, punches: ["2026-11-02 08:55:00", "2026-11-02 18:05:00"] });
  });

  it("the same enrolled number on two machines of one source: both machines' punches count", async () => {
    await importCsv(ids.head, [["101", "Selvi", "2026-11-04 08:58:00", "Canteen"]], { Canteen: { newName: "Canteen" } });
    // 08:58 (canteen) is the first punch now: 08:58 to 18:00 = 542 - 60 = 482
    expect(await day("S1-101", "2026-11-04")).toMatchObject({ status: "present", payableMinutes: 482, firstIn: "2026-11-04 08:58:00" });
    // one canteen punch does not make Selvi's days wait for the canteen machine
    expect((await day("S1-101", "2026-11-05")).status).toBe("present");
  });

  it("a machine with no data for days: its people wait, never absent", async () => {
    expect((await day("S1-102", "2026-11-03")).status).toBe("present");
    for (const d of ["2026-11-04", "2026-11-05", "2026-11-07"]) expect((await day("S1-102", d)).status).toBe("waiting");
    expect((await day("S1-101", "2026-11-07")).status).toBe("absent"); // Main gate has data to the 16th
  });

  it("missing out-punch: listed as an exception, fixed by HR with a reason", async () => {
    const ex = await call("GET", "/timesheet/exceptions?from=2026-11-02&to=2026-11-08");
    expect(ex.body.items.map((i: any) => [i.employee.code, i.date, i.exceptions.map((e: any) => e.code), i.blocking]))
      .toEqual([["S1-101", "2026-11-03", ["missing_punch"], true]]);
    const selvi = await empId("S1-101");
    const fix = { employeeId: selvi, day: "2026-11-03", kind: "add_punch", punchAt: "2026-11-03 18:00", direction: "out", reason: "Forgot to punch out; supervisor confirmed" };
    expect((await call("POST", "/corrections", { ...fix, reason: " " })).status).toBe(400);
    expect((await call("POST", "/corrections", fix, viewerCookie)).status).toBe(403);
    expect((await call("POST", "/corrections", { ...fix, punchAt: "2026-11-09 18:00" })).status).toBe(400); // far from the day
    const r = await call("POST", "/corrections", fix);
    expect(r.status).toBe(201);
    // 09:02 to 18:00 = 538 - 60 = 478 < 480 full day => half day
    expect(await day("S1-101", "2026-11-03")).toMatchObject({ status: "half_day", payableMinutes: 478, overridden: false });
    const detail = await call("GET", `/timesheet/employee/${selvi}?from=2026-11-02&to=2026-11-08`);
    expect(detail.body.corrections).toMatchObject([{ kind: "add_punch", punchAt: "2026-11-03 18:00:00", reason: fix.reason, byName: "Owner" }]);
    const audit = await pool.query("SELECT detail FROM audit_log WHERE action = 'attendance.corrected'");
    expect(JSON.stringify(audit.rows)).not.toContain("supervisor"); // free text stays in the correction, not the activity log
  });

  it("leave and holidays", async () => {
    const t = await call("POST", "/settings/leave-types", { name: "Casual leave", paid: true, yearlyDays: 12 });
    expect(t.status).toBe(201);
    const lop = (await call("POST", "/settings/leave-types", { name: "Loss of pay", paid: false })).body.id;
    const kumar = await empId("S2-101");
    expect((await call("POST", "/leave", { employeeId: kumar, from: "2026-11-03", to: "2026-11-03", typeId: t.body.id }, viewerCookie)).status).toBe(403);
    // Saturday to Monday: Sunday (weekly off) is skipped => 2 days
    expect((await call("POST", "/leave", { employeeId: kumar, from: "2026-11-07", to: "2026-11-09", typeId: t.body.id }, hrCookie)).body.days).toBe(2);
    expect((await call("POST", "/leave", { employeeId: kumar, from: "2026-11-03", to: "2026-11-03", typeId: lop, half: true }, hrCookie)).status).toBe(201);
    expect(await day("S2-101", "2026-11-07")).toMatchObject({ status: "leave", leaveValue: 1, leavePaid: true });
    const bal = await call("GET", `/leave/balances?employeeId=${kumar}&year=2026`);
    expect(bal.body.balances.find((b: any) => b.name === "Casual leave")).toMatchObject({ yearlyDays: 12, taken: 2, left: 10 });
    expect((await call("POST", "/settings/holidays", { day: "2026-11-12", name: "Test holiday" })).status).toBe(201);
    expect((await call("POST", "/settings/holidays", { day: "2026-11-12", name: "Again" })).status).toBe(409);
    expect((await day("S1-101", "2026-11-12")).status).toBe("holiday");
  });

  it("approve and lock: exceptions and missing data block; only the Admin may override, with a reason", async () => {
    const group = (await call("GET", "/periods")).body.payGroup;
    ids.group = group.id;
    const check = await call("GET", `/periods/check?payGroupId=${group.id}&from=2026-11-02`);
    expect(check.body).toMatchObject({ from: "2026-11-02", to: "2026-11-08", exceptions: 0, locked: false });
    expect(check.body.waitingMachines.map((m: any) => m.name).sort()).toEqual(["Back gate", "Branch gate", "Canteen"]);
    expect((await call("POST", "/periods/lock", { payGroupId: group.id, from: "2026-11-03" })).body.error.code).toBe("not_a_period_start");
    const lock = { payGroupId: group.id, from: "2026-11-02" };
    expect((await call("POST", "/periods/lock", lock, viewerCookie)).status).toBe(403);
    expect((await call("POST", "/periods/lock", lock, hrCookie)).body.error.code).toBe("period_waiting_for_data");
    expect((await call("POST", "/periods/lock", { ...lock, overrideReason: "Back gate was off" }, hrCookie)).body.error.code).toBe("admin_override_needed");
    const r = await call("POST", "/periods/lock", { ...lock, overrideReason: "Back gate was switched off that week" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ from: "2026-11-02", to: "2026-11-08", employees: 3 });
    expect((await call("POST", "/periods/lock", { ...lock, overrideReason: "again" })).body.error.code).toBe("period_locked");
    expect(await day("S1-102", "2026-11-05")).toMatchObject({ status: "waiting", locked: true });
  });

  it("a locked day refuses corrections and leave", async () => {
    const meena = await empId("S1-102");
    const r = await call("POST", "/corrections", { employeeId: meena, day: "2026-11-05", kind: "set_status", status: "present", reason: "x" });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("period_locked");
  });

  it("late punch after lock: the locked week is recalculated by its own saved rules; only the difference goes to the next period", async () => {
    // after the lock the company changes overtime rounding; the locked week must keep its own (30-minute) rounding
    expect((await call("PUT", "/settings/rules", { effectiveFrom: "2026-11-01", rules: { overtime: { minMinutes: 0, roundingMinutes: 1 } } })).status).toBe(200);
    // Back gate's punches for Thursday 5th arrive late: 08:50 to 19:05 = 615 - 60 = 555 payable; 75 extra => saved rules round to 60
    const r = await importCsv(ids.head, [["102", "Meena", "2026-11-05 08:50:00", "Back"], ["102", "Meena", "2026-11-05 19:05:00", "Back"]],
      { Back: { machineId: await machineId("Back gate") } });
    expect(r.adjustments).toBeGreaterThanOrEqual(1);
    const meena = await empId("S1-102");
    expect(await day("S1-102", "2026-11-05")).toMatchObject({ status: "waiting", locked: true }); // the lock shows what was approved
    const next = await call("GET", `/timesheet/employee/${meena}?from=2026-11-09&to=2026-11-15`);
    const line = next.body.adjustments.find((a: any) => a.originalDay === "2026-11-05");
    expect(line).toBeTruthy();
    expect(line.delta).toMatchObject({ scope: "day", dayValue: 1, payableMinutes: 555, otMinutes: 60, statusBefore: "waiting", statusAfter: "present" });
    expect(line.carriedFrom).toBeNull();
    // importing the same file again changes nothing
    const again = await importCsv(ids.head, [["102", "Meena", "2026-11-05 08:50:00", "Back"], ["102", "Meena", "2026-11-05 19:05:00", "Back"]],
      { Back: { machineId: await machineId("Back gate") } });
    expect(again.adjustments).toBe(0);
    // new rules apply to open days: Monday 9th has no punches for Meena, but Selvi's open days use rounding 1 now
  });

  it("the next lock carries the adjustment; reopening is Admin only and keeps history consistent", async () => {
    for (const m of ["Back gate", "Branch gate", "Canteen"]) {
      expect((await call("POST", `/machines/${await machineId(m)}/complete`, { until: "2026-11-15 23:59:59", reason: "No punches that week" })).status).toBe(200);
    }
    expect((await day("S2-101", "2026-11-10")).status).toBe("absent"); // stated complete: absent, not waiting
    const lock = await call("POST", "/periods/lock", { payGroupId: ids.group, from: "2026-11-09" }, hrCookie);
    expect(lock.status, JSON.stringify(lock.body)).toBe(200);
    expect(lock.body.adjustmentsCarried).toBe(1);
    const meena = await empId("S1-102");
    const shown = await call("GET", `/timesheet/employee/${meena}?from=2026-11-09&to=2026-11-15`);
    expect(shown.body.adjustments).toMatchObject([{ originalDay: "2026-11-05", carriedFrom: "2026-11-09", carriedTo: "2026-11-15" }]);
    const first = (await call("GET", "/periods")).body.periods.find((p: any) => p.from === "2026-11-02").lock.id;
    const second = lock.body.lockId;
    expect((await call("POST", `/periods/${first}/reopen`, { reason: "mistake" })).body.error.code).toBe("period_has_adjustments");
    expect((await call("POST", `/periods/${second}/reopen`, { reason: "mistake" }, hrCookie)).status).toBe(403);
    expect((await call("POST", `/periods/${second}/reopen`, { reason: "Wrong leave entered" })).status).toBe(200);
    const after = await call("GET", `/timesheet/employee/${meena}?from=2026-11-09&to=2026-11-15`);
    expect(after.body.adjustments).toMatchObject([{ originalDay: "2026-11-05", carriedFrom: null }]);
  });

  it("rules change from a date; overtime keys merge", async () => {
    expect((await call("PUT", "/settings/rules", { effectiveFrom: "2026-11-01", rules: { overtime: { requireApproval: false } } })).status).toBe(200);
    const r = await call("GET", "/settings/rules?day=2026-11-20");
    expect(r.body.rules.overtime).toMatchObject({ minMinutes: 0, roundingMinutes: 1, requireApproval: false, basis: "daily" });
    expect((await call("GET", "/settings/rules?day=2026-10-31")).body.rules.overtime.roundingMinutes).toBe(30);
    expect((await call("PUT", "/settings/rules", { effectiveFrom: "2026-11-01", rules: { nonsense: 1 } })).status).toBe(400);
    expect((await call("PUT", "/settings/rules", { effectiveFrom: "2026-11-01", rules: { repeatGapMinutes: 3 } }, hrCookie)).status).toBe(403);
  });

  it("settings checklist starts unconfirmed; only the Admin confirms", async () => {
    const c = await call("GET", "/settings/checklist", undefined, hrCookie);
    expect(c.body.allConfirmed).toBe(false);
    expect(c.body.items.map((i: any) => i.item)).toEqual(["shifts", "breaks", "night_work", "week_start", "pay_day", "overtime", "machines"]);
    expect((await call("POST", "/settings/checklist/shifts", { confirmed: true }, hrCookie)).status).toBe(403);
    expect((await call("POST", "/settings/checklist/shifts", { confirmed: true })).status).toBe(200);
    expect((await call("GET", "/settings/checklist")).body.items[0]).toMatchObject({ item: "shifts", confirmed: true, byName: "Owner" });
  });

  it("first-and-last pairing cannot be chosen while a shift measures breaks", async () => {
    for (const m of (await call("GET", "/machines")).body.machines) {
      expect((await call("PATCH", `/machines/${m.id}`, { pairing: "alternate" })).status).toBe(200);
    }
    const office = await call("POST", "/settings/shifts", { name: "Office", start: "09:30", end: "18:30", crossesMidnight: false,
      breaks: [{ name: "Lunch", kind: "allowance", minutes: 30, paid: false, mode: "measured", graceMinutes: 5, extra: "exception" }] });
    expect(office.status).toBe(201);
    const back = await call("PATCH", `/machines/${await machineId("Main gate")}`, { pairing: "first_last" });
    expect(back.status).toBe(409);
    expect(back.body.error.code).toBe("measured_break_needs_alternate");
  });

  it("reports: figures for each report; viewers may read them", async () => {
    const daily = await call("GET", "/reports/daily?from=2026-11-02&to=2026-11-02", undefined, viewerCookie);
    expect(daily.status).toBe(200);
    expect(daily.body.company).toBe("Sample Textiles");
    expect(daily.body.rows.find((r: any) => r.code === "S1-101")).toMatchObject({ name: "Selvi", status: "present", payableMinutes: 490, shift: "General", locked: true });
    expect((await call("GET", "/reports/daily?from=2026-11-02&to=2026-11-03")).status).toBe(400);
    const muster = await call("GET", "/reports/muster?from=2026-11-01&to=2026-11-30");
    expect(muster.body.rows.find((r: any) => r.code === "S1-101").days).toHaveLength(30);
    const late = await call("GET", "/reports/late_early?from=2026-11-02&to=2026-11-08");
    expect(late.body.rows.map((r: any) => [r.code, r.date, r.lateMinutes, r.earlyMinutes])).toEqual([["S2-101", "2026-11-02", 0, 180]]);
    // one punch on the 16th, but the machine's data ends at that punch: not known to be missing yet
    expect((await call("GET", "/reports/missing?from=2026-11-16&to=2026-11-16")).body.rows).toEqual([]);
    await call("POST", `/machines/${await machineId("Main gate")}/complete`, { until: "2026-11-16 23:59:59", reason: "Read at day end" });
    const missing = await call("GET", "/reports/missing?from=2026-11-16&to=2026-11-16");
    expect(missing.body.rows.map((r: any) => [r.code, r.punches, r.status])).toEqual([["S1-101", ["2026-11-16 09:00:00"], "exception"]]);
    expect((await call("GET", "/reports/employee?from=2026-11-02&to=2026-11-08")).status).toBe(400);
    const one = await call("GET", `/reports/employee?from=2026-11-02&to=2026-11-08&employeeId=${await empId("S1-101")}`);
    expect(one.body.totals).toMatchObject({ presentDays: 4.5 });
    expect((await call("GET", "/reports/nonsense?from=2026-11-02&to=2026-11-08")).status).toBe(400);
  });

  it("absent runs: offs and holidays inside a run do not end it or count", () => {
    const run = (s: string) => absentRuns([...s].map((c, i) => ({ date: `2026-11-${String(i + 2).padStart(2, "0")}`, status: ({ A: "absent", P: "present", O: "weekly_off", H: "holiday", "?": "waiting" } as const)[c as "A"] })));
    expect(run("AAOHA")).toEqual([{ from: "2026-11-02", to: "2026-11-06", days: 3 }]);
    expect(run("APA").map((r) => r.days)).toEqual([1, 1]);
    expect(run("A?A").map((r) => r.days)).toEqual([1, 1]);
    expect(run("OPO")).toEqual([]);
  });

  it("department and site narrow the timesheet, its counts and the reports; overview adds up", async () => {
    const id = await empId("S1-101");
    await pool.query("UPDATE employee SET department = 'Packing', site = 'Unit 2' WHERE id = $1", [id]);
    const ok = async (u: string) => { const r = await call("GET", u, undefined, viewerCookie); expect(r.status, u).toBe(200); return r.body; };
    const range = "from=2026-11-02&to=2026-11-02";
    const one = await ok(`/timesheet?${range}&department=packing`);
    expect(one.employees.map((e: any) => e.employee.code)).toEqual(["S1-101"]);
    expect(Object.entries(one.counts).filter(([k]) => k !== "late" && k !== "ot").reduce((a, [, n]) => a + (n as number), 0)).toBe(1);
    const none = await ok(`/timesheet?${range}&department=-`), all = await ok(`/timesheet?${range}`);
    expect(none.total + 1).toBe(all.total);
    expect((await ok(`/timesheet?${range}&site=Unit%202&department=Cutting`)).total).toBe(0);
    const codes = (await ok(`/timesheet?${range}&sort=code&dir=desc`)).employees.map((e: any) => e.employee.code);
    expect(codes).toEqual([...codes].sort().reverse());
    expect((await ok(`/reports/daily?${range}&department=Packing`)).rows).toHaveLength(1);
    const dep = await ok("/reports/department?from=2026-11-02&to=2026-11-08"), sum = await ok("/reports/summary?from=2026-11-02&to=2026-11-08");
    for (const k of ["people", "presentDays", "absentDays", "payableMinutes", "otMinutes"]) {
      expect(dep.rows.reduce((a: number, r: any) => a + r[k], 0), k).toBeCloseTo(sum.rows.reduce((a: number, r: any) => a + r[k], 0));
    }
    expect((await ok("/reports/inout?from=2026-11-01&to=2026-11-30")).rows[0].days).toHaveLength(30);
    expect(Array.isArray((await ok("/reports/absent?from=2026-11-02&to=2026-11-08")).rows)).toBe(true);
    const o = await ok("/timesheet/overview?date=2026-11-08");
    expect(o.days).toHaveLength(14);
    const last = o.days.at(-1);
    expect(last.date).toBe("2026-11-08");
    for (const d of o.days) expect(d.present + d.absent + d.leave + d.off + d.exception + d.waiting).toBe(d.employees);
    expect(o.departments.reduce((a: number, d: any) => a + d.employees, 0)).toBe(last.employees);
    expect((await ok(`/employees/${id}`)).employee).toMatchObject({ code: "S1-101", department: "Packing", site: "Unit 2" });
    expect((await ok("/employees?department=packing&status=active")).employees.map((e: any) => e.code)).toEqual(["S1-101"]);
    expect((await call("GET", "/employees/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await call("GET", "/timesheet/overview", undefined, "")).status).toBe(401);
    await pool.query("UPDATE employee SET department = NULL, site = NULL WHERE id = $1", [id]);
  });

  it("home: today's counts", async () => {
    const r = await call("GET", "/timesheet/today", undefined, viewerCookie);
    expect(r.status).toBe(200);
    expect(r.body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r.body.employees).toBe(3);
  });
});

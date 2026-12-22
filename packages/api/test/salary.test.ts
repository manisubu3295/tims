// Phase 4 through the API, against a real database: punches -> approved week -> salary run -> approval -> next week.
// 2026-11-02 is a Monday; the default pay group is weekly from Monday; Sunday is the weekly off.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createPool, loadConnection, migrate } from "@tims/db";
import { addDays } from "@tims/domain";
import { createApp } from "../src/app";

const connFile = join(__dirname, "..", "..", "..", ".dev", "connection.json");
type Res = { status: number; body: any; cookie?: string };

describe.skipIf(!existsSync(connFile))("Phase 4: salary through the API (needs dev db)", () => {
  let app: NestFastifyApplication, pool: Pool, admin: Pool, dbName: string;
  let adminCookie = "", hrCookie = "", payCookie = "", viewerCookie = "";
  const ids: Record<string, string> = {};

  async function call(method: string, url: string, body?: unknown, cookie = adminCookie, extra: Record<string, string> = {}): Promise<Res> {
    const r = await app.getHttpAdapter().getInstance().inject({ method: method as any, url: `/api/v1${url}`, payload: body as any,
      headers: { ...(method !== "GET" ? { "x-tims-request": "1" } : {}), ...(cookie ? { cookie } : {}), ...extra } });
    const set = r.cookies.find((c) => c.name === "tims_sid");
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, cookie: set ? `tims_sid=${set.value}` : undefined };
  }
  const ok = async (method: string, url: string, body?: unknown, cookie = adminCookie) => {
    const r = await call(method, url, body, cookie);
    expect(r.status, `${method} ${url}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
    return r.body;
  };
  const code = async (...a: Parameters<typeof call>) => (await call(...a)).body?.error?.code;
  async function user(username: string, role: string, salaryAccess = false) {
    const c = await call("POST", "/users", { username, displayName: username, role, salaryAccess });
    const l = await call("POST", "/auth/login", { username, password: c.body.temporaryPassword }, "");
    await call("POST", "/auth/password", { currentPassword: c.body.temporaryPassword, newPassword: `${username}-new-pass-1` }, l.cookie);
    return l.cookie!;
  }
  /** 8 hours, 08:00 to 16:00, on each day given. */
  async function work(rows: [string, string, string[]][]) {
    const lines = rows.flatMap(([no, name, days]) => days.flatMap((d) => [`${no},${name},${d} 08:00:00`, `${no},${name},${d} 16:00:00`]));
    const up = await call("POST", `/uploads?sourceId=${ids.source}`, Buffer.from(["Card No,Name,Date Time", ...lines].join("\r\n")), hrCookie,
      { "content-type": "application/octet-stream", "x-file-name": "punches.csv" });
    const i = await call("POST", `/uploads/${up.body.upload.id}/import`, { sourceId: ids.source, range: { preset: "all" },
      mapping: { hasHeader: true, enrolled: 0, name: 1, datetime: 2, date: null, time: null, code: null, machine: null, direction: null, dateOrder: "YMD" },
      machines: { "": ids.gate ? { machineId: ids.gate } : { newName: "Gate" } } }, hrCookie);
    expect(i.status, JSON.stringify(i.body)).toBe(200);
    ids.gate ??= (await call("GET", "/machines")).body.machines[0].id;
    return i.body;
  }
  const days = (from: string, n: number) => Array.from({ length: n }, (_, i) => addDays(from, i));
  const lock = (from: string, payGroupId = ids.group) => ok("POST", "/periods/lock", { payGroupId, from }, hrCookie);
  const slip = async (run: string, who: string) => (await ok("GET", `/salary/runs/${run}/register?employeeId=${ids[who]}`)).payslips[0];
  const line = (s: any, kind: string) => s.result.lines.find((l: any) => l.kind === kind);

  beforeAll(async () => {
    const owner = loadConnection(connFile, "owner"), appCfg = loadConnection(connFile, "app");
    admin = new Pool({ ...owner, database: "postgres", max: 1 });
    dbName = `tims_test_salary_${process.pid}`;
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${appCfg.user} TEMPLATE template0`);
    pool = createPool({ ...appCfg, database: dbName }, 5);
    await migrate(pool);
    app = await createApp({ pool, webDir: null, port: 0, quiet: true, dataDir: mkdtempSync(join(tmpdir(), "tims-sal-")) });
    const s = await call("POST", "/setup", { company: { name: "Sample Textiles" }, admin: { username: "owner", displayName: "Owner", password: "monsoon-ledger-42" } }, "");
    adminCookie = s.cookie!;
    hrCookie = await user("priya.hr", "hr"); payCookie = await user("arun.pay", "hr", true); viewerCookie = await user("ravi.view", "viewer");
    ids.source = (await call("POST", "/sources", { name: "Office" })).body.source.id;
    ids.group = (await call("GET", "/periods")).body.payGroup.id;
    await work([["201", "Selvi", days("2026-11-02", 6)], ["202", "Meena", days("2026-11-02", 4)], ["203", "Kumar", days("2026-11-02", 6)]]);
    await ok("POST", `/machines/${ids.gate}/complete`, { until: "2026-12-01 23:59:59", reason: "test" });
    for (const [k, n] of [["selvi", "Selvi"], ["meena", "Meena"], ["kumar", "Kumar"]] as const) ids[k] = (await pool.query("SELECT id FROM employee WHERE name = $1", [n])).rows[0].id;
  });
  afterAll(async () => {
    await app?.close(); await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin?.end();
  });

  it("salary is a separate permission: HR without it and viewers see nothing", async () => {
    for (const c of [hrCookie, viewerCookie]) for (const url of ["/salary/runs", "/salary/setup", "/salary/employees"]) expect((await call("GET", url, undefined, c)).status).toBe(403);
    expect((await call("GET", "/salary/runs", undefined, payCookie)).status).toBe(200);
    expect((await call("POST", "/salary/structures", {}, payCookie)).status).toBe(403); // rules are the Admin's
  });

  it("components: bad formulas are refused with the reason; a good one shows a live amount", async () => {
    const c = (o: object) => ({ name: "Test", type: "earning", preset: "formula", ...o });
    const bad = async (body: object) => { const r = await call("POST", "/salary/components", body); return [r.body.error.code, r.body.error.details?.[0]?.error]; };
    expect(await bad({ code: "x1", ...c({ formula: "basik * 2" }) })).toEqual(["formula_invalid", "unknown_name"]);
    expect(await bad({ code: "x1", ...c({ formula: "x1 + 1" }) })).toEqual(["formula_invalid", "circular"]);
    expect(await code("POST", "/salary/components", { code: "paid_days", ...c({ formula: "1" }) })).toBe("code_taken");
    expect((await pool.query("SELECT 1 FROM salary_component WHERE code = 'x1'")).rowCount).toBe(0);       // nothing half-saved
    ids.fund = (await ok("POST", "/salary/components", { code: "fund", name: "Welfare fund", type: "deduction", preset: "fixed", value: "100", timing: "split" })).id;
    const t = await ok("POST", "/salary/try", { component: c({ formula: "ROUND(daily_rate * paid_days / 3, 0)" }) });
    expect(t).toMatchObject({ problems: [], amount: "1200.00", sample: { realTimesheet: false, realSalary: false } });  // sample: 600 x 6 / 3
    expect((await ok("POST", "/salary/try", { component: c({ formula: "1 / late_minutes" }) })).issues[0].detail.error).toBe("division_by_zero");
  });

  it("a circle made by editing a second component is refused, and a structure is checked as a whole", async () => {
    const a = (await ok("POST", "/salary/components", { code: "aa", name: "A", type: "earning", preset: "formula", formula: "100" })).id;
    const b = (await ok("POST", "/salary/components", { code: "bb", name: "B", type: "earning", preset: "formula", formula: "aa * 2" })).id;
    await ok("POST", "/salary/structures", { name: "Circle test", componentIds: [a, b] });
    expect((await call("POST", "/salary/structures", { name: "Wrong order", componentIds: [b, a] })).body.error.details[0].error).toBe("later_component");
    const r = await call("PATCH", `/salary/components/${a}`, { name: "A", type: "earning", preset: "formula", formula: "bb + 1" });
    expect(r.body.error.details[0].error).toBe("circular");
  });

  it("salaries: one entry for several people, own values, and no change inside a paid period later", async () => {
    const setup = await ok("GET", "/salary/setup");
    const basic = setup.components.find((c: any) => c.code === "basic").id;
    ids.structure = setup.structures.find((s: any) => s.name === "Daily wage").id;
    await ok("PATCH", `/salary/structures/${ids.structure}`, { name: "Daily wage", componentIds: [basic, ids.fund] });
    const salary = (amount: string, o = {}) => ({ effectiveFrom: "2026-11-01", type: "daily", amount, structureId: ids.structure, ...o });
    await ok("POST", "/salary/employees", { employeeIds: [ids.selvi, ids.meena], salary: salary("500") }, payCookie);
    await ok("POST", "/salary/employees", { employeeIds: [ids.selvi], salary: salary("612.50", { values: { fund: "250.50" } }) }, payCookie);
    expect(await code("POST", "/salary/employees", { employeeIds: [ids.selvi], salary: salary("500", { values: { nope: "1" } }) })).toBe("validation_failed");
    const list = await ok("GET", "/salary/employees");
    expect(list.employees.map((e: any) => [e.name, e.amount])).toEqual([["Selvi", "612.5"], ["Meena", "500"], ["Kumar", null]]);
    expect(list.missing).toBe(1);
    await ok("POST", "/salary/advances", { employeeId: ids.selvi, name: "Festival advance", amount: "1000", givenOn: "2026-11-03", perRun: "400" }, payCookie);
  });

  it("only an approved timesheet can be paid; the draft shows every amount with its working", async () => {
    expect((await ok("GET", "/salary/runs")).periods).toEqual([]);
    const l = await lock("2026-11-02");
    ids.lock1 = l.lockId;
    ids.run1 = (await ok("POST", "/salary/runs", { lockId: l.lockId }, payCookie)).id;
    expect(await code("POST", "/salary/runs", { lockId: l.lockId })).toBe("salary_run_exists");
    const s = await slip(ids.run1!, "selvi");
    // November has pay days 1 8 15 22 29: run 2 of 5. Fund 250.50 / 5 = 50.10. 612.50 x 6 = 3675. Advance 400.
    expect(s).toMatchObject({ gross: "3675.00", deductions: "450.10", net: "3224.90" });
    expect(s.result.lines[0].working[0]).toMatchObject({ formula: "daily_rate * paid_days", values: { daily_rate: "612.5", paid_days: "6" } });
    expect(await slip(ids.run1!, "meena")).toMatchObject({ gross: "2000.00", net: "1980.00" });
    const k = await slip(ids.run1!, "kumar");
    expect(k).toMatchObject({ net: "0.00", warnings: 1 });
    expect(k.result.issues).toEqual([{ code: "no_salary" }]);
  });

  it("one-off lines and skipped advances need a reason", async () => {
    const o = { employeeId: ids.meena, type: "earning", name: "Cleaning", amount: "150" };
    expect(await code("POST", `/salary/runs/${ids.run1}/one-offs`, o)).toBe("validation_failed");
    await ok("POST", `/salary/runs/${ids.run1}/one-offs`, { ...o, reason: "Sunday cleaning" }, payCookie);
    expect((await slip(ids.run1!, "meena")).net).toBe("2130.00");
    const adv = line(await slip(ids.run1!, "selvi"), "advance").code;
    expect(await code("POST", `/salary/runs/${ids.run1}/skip-advance`, { advanceId: adv, skip: true })).toBe("validation_failed");
    await ok("POST", `/salary/runs/${ids.run1}/skip-advance`, { advanceId: adv, skip: true, reason: "School fees" }, payCookie);
    expect((await slip(ids.run1!, "selvi")).net).toBe("3624.90");
    await ok("POST", `/salary/runs/${ids.run1}/skip-advance`, { advanceId: adv, skip: false }, payCookie);
    expect((await slip(ids.run1!, "selvi")).net).toBe("3224.90");
  });

  it("approval: checklist first, then nothing blocking, warnings seen, and exactly the figures on the screen", async () => {
    const approve = (o = {}) => call("POST", `/salary/runs/${ids.run1}/approve`, { net: "5354.90", ...o }, payCookie);
    expect((await approve()).body.error.code).toBe("checklist_not_confirmed");
    for (const i of ["shifts", "breaks", "night_work", "week_start", "pay_day", "overtime", "machines"]) await ok("POST", `/settings/checklist/${i}`, { confirmed: true });
    expect((await approve()).body.error.code).toBe("salary_warnings_not_checked");
    // someone changes a salary while the run is on another screen: the old figures cannot be approved
    await ok("POST", "/salary/employees", { employeeIds: [ids.meena], salary: { effectiveFrom: "2026-11-01", type: "daily", amount: "510", structureId: ids.structure } });
    expect((await approve({ acknowledged: true })).body.error.code).toBe("salary_run_changed");
    expect((await slip(ids.run1!, "meena")).gross).toBe("2190.00");
    await ok("POST", "/salary/employees", { employeeIds: [ids.meena], salary: { effectiveFrom: "2026-11-01", type: "daily", amount: "500", structureId: ids.structure } });
    await ok("POST", `/salary/runs/${ids.run1}/recalculate`, {}, payCookie);
    // a deduction for someone who earned nothing: pay stops at zero and does not block
    await ok("POST", `/salary/runs/${ids.run1}/one-offs`, { employeeId: ids.kumar, type: "deduction", name: "Uniform", amount: "10", reason: "x" });
    expect(await slip(ids.run1!, "kumar")).toMatchObject({ net: "0.00", deductions: "0.00", blocking: 0 });
    expect((await ok("GET", `/salary/runs/${ids.run1}`)).totals).toMatchObject({ net: "5354.90", blocked: 0 });
    const off = line(await slip(ids.run1!, "kumar"), "one_off").code;
    await ok("POST", `/salary/runs/${ids.run1}/one-offs/${off}/remove`, {});
    const r = await approve({ acknowledged: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it("an approved run does not change; its timesheet cannot be reopened; paid periods keep their salary", async () => {
    expect(await code("POST", `/salary/runs/${ids.run1}/one-offs`, { employeeId: ids.meena, type: "earning", name: "x", amount: "1", reason: "x" })).toBe("salary_run_approved");
    expect(await code("POST", `/periods/${ids.lock1}/reopen`, { reason: "x" })).toBe("period_has_salary");
    expect(await code("POST", "/salary/employees", { employeeIds: [ids.selvi], salary: { effectiveFrom: "2026-11-05", type: "daily", amount: "700", structureId: ids.structure } })).toBe("salary_period_paid");
    // the component's own number changes later: the approved payslip stays as it was
    await ok("PATCH", `/salary/components/${ids.fund}`, { name: "Welfare fund", type: "deduction", preset: "fixed", value: "200", timing: "split" });
    expect((await slip(ids.run1!, "meena")).net).toBe("2130.00");
    expect((await ok("GET", `/salary/employees/${ids.selvi}`)).advances[0].balance).toBe("600.00");
  });

  it("reopening: Admin only, with a reason, history kept, advance given back", async () => {
    expect(await code("POST", `/salary/runs/${ids.run1}/reopen`, { reason: "x" }, payCookie)).toBe("not_allowed");
    await ok("POST", `/salary/runs/${ids.run1}/paid`, { employeeIds: [ids.selvi], payment: { on: "2026-11-08", method: "cash" } }, payCookie);
    expect(await code("POST", `/salary/runs/${ids.run1}/reopen`, { reason: "x" })).toBe("salary_run_paid");
    await ok("POST", `/salary/runs/${ids.run1}/paid`, { employeeIds: [ids.selvi], payment: null }, payCookie);
    await ok("POST", `/salary/runs/${ids.run1}/reopen`, { reason: "Fund was wrong" });
    const run = await ok("GET", `/salary/runs/${ids.run1}`);
    expect(run).toMatchObject({ run: { status: "draft" }, history: [{ reason: "Fund was wrong" }] });
    expect((await pool.query("SELECT jsonb_array_length(payslips) n FROM salary_run_history")).rows[0].n).toBe(3);
    expect((await ok("GET", `/salary/employees/${ids.selvi}`)).advances[0].balance).toBe("1000.00");
    expect((await slip(ids.run1!, "meena")).net).toBe("2110.00");                      // fund now 200 / 5 = 40
    await ok("POST", `/salary/runs/${ids.run1}/approve`, { net: run.totals.net, acknowledged: true }, payCookie);
  });

  it("a punch that arrives after payment: only the difference, by the old period's rules, on the next payslip", async () => {
    const r = await work([["202", "Meena", ["2026-11-06"]]]);
    expect(r.adjustments).toBe(1);
    // Meena's wage goes up for the new week; the old day must still be paid at 500
    await ok("POST", "/salary/employees", { employeeIds: [ids.meena], salary: { effectiveFrom: "2026-11-09", type: "daily", amount: "550", structureId: ids.structure } });
    await work([["201", "Selvi", days("2026-11-09", 6)], ["202", "Meena", days("2026-11-09", 6)]]);
    ids.run2 = (await ok("POST", "/salary/runs", { lockId: (await lock("2026-11-09")).lockId }, payCookie)).id;
    const m = await slip(ids.run2!, "meena");
    expect(line(m, "adjustment")).toMatchObject({ code: "2026-11-06", type: "earning", amount: "500.00" });
    expect(m.net).toBe("3760.00");                                                       // 550 x 6 + 500 - 40
    expect((await slip(ids.run1!, "meena")).net).toBe("2110.00");
    expect(line(await slip(ids.run2!, "selvi"), "advance")).toMatchObject({ amount: "400.00", note: "200.00" });
    const t = (await ok("GET", `/salary/runs/${ids.run2}`)).totals;
    await ok("POST", `/salary/runs/${ids.run2}/approve`, { net: t.net, acknowledged: true }, payCookie);
    expect(await code("POST", `/salary/runs/${ids.run1}/reopen`, { reason: "x" })).toBe("salary_later_run");
  });

  it("the advance ends exactly; nothing more is taken", async () => {
    await work([["201", "Selvi", days("2026-11-16", 6)], ["202", "Meena", days("2026-11-16", 6)]]);
    ids.run3 = (await ok("POST", "/salary/runs", { lockId: (await lock("2026-11-16")).lockId })).id;
    expect(line(await slip(ids.run3!, "selvi"), "advance")).toMatchObject({ amount: "200.00", note: "0.00" });
    await ok("POST", `/salary/runs/${ids.run3}/approve`, { net: (await ok("GET", `/salary/runs/${ids.run3}`)).totals.net, acknowledged: true });
    expect((await ok("GET", `/salary/employees/${ids.selvi}`)).advances[0].balance).toBe("0.00");
  });

  it("payroll summary: approved runs whole, by month to the paisa; the register carries the company's name", async () => {
    expect((await ok("GET", `/salary/runs/${ids.run1}/register`)).company).toBe("Sample Textiles");
    const s = await ok("GET", "/salary/summary?from=2026-11&to=2026-11", undefined, payCookie);
    expect(s.runs.map((r: any) => r.from)).toEqual(["2026-11-02", "2026-11-09", "2026-11-16"]);
    const paise = (x: string) => Math.round(Number(x) * 100);
    expect(s.months).toHaveLength(1);                                                    // all three weeks lie inside November
    expect(paise(s.months[0].net)).toBe(s.runs.reduce((a: number, r: any) => a + paise(r.net), 0));
    expect((await ok("GET", "/salary/summary?from=2026-12&to=2026-12")).runs).toEqual([]);
    expect(await code("GET", "/salary/summary?from=2026-12&to=2026-11")).toBe("validation_failed");
    expect(await code("GET", "/salary/summary?from=2026-11&to=2026-11", undefined, hrCookie)).toBe("not_allowed");
  });

  it("payroll file layout: saved in order with HR's names; unknown and repeated columns refused", async () => {
    expect((await ok("GET", "/salary/file-layout")).columns).toBeNull();
    const columns = [{ key: "net", label: "Amount" }, { key: "code", label: "" }, { key: "c:basic", label: "Wage" }];
    await ok("PUT", "/salary/file-layout", { columns }, payCookie);
    expect((await ok("GET", "/salary/file-layout")).columns).toEqual(columns);
    expect(await code("PUT", "/salary/file-layout", { columns: [{ key: "password" }] })).toBe("validation_failed");
    expect(await code("PUT", "/salary/file-layout", { columns: [{ key: "net" }, { key: "net" }] })).toBe("validation_failed");
  });

  it("changing pay group from weekly to monthly: days already paid weekly are not paid again", async () => {
    ids.monthly = (await ok("POST", "/settings/pay-groups", { name: "Monthly staff", frequency: "monthly" })).id;
    await ok("PATCH", `/employees/${ids.selvi}`, { payGroupId: ids.monthly });
    await work([["201", "Selvi", days("2026-11-23", 6)]]);
    const run = (await ok("POST", "/salary/runs", { lockId: (await lock("2026-11-01", ids.monthly)).lockId })).id;
    const s = await slip(run, "selvi");
    expect(s.gross).toBe("3675.00");                                                     // only 23 to 28 November; 2 to 21 were paid weekly
    await ok("POST", `/salary/runs/${run}/discard`, {});
  });

  it("custom and two-week pay groups; a day outside every custom period is explained", async () => {
    const g = { name: "Site team", frequency: "custom", customPeriods: [{ from: "2026-11-05", to: "2026-11-14" }] };
    const id = (await ok("POST", "/settings/pay-groups", g)).id;
    expect(await code("GET", `/periods/check?payGroupId=${id}&from=2026-12-25`)).toBe("no_pay_period");
    expect((await ok("GET", `/periods/check?payGroupId=${id}&from=2026-11-05`)).to).toBe("2026-11-14");
    expect(await code("POST", "/settings/pay-groups", { ...g, name: "Bad", customPeriods: [{ from: "2026-11-05", to: "2026-11-14" }, { from: "2026-11-14", to: "2026-11-20" }] })).toBe("validation_failed");
    expect(await code("POST", "/settings/pay-groups", { name: "Fortnight", frequency: "biweekly" })).toBe("validation_failed");
    await ok("POST", "/settings/pay-groups", { name: "Fortnight", frequency: "biweekly", anchor: "2026-11-02" });
  });

  it("1,000 employees in under 10 seconds", async () => {
    const big = (await ok("POST", "/settings/pay-groups", { name: "Big", frequency: "weekly" })).id;
    await pool.query(`INSERT INTO employee (tenant_id, code, name, pay_group_id) SELECT tenant_id, 'P' || n, 'Person ' || n, $1 FROM employee, generate_series(1, 1000) n WHERE id = $2`, [big, ids.selvi]);
    await pool.query(`INSERT INTO employee_salary (employee_id, effective_from, type, amount, structure_id) SELECT id, '2026-11-01', 'daily', 600, $2 FROM employee WHERE pay_group_id = $1`, [big, ids.structure]);
    const { lockId } = await lock("2026-11-02", big);
    const t0 = performance.now();
    const id = (await ok("POST", "/salary/runs", { lockId })).id;
    const seconds = (performance.now() - t0) / 1000;
    console.log(`salary run for 1,000 employees: ${seconds.toFixed(2)} s`);
    expect((await ok("GET", `/salary/runs/${id}`)).totals.employees).toBe(1000);
    expect(seconds).toBeLessThan(10);
  });
});

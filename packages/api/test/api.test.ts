import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createPool, loadConnection, migrate } from "@tims/db";
import { createApp } from "../src/app";

const connFile = join(__dirname, "..", "..", "..", ".dev", "connection.json");
const hasDb = existsSync(connFile);

type Res = { status: number; body: any; cookie?: string };

describe.skipIf(!hasDb)("API: setup, sign-in, roles and users (needs dev db)", () => {
  let app: NestFastifyApplication, pool: Pool, admin: Pool, dbName: string;

  async function call(method: string, url: string, body?: unknown, cookie?: string, extra: Record<string, string> = {}): Promise<Res> {
    const r = await app.getHttpAdapter().getInstance().inject({
      method: method as any, url: `/api/v1${url}`, payload: body as any,
      headers: { ...(method !== "GET" ? { "x-tims-request": "1" } : {}), ...(cookie ? { cookie } : {}), ...extra },
    });
    const set = r.cookies.find((c) => c.name === "tims_sid");
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, cookie: set ? `tims_sid=${set.value}` : undefined };
  }

  beforeAll(async () => {
    const owner = loadConnection(connFile, "owner"), appCfg = loadConnection(connFile, "app");
    admin = new Pool({ ...owner, database: "postgres", max: 1 });
    dbName = `tims_test_api_${process.pid}`;
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${appCfg.user} TEMPLATE template0`);
    pool = createPool({ ...appCfg, database: dbName }, 5);
    await migrate(pool);
    app = await createApp({ pool, webDir: null, port: 0, quiet: true });
  });
  afterAll(async () => {
    await app?.close(); await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin?.end();
  });

  let adminCookie = "", recoveryCode = "", hrId = "", hrTemp = "", hrCookie = "";
  const ADMIN_PW = "monsoon-ledger-42";

  it("reports that setup is needed and refuses protected routes", async () => {
    expect((await call("GET", "/setup/status")).body).toEqual({ needsSetup: true, companyName: null });
    expect((await call("GET", "/users")).status).toBe(401);
    expect((await call("GET", "/auth/me")).status).toBe(401);
  });

  it("rejects a weak admin password at setup", async () => {
    const r = await call("POST", "/setup", { company: { name: "Sample Textiles" }, admin: { username: "owner", displayName: "Owner", password: "short" } });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("password_too_short");
  });

  it("creates company and admin, signs in, and gives a one-time recovery code", async () => {
    const r = await call("POST", "/setup", { language: "ta", company: { name: "Sample Textiles" },
      admin: { username: "Owner", displayName: "Owner Name", password: ADMIN_PW } });
    expect(r.status).toBe(201);
    expect(r.body.user).toMatchObject({ username: "owner", role: "admin", salaryAccess: true, language: "ta" });
    expect(r.body.user.permissions).toContain("users.manage");
    expect(r.body.user.tokenHash).toBeUndefined();
    expect(r.body.recoveryCode).toMatch(/^([2-9A-HJ-NP-Z]{5}-){4}[2-9A-HJ-NP-Z]{5}$/);
    adminCookie = r.cookie!; recoveryCode = r.body.recoveryCode;
    expect((await call("GET", "/auth/me", undefined, adminCookie)).body.user.username).toBe("owner");
  });

  it("refuses to run setup a second time", async () => {
    const r = await call("POST", "/setup", { company: { name: "X" }, admin: { username: "intruder", displayName: "I", password: "another-long-pass" } });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("setup_already_done");
    expect((await call("GET", "/setup/status")).body).toEqual({ needsSetup: false, companyName: "Sample Textiles" });
  });

  it("stores no recovery code or password in plain text", async () => {
    const u = await pool.query("SELECT password_hash FROM app_user WHERE username = 'owner'");
    expect(u.rows[0].password_hash).toMatch(/^scrypt\$32768\$8\$1\$/);
    const c = await pool.query("SELECT code_hash FROM recovery_code");
    expect(JSON.stringify(c.rows)).not.toContain(recoveryCode);
  });

  it("refuses state-changing calls without the request header", async () => {
    const r = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/api/v1/auth/logout", headers: { cookie: adminCookie } });
    expect(r.statusCode).toBe(403);
  });

  it("admin adds an HR user with a temporary password", async () => {
    const r = await call("POST", "/users", { username: "priya.hr", displayName: "Priya", role: "hr" }, adminCookie);
    expect(r.status).toBe(201);
    expect(r.body.user).toMatchObject({ username: "priya.hr", role: "hr", salaryAccess: false, mustChangePassword: true });
    expect(r.body.temporaryPassword).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    hrId = r.body.user.id; hrTemp = r.body.temporaryPassword;
    expect((await call("POST", "/users", { username: "PRIYA.HR", displayName: "Dup", role: "hr" }, adminCookie)).body.error.code).toBe("username_taken");
  });

  it("HR must change the temporary password before doing anything else", async () => {
    const login = await call("POST", "/auth/login", { username: "priya.hr", password: hrTemp });
    expect(login.status).toBe(200);
    expect(login.body.user.mustChangePassword).toBe(true);
    hrCookie = login.cookie!;
    expect((await call("GET", "/audit", undefined, hrCookie)).body.error.code).toBe("password_change_required");
    const weak = await call("POST", "/auth/password", { currentPassword: hrTemp, newPassword: "priya.hr" }, hrCookie);
    expect(weak.body.error.code).toBe("password_too_short");
    const ok = await call("POST", "/auth/password", { currentPassword: hrTemp, newPassword: "jasmine-river-77" }, hrCookie);
    expect(ok.status).toBe(200);
    expect((await call("GET", "/auth/me", undefined, hrCookie)).body.user.mustChangePassword).toBe(false);
  });

  it("checks permissions in the API: HR cannot manage users or see the audit log", async () => {
    const me = (await call("GET", "/auth/me", undefined, hrCookie)).body.user;
    expect(me.permissions).toContain("attendance.approve");
    expect(me.permissions).not.toContain("salary.view");
    const r = await call("GET", "/users", undefined, hrCookie);
    expect(r.status).toBe(403);
    expect(r.body.error).toEqual({ code: "not_allowed", details: { missing: ["users.manage"] } });
    expect((await call("POST", "/users", { username: "sneaky", displayName: "S", role: "admin" }, hrCookie)).status).toBe(403);
    expect((await call("GET", "/audit", undefined, hrCookie)).status).toBe(403);
  });

  it("never gives a viewer salary access, even if asked", async () => {
    const r = await call("POST", "/users", { username: "viewer1", displayName: "View", role: "viewer", salaryAccess: true }, adminCookie);
    expect(r.body.user.salaryAccess).toBe(false);
    const up = await call("PATCH", `/users/${r.body.user.id}`, { salaryAccess: true }, adminCookie);
    expect(up.body.user.salaryAccess).toBe(false);
  });

  it("turning on salary for HR takes effect at next sign-in and signs the user out now", async () => {
    const up = await call("PATCH", `/users/${hrId}`, { salaryAccess: true }, adminCookie);
    expect(up.body.user.salaryAccess).toBe(true);
    expect((await call("GET", "/auth/me", undefined, hrCookie)).status).toBe(401);
    const login = await call("POST", "/auth/login", { username: "priya.hr", password: "jasmine-river-77" });
    expect(login.body.user.permissions).toContain("salary.run");
    hrCookie = login.cookie!;
  });

  it("protects the last admin and the admin's own account", async () => {
    const meId = (await call("GET", "/auth/me", undefined, adminCookie)).body.user.id;
    expect((await call("PATCH", `/users/${meId}`, { disabled: true }, adminCookie)).body.error.code).toBe("cannot_disable_self");
    expect((await call("PATCH", `/users/${meId}`, { role: "hr" }, adminCookie)).body.error.code).toBe("cannot_change_own_role");
  });

  it("gives the same answer for unknown user and wrong password, then locks after 5 failures", async () => {
    const a = await call("POST", "/auth/login", { username: "nobody", password: "whatever-123" });
    const b = await call("POST", "/auth/login", { username: "priya.hr", password: "wrong-password-1" });
    expect(a.status).toBe(401); expect(b.status).toBe(401);
    expect(a.body.error.code).toBe(b.body.error.code);
    for (let i = 0; i < 4; i++) await call("POST", "/auth/login", { username: "priya.hr", password: "wrong-password-1" });
    const locked = await call("POST", "/auth/login", { username: "priya.hr", password: "jasmine-river-77" });
    expect(locked.status).toBe(423);
    expect(locked.body.error.code).toBe("account_locked");
  });

  it("admin reset unlocks the user and forces a new password", async () => {
    const r = await call("POST", `/users/${hrId}/reset-password`, undefined, adminCookie);
    expect(r.status).toBe(200);
    const login = await call("POST", "/auth/login", { username: "priya.hr", password: r.body.temporaryPassword });
    expect(login.status).toBe(200);
    expect(login.body.user.mustChangePassword).toBe(true);
  });

  it("disabling a user ends their sessions and blocks sign-in", async () => {
    const v = await call("POST", "/users", { username: "temp.user", displayName: "T", role: "viewer" }, adminCookie);
    const login = await call("POST", "/auth/login", { username: "temp.user", password: v.body.temporaryPassword });
    expect(login.status).toBe(200);
    await call("PATCH", `/users/${v.body.user.id}`, { disabled: true }, adminCookie);
    expect((await call("GET", "/auth/me", undefined, login.cookie)).status).toBe(401);
    const again = await call("POST", "/auth/login", { username: "temp.user", password: v.body.temporaryPassword });
    expect(again.body.error.code).toBe("account_disabled");
  });

  it("expires a session after 30 idle minutes", async () => {
    const login = await call("POST", "/auth/login", { username: "owner", password: ADMIN_PW });
    await pool.query("UPDATE user_session SET last_seen_at = now() - interval '31 minutes' WHERE user_id = (SELECT id FROM app_user WHERE username='owner')");
    expect((await call("GET", "/auth/me", undefined, login.cookie)).status).toBe(401);
    adminCookie = (await call("POST", "/auth/login", { username: "owner", password: ADMIN_PW })).cookie!;
  });

  it("recovers the admin with the recovery code, which then stops working", async () => {
    const bad = await call("POST", "/auth/recover", { username: "owner", recoveryCode: "AAAAA-AAAAA-AAAAA-AAAAA-AAAAA", newPassword: "new-admin-pass-1" });
    expect(bad.status).toBe(401);
    const ok = await call("POST", "/auth/recover", { username: "owner", recoveryCode: recoveryCode.toLowerCase().replace(/-/g, " "), newPassword: "new-admin-pass-1" });
    expect(ok.status).toBe(200);
    expect(ok.body.newRecoveryCode).not.toBe(recoveryCode);
    expect((await call("GET", "/auth/me", undefined, adminCookie)).status).toBe(401); // old sessions ended
    const reuse = await call("POST", "/auth/recover", { username: "owner", recoveryCode, newPassword: "another-pass-22" });
    expect(reuse.status).toBe(401);
    adminCookie = ok.cookie!;
  });

  it("keeps an audit log of these events with no secrets in it", async () => {
    const r = await call("GET", "/audit?pageSize=200", undefined, adminCookie);
    const actions = r.body.items.map((i: any) => i.action);
    for (const a of ["setup.completed", "user.created", "login.success", "login.failed", "login.locked",
      "password.changed", "user.password_reset", "user.disabled", "user.updated", "password.recovered"]) expect(actions).toContain(a);
    const all = JSON.stringify(r.body.items);
    for (const secret of [ADMIN_PW, "jasmine-river-77", recoveryCode, hrTemp]) expect(all).not.toContain(secret);
  });
});

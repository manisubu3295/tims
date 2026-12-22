import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { migrate, MIGRATIONS_DIR } from "../src";
import { freshDatabase, hasDevDb } from "./helpers";

describe.skipIf(!hasDevDb)("migrations (needs dev db: pnpm dev:db)", () => {
  let pool: Pool, drop: () => Promise<void>;
  beforeAll(async () => ({ pool, drop } = await freshDatabase("migrate")));
  afterAll(async () => drop?.());

  it("applies all migrations once, then nothing", async () => {
    const first = await migrate(pool);
    expect(first.applied).toContain("0001_foundation.sql");
    const second = await migrate(pool);
    expect(second.applied).toEqual([]);
  });

  it("creates the default tenant and settings", async () => {
    const t = await pool.query("SELECT id FROM tenant");
    expect(t.rows).toEqual([{ id: "00000000-0000-0000-0000-000000000001" }]);
    const s = await pool.query("SELECT key FROM app_setting ORDER BY key");
    expect(s.rows.map((r) => r.key)).toEqual([
      "checklist.breaks", "checklist.machines", "checklist.night_work", "checklist.overtime", "checklist.pay_day", "checklist.shifts", "checklist.week_start",
      "network.lanAccess", "retention.years"]);
    // salary cannot be approved until the Admin confirms each of these (phase 4)
    expect((await pool.query("SELECT count(*)::int n FROM app_setting WHERE key LIKE 'checklist.%' AND confirmed")).rows[0].n).toBe(0);
    expect((await pool.query("SELECT name, frequency, week_start FROM pay_group WHERE is_default")).rows).toEqual([{ name: "All staff", frequency: "weekly", week_start: 1 }]);
  });

  it("refuses a migration file that changed after being applied", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tims-mig-"));
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    writeFileSync(join(dir, "0001_foundation.sql"), "-- edited\n");
    await expect(migrate(pool, dir)).rejects.toThrow(/changed after it was applied/);
  });

  it("rolls back a failing migration completely", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tims-mig-"));
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    writeFileSync(join(dir, "9999_broken.sql"), "CREATE TABLE half_done (id int); SELECT 1/0;");
    await expect(migrate(pool, dir)).rejects.toThrow(/9999_broken.sql failed/);
    const t = await pool.query("SELECT to_regclass('half_done') AS t");
    expect(t.rows[0].t).toBeNull();
    const m = await pool.query("SELECT 1 FROM schema_migration WHERE version = '9999_broken.sql'");
    expect(m.rowCount).toBe(0);
  });

  it("keeps the audit log append-only", async () => {
    await pool.query("INSERT INTO audit_log (tenant_id, action) VALUES ('00000000-0000-0000-0000-000000000001', 'test')");
    await expect(pool.query("UPDATE audit_log SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM audit_log")).rejects.toThrow(/append-only/);
  });

  it("forbids salary access for viewers at the database level too", async () => {
    await expect(pool.query(`INSERT INTO app_user (tenant_id, username, display_name, role, salary_access, password_hash)
      VALUES ('00000000-0000-0000-0000-000000000001', 'view1', 'V', 'viewer', true, 'x')`)).rejects.toThrow(/viewer_no_salary/);
  });
});

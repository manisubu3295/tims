import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool } from "pg";

export const MIGRATIONS_DIR = join(__dirname, "..", "migrations");
const LOCK_ID = 7_315_004_001; // advisory lock: only one migrator at a time

export interface MigrationResult { applied: string[]; alreadyApplied: number }

/**
 * Plain SQL migrations, applied in file-name order, each in its own transaction.
 * A changed file that was already applied is an error: migrations are never edited, only added.
 */
export async function migrate(pool: Pool, dir = MIGRATIONS_DIR): Promise<MigrationResult> {
  const c = await pool.connect();
  try {
    await c.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migration (
      version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Map<string, string>(
      (await c.query<{ version: string; checksum: string }>("SELECT version, checksum FROM schema_migration")).rows
        .map((r) => [r.version, r.checksum]));
    const files = readdirSync(dir).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
    const applied: string[] = [];
    for (const f of files) {
      const sql = readFileSync(join(dir, f), "utf8");
      const sum = createHash("sha256").update(sql).digest("hex");
      const prev = done.get(f);
      if (prev) {
        if (prev !== sum) throw new Error(`Migration ${f} was changed after it was applied. Add a new migration instead.`);
        continue;
      }
      await c.query("BEGIN");
      try {
        await c.query(sql);
        await c.query("INSERT INTO schema_migration (version, checksum) VALUES ($1, $2)", [f, sum]);
        await c.query("COMMIT");
        applied.push(f);
      } catch (e) {
        await c.query("ROLLBACK");
        throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
      }
    }
    return { applied, alreadyApplied: done.size };
  } finally {
    await c.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    c.release();
  }
}

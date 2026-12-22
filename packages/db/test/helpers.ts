import { existsSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { loadConnection, createPool, type DbConfig } from "../src";

export const devConnFile = join(__dirname, "..", "..", "..", ".dev", "connection.json");
export const hasDevDb = existsSync(devConnFile);

/** A throw-away database per test file, created and dropped through the owner login. */
export async function freshDatabase(name: string): Promise<{ pool: Pool; cfg: DbConfig; drop: () => Promise<void> }> {
  const owner = loadConnection(devConnFile, "owner");
  const app = loadConnection(devConnFile, "app");
  const admin = new Pool({ ...owner, database: "postgres", max: 1 });
  const db = `tims_test_${name}_${process.pid}`;
  await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${db} OWNER ${app.user} TEMPLATE template0`);
  const cfg = { ...app, database: db };
  const pool = createPool(cfg, 5);
  return { pool, cfg, drop: async () => { await pool.end(); await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); await admin.end(); } };
}

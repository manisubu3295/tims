import { Pool, types } from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema";

export * from "./migrate";
export * from "./connection";
export { schema };
export type Db = NodePgDatabase<typeof schema>;

// `timestamp without time zone` (punch wall-clock times, later phases) must come back as text, never a shifted Date.
types.setTypeParser(1114, (v: string) => v);
// numeric (money) must never become a float
types.setTypeParser(1700, (v: string) => v);

export interface DbConfig { host: string; port: number; user: string; password: string; database: string }

export function createPool(cfg: DbConfig, max = 10): Pool {
  const pool = new Pool({ ...cfg, max, application_name: "tims", connectionTimeoutMillis: 10_000 });
  pool.on("error", () => { /* idle client lost (e.g. DB restart); next query reconnects */ });
  return pool;
}
export function createDb(pool: Pool): Db {
  return drizzle(pool, { schema });
}

import "reflect-metadata";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPool, loadConnection } from "@tims/db";
import { configFromEnv } from "./config";
import { ReaderAgent } from "./reader/agent";
import { defaultPgBin } from "./backup/database";
import { clearLeftovers } from "./backup/leftovers";

const AGENT_LOCK = 7315004020;

/** The reading service (TIMS-Reader): its own process, so a crash here never touches the screens, nor theirs the reading. */
async function main() {
  const cfg = configFromEnv(), pool = createPool(loadConnection(cfg.connectionFile), 6);
  const version: string = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")).version;
  // After a reboot the database may still be starting, and the application applies updates to it first.
  for (let tries = 1; ; tries++) {
    // This service restarts whenever it loses the database, so it is the one that notices a database that cannot come back.
    if (tries % 5 === 0) { const n = await clearLeftovers(cfg.pgBin ?? defaultPgBin()); if (n) console.warn(`ended ${n} leftover database process(es)`); }
    try { if ((await pool.query("SELECT to_regclass('public.reader_job') IS NOT NULL ready")).rows[0].ready) break; }
    catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  // Only one reader works at a time. The lock lives as long as its connection; losing it ends the process and the service restarts it.
  const lock = await pool.connect();
  lock.on("error", () => { console.error("[reader] lost the database; restarting"); process.exit(1); });
  while (!(await lock.query("SELECT pg_try_advisory_lock($1) ok", [AGENT_LOCK])).rows[0].ok) await new Promise((r) => setTimeout(r, 5000));

  const agent = new ReaderAgent(pool, { workDir: join(cfg.dataDir, "reading"), version });
  await agent.recover();
  agent.start();
  console.log(`TIMS reader ${version} started`);
  const stop = async () => { await Promise.race([agent.stop(), new Promise((r) => setTimeout(r, 15_000))]); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e) => { console.error("TIMS reader failed to start:", e); process.exit(1); });

// Phase 0, test 4: stand-in for the reader agent. Writes a heartbeat line every 10 s with its memory use.
// Also connects to the spike PostgreSQL each minute, to prove service-to-service access works.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
const root = process.env.TIMS_SPIKE_ROOT ?? "C:/ProgramData/TIMS-Spike";
const logDir = join(root, "agent");
mkdirSync(logDir, { recursive: true });
const log = (o) => appendFileSync(join(logDir, "heartbeat.jsonl"), JSON.stringify({ t: new Date().toISOString(), pid: process.pid, ...o }) + "\n");
log({ event: "start", user: process.env.USERNAME, node: process.version });
let n = 0;
setInterval(async () => {
  const m = process.memoryUsage();
  const beat = { event: "beat", n: ++n, rssMB: +(m.rss / 1048576).toFixed(1), heapMB: +(m.heapUsed / 1048576).toFixed(1) };
  if (n % 6 === 0) {
    try {
      const pw = readFileSync(join(root, "secrets", "pg.pw"), "utf8").trim();
      const c = new pg.Client({ host: "127.0.0.1", port: 55432, user: "tims_admin", password: pw, database: "postgres" });
      c.on("error", () => {});
      await c.connect(); await c.query("SELECT 1"); await c.end();
      beat.db = "ok";
    } catch (e) { beat.db = "error: " + (e.code ?? e.message); }
  }
  log(beat);
}, 10_000);
process.on("SIGTERM", () => { log({ event: "stop" }); process.exit(0); });

// Phase 0, test 1b: repeated hard kill of PostgreSQL during writes.
// Each cycle: start server -> write batches -> taskkill /F /T at a random moment -> restart -> verify.
// PASS = every batch whose COMMIT returned is fully present, and no batch is partially present.
// Note: this kills processes; it does not cut disk power. A real power-cut run is still needed on hardware.
import pg from "pg";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bin = resolve(here, "..", ".work", "pg19", "pgsql", "bin");
const root = "C:/ProgramData/TIMS-Spike";
const pgdata = join(root, "pgdata");
const port = 55432;
const password = readFileSync(join(root, "secrets", "pg.pw"), "utf8").trim();
// modes: "<n>" kill cycles (default 5) | "power-write" write until power is cut | "power-verify" after reboot
const mode = process.argv[2] ?? "5";
const cycles = Number(mode);
const ackFile = join(root, "ack.txt");
const BATCH = 50;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  const p = spawn(join(bin, "pg_ctl.exe"), ["-D", pgdata, "-l", join(root, "pg.log"), "-w", "-t", "60", "start"],
    { stdio: "ignore", detached: true, windowsHide: true });
  return new Promise((res, rej) => p.on("exit", (c) => (c === 0 ? res() : rej(new Error("pg_ctl start exit " + c)))));
}
function postmasterPid() {
  const f = join(pgdata, "postmaster.pid");
  return existsSync(f) ? Number(readFileSync(f, "utf8").split(/\r?\n/)[0]) : null;
}
function hardKill() {
  const pid = postmasterPid();
  if (!pid) return false;
  try { execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" }); } catch {}
  return true;
}
async function connect() {
  const c = new pg.Client({ host: "127.0.0.1", port, user: "tims_admin", password, database: "postgres" });
  c.on("error", () => {}); // connection loss during kill is expected
  await c.connect();
  return c;
}

let acked = 0; // highest batch whose COMMIT returned
async function writeUntilKilled(killAfterMs) {
  const c = await connect();
  let b = (await c.query("SELECT coalesce(max(batch),0)+1 AS b FROM crash_punch")).rows[0].b;
  const killer = sleep(killAfterMs).then(hardKill);
  try {
    for (;;) {
      await c.query("BEGIN");
      const vals = [], params = [];
      for (let s = 0; s < BATCH; s++) {
        const o = params.length;
        vals.push(`($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6})`);
        params.push(b, s, "M" + (s % 7), String(1000 + s), new Date(2026, 10, 1, 8, s), "x".repeat(200));
      }
      await c.query(`INSERT INTO crash_punch VALUES ${vals.join(",")}`, params);
      await c.query("COMMIT");
      acked = b++;
    }
  } catch { /* killed */ }
  await killer;
  c.end().catch(() => {});
}
async function verify() {
  const c = await connect();
  const { rows } = await c.query("SELECT batch, count(*)::int AS n FROM crash_punch GROUP BY batch ORDER BY batch");
  await c.end();
  const present = new Set(rows.map((r) => r.batch));
  let lost = 0;
  for (let i = 1; i <= acked; i++) if (!present.has(i)) lost++;
  const partial = rows.filter((r) => r.n !== BATCH).length;
  const maxInDb = rows.length ? rows.at(-1).batch : 0;
  return { acked, maxInDb, partial, lost, ok: partial === 0 && lost === 0 };
}

if (mode === "power-write" || mode === "power-verify") {
  const { writeFileSync, openSync, writeSync, fsyncSync, closeSync } = await import("node:fs");
  const c0 = await connect().catch(async () => { await startServer(); return connect(); });
  if (mode === "power-write") {
    await c0.query("DROP TABLE IF EXISTS crash_punch");
    await c0.query(`CREATE TABLE crash_punch (batch int NOT NULL, seq int NOT NULL, machine text NOT NULL,
      enrolled text NOT NULL, punch_at timestamp NOT NULL, payload text NOT NULL, PRIMARY KEY (batch, seq))`);
    await c0.end();
    const save = (n) => { const fd = openSync(ackFile, "w"); writeSync(fd, String(n)); fsyncSync(fd); closeSync(fd); };
    console.log("Writing. Cut the power now. After boot run: node t1-postgres/crash-loop.mjs power-verify");
    const orig = writeUntilKilled;
    let last = 0; setInterval(() => { if (acked !== last) { save(acked); last = acked; } }, 50);
    await orig(10 * 60 * 1000); // 10 minutes, then kill as a fallback
    process.exit(0);
  } else {
    await c0.end();
    acked = existsSync(ackFile) ? Number(readFileSync(ackFile, "utf8")) : 0;
    const v = await verify();
    console.log(JSON.stringify({ ...v, result: v.ok ? "PASS" : "FAIL" }));
    process.exit(v.ok ? 0 : 1);
  }
}

// setup
await startServer();
{
  const c = await connect();
  await c.query("DROP TABLE IF EXISTS crash_punch");
  await c.query(`CREATE TABLE crash_punch (batch int NOT NULL, seq int NOT NULL, machine text NOT NULL,
    enrolled text NOT NULL, punch_at timestamp NOT NULL, payload text NOT NULL, PRIMARY KEY (batch, seq))`);
  await c.end();
}
let allOk = true;
for (let i = 1; i <= cycles; i++) {
  const killAt = 1500 + Math.floor(Math.random() * 4000);
  await writeUntilKilled(killAt);
  await sleep(1500);
  const t0 = Date.now();
  await startServer();
  const v = await verify();
  allOk &&= v.ok;
  console.log(`cycle ${i}: killed at ${killAt} ms, restart ${Date.now() - t0} ms, acked=${v.acked}, inDb=${v.maxInDb}, ` +
    `partial=${v.partial}, lost=${v.lost} -> ${v.ok ? "PASS" : "FAIL"}`);
}
console.log(allOk ? "RESULT: PASS" : "RESULT: FAIL");
process.exit(allOk ? 0 : 1);

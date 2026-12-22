// Long-run and power-cut tests with the real application, the real reader and a private database. No admin rights needed.
//   node packages/installer/test/endurance.mjs soak  [--hours 72 | --minutes 10] [--every 300] [--out <folder>]
//   node packages/installer/test/endurance.mjs crash [--cuts 8]
// soak:  every round adds punches to a watched CSV file, has the Access file read again, opens screens, and notes memory in memory.csv.
// crash: kills the database, the application and the reader without warning in the middle of the work, starts them again and counts.
//        This is a program crash, not a real power cut: Windows itself keeps running. The real one stays a hand test.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as pg from "../runtime/pg.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."), api = join(repo, "packages", "api"), binDir = join(repo, "packages", "installer", "vendor", "pgsql", "bin");
const req = createRequire(join(api, "package.json")), { createPool, loadConnection } = req("@tims/db");
const mode = process.argv[2], opt = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
if (!["soak", "crash"].includes(mode)) { console.error("usage: endurance.mjs soak|crash"); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = resolve(opt("out", join(repo, ".dev", `${mode}-${process.pid}`)));
if (existsSync(root)) { console.error(`${root} already exists; choose another --out folder`); process.exit(2); }
const dataDir = join(root, "pgdata"), conn = join(root, "connection.json"), drop = join(root, "drop"), mdb = join(root, "mdb");
for (const d of [drop, mdb, join(root, "data")]) mkdirSync(d, { recursive: true });
const PORT = await pg.findFreePort(mode === "soak" ? 55640 : 55660, 55679), HTTP = await pg.findFreePort(mode === "soak" ? 55610 : 55625, 55639), URL = `http://127.0.0.1:${HTTP}/api/v1`;

const procs = {}, restarts = { api: 0, reader: 0 };
let stopping = false;
function start(name) {
  const p = spawn(process.execPath, [join(api, "dist", name === "api" ? "main.js" : "agent-main.js")], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_ENV: "production", TIMS_CONNECTION: conn, TIMS_PORT: String(HTTP), TIMS_DATA_DIR: join(root, "data"), UV_THREADPOOL_SIZE: "16", TIMS_PG_BIN: binDir } });
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => appendFileSync(join(root, `${name}.log`), d));
  // the Windows service manager restarts a program that ended by itself; so does this
  p.on("exit", (code) => { if (procs[name] === p && !stopping) { restarts[name]++; appendFileSync(join(root, `${name}.log`), `ended with ${code}\n`); setTimeout(() => { if (!stopping && procs[name] === p) start(name); }, 1000); } });
  procs[name] = p;
}
const kill = (name) => { const p = procs[name]; procs[name] = null; p?.kill("SIGKILL"); };

let cookie = "";
async function call(method, url, body, raw) {
  const r = await fetch(URL + url, { method, headers: { "x-tims-request": "1", cookie, ...(raw ? { "content-type": "application/octet-stream", "x-file-name": raw } : body ? { "content-type": "application/json" } : {}) }, body: raw ? body : body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) });
  const s = r.headers.get("set-cookie"); if (s) cookie = s.split(";")[0];
  const j = await r.json(); if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${JSON.stringify(j)}`); return j;
}
async function until(what, fn, ms = 90_000) { const t = Date.now(); for (;;) { try { const v = await fn(); if (v) return v; } catch { /* not yet */ } if (Date.now() - t > ms) throw new Error(`timed out: ${what}`); await sleep(200); } }
const memory = (pid) => new Promise((ok) => execFile("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { windowsHide: true }, (_e, out) => ok(Number((/"([\d.,]+) K"/.exec(out)?.[1] ?? "0").replace(/[.,]/g, "")) / 1024)));

let made = 0, pool;
const stamp = (n) => { const d = new Date(Date.UTC(2026, 0, 1) + n * 1000); return d.toISOString().slice(0, 19).replace("T", " "); };
/** `n` new punches, each at its own second, so every one must be stored exactly once */
const lines = (n) => Array.from({ length: n }, () => { made++; return `${1 + (made % 200)},${stamp(made)}`; }).join("\r\n") + "\r\n";
const stored = async (src) => Number((await pool.query("SELECT count(*) n FROM raw_punch r JOIN machine m ON m.id = r.machine_id WHERE m.source_id = $1", [src])).rows[0].n);
let failed = 0;
const check = (what, good, extra = "") => { if (!good) failed++; console.log(`${good ? "ok  " : "FAIL"} ${what} ${extra}`); };

try {
  const superPassword = pg.randomPassword(), appPassword = pg.randomPassword();
  pg.initCluster({ binDir, dataDir, port: PORT, superPassword, log: () => {} });
  await pg.startUserProcess({ binDir, dataDir });
  pg.createAppDatabase({ binDir, port: PORT, superPassword, appPassword });
  pg.writeConnectionFile(conn, { port: PORT, appPassword, superPassword });
  pool = createPool(loadConnection(conn), 3);
  start("api");
  await until("application starts", async () => (await call("GET", "/health")).ok);
  await call("POST", "/setup", { company: { name: "Long run" }, admin: { username: "tester", displayName: "Tester", password: "monsoon-ledger-42" } });
  const csv = (await call("POST", "/sources", { name: "Growing file" })).source.id;
  const u = await call("POST", `/uploads?sourceId=${csv}`, "User ID,Log Date\r\n" + lines(10), "first.csv");
  await call("POST", `/uploads/${u.upload.id}/import`, { sourceId: csv, mapping: u.inspect.suggested, range: { preset: "all" }, machines: { "": { newName: "Gate" } } });
  await call("PUT", `/sources/${csv}/reading`, { kind: "folder", config: { folder: drop, pattern: "*.csv" }, enabled: true, intervalMinutes: 1 });
  const essl = (await call("POST", "/sources", { name: "Access file" })).source.id, sample = join(repo, ".dev", "sample");
  const esslPunches = JSON.parse(readFileSync(join(sample, "expected.json"), "utf8")).essl.uniquePunches;
  copyFileSync(join(sample, "essl-etimetracklite.mdb"), join(mdb, "eTimeTrackLite_1.mdb"));
  await call("PUT", `/sources/${essl}/reading`, { kind: "access", config: { folder: mdb, pattern: "eTimeTrackLite_*.mdb" }, enabled: true, intervalMinutes: 1, lookbackDays: 400 });
  start("reader");

  const readNow = () => pool.query("UPDATE source_state SET next_run_at = now()");
  const caughtUp = () => until("all punches stored", async () => { await readNow(); return (await stored(csv)) === made; }, 120_000);

  if (mode === "soak") {
    const every = Number(opt("every", "300")) * 1000, length = opt("hours") ? Number(opt("hours")) * 3_600_000 : Number(opt("minutes", "10")) * 60_000;
    const log = join(root, "memory.csv"), t0 = Date.now(), seen = [];
    let day = 0, file = "", rounds = 0, lastSign = Date.now(), reads = 0;
    appendFileSync(log, "minutes,round,punches,application_mb,reader_mb,database_mb\n");
    console.log(`long run for ${(length / 60_000).toFixed(0)} minutes, a round every ${every / 1000} s; memory in ${log}`);
    while (Date.now() - t0 < length) {
      const began = Date.now();
      if (rounds % 50 === 0) { file = join(drop, `day-${String(++day).padStart(4, "0")}.csv`); writeFileSync(file, "User ID,Log Date\r\n"); }   // a new file now and then, as a vendor would
      appendFileSync(file, lines(200));
      // the Access file counts as changed, so it is copied and read in full
      copyFileSync(join(sample, "essl-etimetracklite.mdb"), join(mdb, "eTimeTrackLite_1.mdb")); const now = new Date(); utimesSync(join(mdb, "eTimeTrackLite_1.mdb"), now, now);
      const from = (await pool.query("SELECT now() t")).rows[0].t;
      await readNow();
      await until("round", async () => (await stored(csv)) === made && Number((await pool.query("SELECT count(*) n FROM source_state WHERE last_success > $1", [from])).rows[0].n) === 2 || (await readNow(), false), 90_000);
      reads += 2; rounds++;
      if (Date.now() - lastSign > 20 * 60_000) { await call("POST", "/auth/login", { username: "tester", password: "monsoon-ledger-42" }); lastSign = Date.now(); }
      for (const s of ["/sources/status", "/machines", "/punches/summary", "/imports?pageSize=10", "/timesheet/today"]) await call("GET", s);
      const a = await memory(procs.api.pid), r = await memory(procs.reader.pid);
      seen.push({ a, r });
      appendFileSync(log, [((Date.now() - t0) / 60_000).toFixed(1), rounds, made, a.toFixed(0), r.toFixed(0), Math.round(Number((await pool.query("SELECT pg_database_size(current_database()) n")).rows[0].n) / 1048576)].join(",") + "\n");
      await sleep(Math.max(0, every - (Date.now() - began)));
    }
    const mid = (l, k) => { const s = l.map((x) => x[k]).sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }, q = Math.max(1, Math.floor(seen.length / 4));
    check("rounds done", rounds > 0, `${rounds} rounds, ${reads} reads, ${made} punches in ${((Date.now() - t0) / 3_600_000).toFixed(2)} hours`);
    check("every punch stored once", (await stored(csv)) === made && (await stored(essl)) === esslPunches);
    check("nothing crashed", restarts.api === 0 && restarts.reader === 0, JSON.stringify(restarts));
    // compared after the warm-up: the second quarter of the run against the last
    for (const [k, name] of [["a", "application"], ["r", "reader"]]) { const x = mid(seen.slice(q, 2 * q), k), y = mid(seen.slice(-q), k); check(`${name} memory does not grow`, y < x * 1.1 + 10, `${x.toFixed(0)} MB -> ${y.toFixed(0)} MB, highest ${Math.max(...seen.map((s) => s[k])).toFixed(0)} MB`); }
  } else {
    const cuts = Number(opt("cuts", "8")); let during = 0, blocked = 0;
    await caughtUp();
    for (let i = 1; i <= cuts; i++) {
      writeFileSync(join(drop, `cut-${i}.csv`), "User ID,Log Date\r\n" + lines(20_000));
      const before = await stored(csv); await readNow();
      // wait until the import is writing, then strike a little later each time
      const writing = () => pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = 'tims' AND pid <> pg_backend_pid() AND xact_start IS NOT NULL AND backend_type = 'client backend'").then((r) => r.rowCount > 0);
      await until("import starts", writing, 30_000);
      await sleep(Math.floor(((i - 1) / cuts) * 700));
      if (await writing().catch(() => true)) during++;
      const master = Number(readFileSync(join(dataDir, "postmaster.pid"), "utf8").split(/\r?\n/)[0]);
      kill("reader"); kill("api");
      try { execFileSync("taskkill", ["/F", "/T", "/PID", String(master)], { stdio: "ignore", windowsHide: true }); } catch { /* some children were already gone */ }
      await sleep(1500);
      const t = Date.now();
      start("reader"); start("api");                                             // before the database, as can happen after a power cut
      // Windows starts the database service again until it stays up; so does this
      for (let n = 1; ; n++) { try { await pg.startUserProcess({ binDir, dataDir }); break; } catch (e) { if (n > 30) throw e; blocked = n; await sleep(2000); } }
      if (blocked) { console.log(`     (a leftover process blocked the database until the reader ended it)`); blocked = 0; }
      await until("application is back", async () => (await call("GET", "/health")).ok);
      const back = ((Date.now() - t) / 1000).toFixed(1), half = (await stored(csv)) - before;
      check(`cut ${i}: whole files or nothing`, half === 0 || half === 20_000, `(${half} of 20000 stored at the cut, working again after ${back} s)`);
      await caughtUp();
      check(`cut ${i}: every punch stored once`, (await stored(csv)) === made, `${made}`);
    }
    check("most cuts hit an import while it was writing", during > cuts / 2, `${during} of ${cuts}`);
    const errors = execFileSync(join(binDir, "pg_amcheck.exe"), ["-h", "127.0.0.1", "-p", String(PORT), "-U", pg.SUPERUSER, "-d", "tims", "--install-missing", "--heapallindexed"], { env: { ...process.env, PGPASSWORD: superPassword }, encoding: "utf8", windowsHide: true }).trim();
    check("the database files are sound", errors === "", errors.slice(0, 500));
  }
} catch (e) { failed++; console.error(e); }
finally {
  stopping = true; kill("reader"); kill("api"); await pool?.end().catch(() => {});
  try { pg.stopUserProcess({ binDir, dataDir }); } catch (e) { console.error(e.message); }
  if (!failed && mode === "crash") rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  else for (const d of [dataDir, drop, mdb, join(root, "data")]) if (!failed) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
console.log(failed ? `${failed} FAILED; logs in ${root}` : "all passed");
process.exit(failed ? 1 : 0);

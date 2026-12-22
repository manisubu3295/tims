// Speed and memory against the targets in docs/SPEC.md, with 1,000 invented employees: node packages/installer/test/speed.mjs [path to TIMS.exe]
// Uses the development database server with a throwaway database. Run it with nothing else busy.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."), api = join(repo, "packages", "api"), req = createRequire(join(api, "package.json"));
const { createPool, loadConnection } = req("@tims/db"), { Pool } = req("pg");
const PORT = 55494, URL = `http://127.0.0.1:${PORT}`, conn = join(repo, ".dev", "connection.json"), root = mkdtempSync(join(tmpdir(), "tims-speed-"));
const owner = loadConnection(conn, "owner"), cfg = loadConnection(conn), db = `tims_test_speed_${process.pid}`, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const admin = new Pool({ ...owner, database: "postgres", max: 1 }), mine = join(root, "connection.json");
writeFileSync(mine, JSON.stringify({ ...JSON.parse(readFileSync(conn, "utf8")), database: db }));
let failed = 0, cookie = "";
const target = (what, got, limit, unit) => { const ok = got < limit; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${what}: ${got.toFixed(1)} ${unit} (target under ${limit})`); };
async function call(method, url, body, file) {
  const r = await fetch(`${URL}/api/v1${url}`, { method, headers: { "x-tims-request": "1", cookie, ...(file ? { "content-type": "application/octet-stream", "x-file-name": file } : body ? { "content-type": "application/json" } : {}) }, body: file ? body : body && JSON.stringify(body) });
  const s = r.headers.get("set-cookie"); if (s) cookie = s.split(";")[0];
  const j = await r.json(); if (!r.ok) throw new Error(`${method} ${url}: ${JSON.stringify(j).slice(0, 400)}`); return j;
}
const timed = async (fn) => { const t = performance.now(), v = await fn(); return [(performance.now() - t) / 1000, v]; };
const memory = (pids) => new Promise((ok, no) => execFile("powershell.exe", ["-NoProfile", "-Command", `$s=0;$w=0; Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { $s+=$_.PrivateMemorySize64; $w+=$_.WorkingSet64 }; "$s $w"`], { windowsHide: true }, (e, out) => (e ? no(e) : ok(out.trim().split(" ").map((n) => Number(n) / 1048576)))));
const children = (pid) => new Promise((ok) => execFile("powershell.exe", ["-NoProfile", "-Command", `$a=Get-CimInstance Win32_Process; $l=@(${pid}); do { $n=$l.Count; $l=@($l + ($a | Where-Object { $l -contains $_.ParentProcessId } | ForEach-Object { $_.ProcessId }) | Select-Object -Unique) } while ($l.Count -gt $n); $l -join ','`], { windowsHide: true }, (_e, out) => ok(out.trim().split(",").map(Number))));

const procs = [];
try {
  await admin.query(`CREATE DATABASE ${db} OWNER ${cfg.user} TEMPLATE template0`);
  const env = { ...process.env, NODE_ENV: "production", TIMS_CONNECTION: mine, TIMS_PORT: String(PORT), TIMS_DATA_DIR: join(root, "data"), UV_THREADPOOL_SIZE: "16" };
  mkdirSync(join(root, "data"));
  for (const f of ["main.js", "agent-main.js"]) procs.push(spawn(process.execPath, [join(api, "dist", f)], { env, stdio: "ignore", windowsHide: true }));
  for (let i = 0; ; i++) { try { if ((await fetch(`${URL}/api/v1/health`)).ok) break; } catch { /* starting */ } if (i > 100) throw new Error("application did not start"); await sleep(300); }
  console.log(`this PC: ${cpus().length} threads (${cpus()[0].model.trim()}), ${Math.round(totalmem() / 1073741824)} GB. The targets are for 4 cores and 8 GB.`);
  await call("POST", "/setup", { company: { name: "Speed Mills" }, admin: { username: "tester", displayName: "Tester", password: "monsoon-ledger-42" } });

  // October 2026: 1,000 people, in, lunch out, lunch in, out. About 1 in 40 forgets the last punch.
  const rows = ["Card No,Name,Date Time"], two = (n) => String(n).padStart(2, "0");
  for (let d = 1; d <= 31; d++) { if (new Date(Date.UTC(2026, 9, d)).getUTCDay() === 0) continue;
    for (let p = 1; p <= 1000; p++) for (const [h, m] of [[7, 50 + (p * d) % 10], [12, 30 + p % 5], [13, (p + d) % 10], [17, (p * 7 + d) % 60]]) if (h !== 17 || (p + d) % 40) rows.push(`${p},Person ${p},2026-10-${two(d)} ${two(h)}:${two(m)}:${two(p % 60)}`); }
  const src = (await call("POST", "/sources", { name: "Big factory" })).source.id;
  const [imp] = await timed(async () => {
    const u = await call("POST", `/uploads?sourceId=${src}`, rows.join("\r\n"), "october.csv");
    await call("POST", `/uploads/${u.upload.id}/import`, { sourceId: src, range: { preset: "all" }, machines: { "": { newName: "Gate" } }, mapping: { hasHeader: true, enrolled: 0, name: 1, datetime: 2, date: null, time: null, code: null, machine: null, direction: null, dateOrder: "YMD" } });
  });
  console.log(`     ${(rows.length - 1).toLocaleString("en")} punches in one file`);
  target("import, for each 100,000 punches", imp * 100_000 / (rows.length - 1), 30, "s");
  await call("GET", "/reports/muster?from=2026-10-01&to=2026-10-02");
  for (const kind of ["muster", "overtime", "late_early"]) {
    const times = []; let n = 0;
    for (let i = 0; i < 3; i++) { const [s, r] = await timed(() => call("GET", `/reports/${kind}?from=2026-10-01&to=2026-10-31`)); times.push(s); n = r.rows.length; }
    target(`monthly report (${kind}, ${n} rows), slowest of 3`, Math.max(...times), 5, "s");
  }
  const [home] = await timed(() => Promise.all(["/punches/summary", "/timesheet/today", "/sources/status"].map((u) => call("GET", u))));
  target("Home figures", home, 1, "s");

  const exe = resolve(process.argv[2] ?? join(repo, "packages", "installer", "output", "stage", "desktop", "TIMS.exe"));
  if (!existsSync(exe)) console.log("skip window start and memory: no built window");
  else {
    // the finished page is recognised by its own first request to the API, seen in the session's last use
    const times = [];
    for (let i = 0; i < 3; i++) {
      const profile = join(root, `profile${i}`), t = performance.now();
      const w = spawn(exe, [`--user-data-dir=${profile}`, "--remote-debugging-port=55495"], { env: { ...process.env, TIMS_PORT: String(PORT) }, stdio: "ignore" }); procs.push(w);
      for (;;) {
        try { const page = (await (await fetch("http://127.0.0.1:55495/json")).json()).find((p) => p.type === "page" && p.url.startsWith(URL)); if (page) { const ready = await evaluate(page.webSocketDebuggerUrl, "!!document.querySelector('form input')"); if (ready) break; } } catch { /* not yet */ }
        if (performance.now() - t > 30_000) throw new Error("the window did not show the sign-in page"); await sleep(50);
      }
      times.push((performance.now() - t) / 1000);
      if (i === 2) {
        await sleep(20_000);
        const dbPid = Number(readFileSync(join(repo, ".dev", "pgdata", "postmaster.pid"), "utf8").split(/\r?\n/)[0]);
        const parts = { window: await children(w.pid), application: [procs[0].pid], reader: [procs[1].pid], database: await children(dbPid) }; let all = 0;
        for (const [k, pids] of Object.entries(parts)) { const [priv, ws] = await memory(pids); all += priv; console.log(`     ${k}: ${priv.toFixed(0)} MB private, ${ws.toFixed(0)} MB working set`); }
        target("idle memory with the window open (private)", all, 600, "MB");
      }
      w.kill(); await sleep(1500);
    }
    console.log(`     window starts: ${times.map((x) => x.toFixed(1)).join(", ")} s`);
    target("window ready (sign-in page usable), slowest of 3", Math.max(...times), 3, "s");
  }
} catch (e) { failed++; console.error(e); }
finally {
  for (const p of procs) p.kill();
  await sleep(1000);
  await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); await admin.end();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
console.log(failed ? `${failed} FAILED` : "all targets met");
process.exit(failed ? 1 : 0);

function evaluate(url, expression) {
  return new Promise((ok, no) => { const ws = new WebSocket(url); ws.onerror = () => no(new Error("window closed")); ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression } }));
    ws.onmessage = (m) => { ws.close(); ok(JSON.parse(m.data).result?.result?.value === true); }; });
}

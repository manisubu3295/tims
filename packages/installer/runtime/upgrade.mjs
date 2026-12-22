// Upgrades with a way back. Setup.exe runs `prepare` with the INSTALLED copy before it replaces any file:
//   node upgrade.mjs prepare --app "<program folder>" [--data "C:\ProgramData\TIMS"] [--no-services]
// It saves the database, checks that the saved copy opens, stops the services and sets the old program aside.
// configure.mjs (new version) then either finishes the upgrade or calls rollBack().
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as pg from "./pg.mjs";
import { unprotect } from "./secret.mjs";

const FOLDERS = ["api", "web", "desktop", "runtime", "pgsql", "winsw", "licenses"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = (exe, a) => { try { return execFileSync(exe, a, { stdio: "pipe", encoding: "utf8", windowsHide: true }); } catch (e) { return String(e.stdout ?? ""); } };

export const places = (appDir, dataRoot) => ({
  appDir, dataRoot, previous: join(appDir, "previous"), dir: join(dataRoot, "upgrade"),
  state: join(dataRoot, "upgrade", "state.json"), dump: join(dataRoot, "upgrade", "before.dump"),
  pgData: join(dataRoot, "pgdata"), pgOld: join(dataRoot, "pgdata-before-upgrade"), conn: join(dataRoot, "config", "connection.json"),
});
export const readState = (p) => { try { return JSON.parse(readFileSync(p.state, "utf8")); } catch { return null; } };
export function logins(p) {
  const c = JSON.parse(readFileSync(p.conn, "utf8"));
  return { port: c.port, superPassword: unprotect(c.owner.password.dpapi), appPassword: unprotect(c.password.dpapi) };
}
const migrationsOf = (binDir, l) => pg.psql({ binDir, ...l, db: pg.DB_NAME, sql: "SELECT version FROM schema_migration ORDER BY version" }).trim().split(/\r?\n/);

/** Antivirus and closing programs hold files for a moment, so a rename is tried for a while. */
async function move(from, to) {
  for (let i = 0; ; i++) {
    try { renameSync(from, to); return; }
    catch (e) { if (i >= 30 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e; await sleep(1000); }
  }
}

async function stopService(name) {
  const state = () => /STATE\s+:\s+\d+\s+(\w+)/.exec(quiet("sc.exe", ["query", name]))?.[1];
  if (!state()) return;
  if (state() !== "STOPPED") quiet("sc.exe", ["stop", name]);
  for (let i = 0; i < 60 && state() !== "STOPPED"; i++) await sleep(1000);
  if (state() !== "STOPPED") throw new Error(`${name} did not stop`);
}
export async function stopAll({ p, binDir, useServices }) {
  if (useServices) for (const s of ["TIMS-Reader", "TIMS-API", "TIMS-Database"]) await stopService(s);
  else if (binDir && existsSync(join(binDir, "pg_ctl.exe"))) pg.stopUserProcess({ binDir, dataDir: p.pgData });
}

/** Closes TIMS windows that run from this program folder, and nothing else. */
function closeWindows(appDir) {
  const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = `$d=[Console]::In.ReadToEnd().Trim(); $p=Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($d,[StringComparison]::OrdinalIgnoreCase) };
$p | ForEach-Object { [void]$_.CloseMainWindow() }; Start-Sleep -Milliseconds 1500; $p | Where-Object { -not $_.HasExited } | Stop-Process -Force`;
  try { execFileSync(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { input: join(appDir, "desktop") + "\\", stdio: ["pipe", "ignore", "ignore"], windowsHide: true }); } catch { /* none open */ }
}

export function dumpTo(file, binDir, l) {
  const env = { ...process.env, PGPASSWORD: l.superPassword, PGCLIENTENCODING: "UTF8" };
  rmSync(`${file}.part`, { force: true });
  execFileSync(join(binDir, "pg_dump.exe"), ["-h", "127.0.0.1", "-p", String(l.port), "-U", pg.SUPERUSER, "-d", pg.DB_NAME, "-Fc", "-Z", "zstd:3", "--no-owner", "--no-acl", "-f", `${file}.part`], { stdio: "pipe", env, windowsHide: true });
  execFileSync(join(binDir, "pg_restore.exe"), ["-f", "NUL", `${file}.part`], { stdio: "pipe", windowsHide: true });   // reads all of it
  renameSync(`${file}.part`, file);
}

/** Loads the saved copy into a new database, then puts it in place. The database being replaced goes only after that worked. */
export function loadDump(file, binDir, l, { replace }) {
  const fresh = `${pg.DB_NAME}_restoring`, sql = (s, db) => pg.psql({ binDir, port: l.port, superPassword: l.superPassword, sql: s, ...(db ? { db } : {}) });
  sql(`DROP DATABASE IF EXISTS ${fresh} WITH (FORCE)`);
  sql(`CREATE DATABASE ${fresh} OWNER ${pg.APP_USER} ENCODING 'UTF8' TEMPLATE template0`);
  execFileSync(join(binDir, "pg_restore.exe"), ["-h", "127.0.0.1", "-p", String(l.port), "-U", pg.APP_USER, "-d", fresh, "--no-owner", "--no-acl", "--exit-on-error", file],
    { stdio: "pipe", env: { ...process.env, PGPASSWORD: l.appPassword }, windowsHide: true });
  if (replace) sql(`DROP DATABASE IF EXISTS ${pg.DB_NAME} WITH (FORCE)`);
  sql(`ALTER DATABASE ${fresh} RENAME TO ${pg.DB_NAME}`);
}

export async function prepare({ appDir, dataRoot, useServices, log }) {
  const p = places(appDir, dataRoot), binDir = join(appDir, "pgsql", "bin");
  if (!existsSync(p.conn) || !existsSync(join(p.pgData, "PG_VERSION"))) { log("prepare: no data on this PC, nothing to save"); return; }
  mkdirSync(p.dir, { recursive: true });
  const cut = readState(p);
  if (cut && existsSync(p.previous)) {
    // An earlier upgrade was cut off (power cut, Setup closed). The version set aside then is still the good one.
    log("prepare: an earlier upgrade was cut off; continuing it with what was saved then");
    try { const l = logins(p); if (migrationsOf(binDir, l).join() === cut.migrations.join()) dumpTo(p.dump, binDir, l); } catch { /* the database is not running: the earlier copy stands */ }
    closeWindows(appDir);
    await stopAll({ p, binDir, useServices });
    for (const f of FOLDERS) if (existsSync(join(p.previous, f))) rmSync(join(appDir, f), { recursive: true, force: true });
    return;
  }
  rmSync(p.state, { force: true });
  rmSync(p.previous, { recursive: true, force: true });
  const l = logins(p);
  if (!useServices && !pg.isRunning({ binDir, dataDir: p.pgData })) await pg.startUserProcess({ binDir, dataDir: p.pgData });
  closeWindows(appDir);
  // nobody writes from here on, so nothing entered during the upgrade can be lost
  if (useServices) { await stopService("TIMS-Reader"); await stopService("TIMS-API"); }
  const moved = [];
  try {
    const migrations = migrationsOf(binDir, l);
    dumpTo(p.dump, binDir, l);
    log("prepare: data saved, and the saved copy opens");
    await stopAll({ p, binDir, useServices });
    mkdirSync(p.previous, { recursive: true });
    cpSync(join(appDir, "node"), join(p.previous, "node"), { recursive: true });   // copied: this script runs on it
    writeFileSync(p.state, JSON.stringify({ migrations, at: new Date().toISOString() }), { flush: true });
    for (const f of FOLDERS) if (existsSync(join(appDir, f))) { await move(join(appDir, f), join(p.previous, f)); moved.push(f); }
    log("prepare: the installed version is set aside");
  } catch (e) {
    for (const f of moved.reverse()) await move(join(p.previous, f), join(appDir, f));
    rmSync(p.state, { force: true });
    if (useServices) for (const s of ["TIMS-Database", "TIMS-API", "TIMS-Reader"]) quiet("sc.exe", ["start", s]);
    throw e;
  }
}

/** The new version works: the old program and the saved copy are no longer needed. The state goes first, so a power cut here only leaves files. */
export function finish({ appDir, dataRoot }) {
  const p = places(appDir, dataRoot);
  rmSync(p.state, { force: true });
  for (const d of [p.previous, p.dir, p.pgOld]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* removed by the next upgrade */ } }
}

/** Puts back the program and the data as they were before the upgrade, and starts them with the old version's own configurator. */
export async function rollBack({ appDir, dataRoot, useServices, log }) {
  const p = places(appDir, dataRoot), state = readState(p);
  if (!state || !existsSync(p.previous)) throw new Error("nothing to go back to");
  log("going back to the version that was installed before");
  await stopAll({ p, binDir: join(appDir, "pgsql", "bin"), useServices });
  for (const f of FOLDERS) if (existsSync(join(p.previous, f))) { rmSync(join(appDir, f), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); await move(join(p.previous, f), join(appDir, f)); }
  // this very script runs on node.exe: a running program can be renamed but not overwritten
  const node = join(appDir, "node");
  if (existsSync(join(p.previous, "node", "node.exe"))) {
    for (const f of readdirSync(node).filter((f) => f.startsWith("replaced-"))) { try { rmSync(join(node, f)); } catch { /* still running */ } }
    renameSync(join(node, "node.exe"), join(node, `replaced-${Date.now()}.exe`));
    cpSync(join(p.previous, "node"), node, { recursive: true });
  }
  const binDir = join(appDir, "pgsql", "bin"), l = logins(p);
  if (existsSync(p.pgOld)) {                                   // the database itself was on its way to a new major version
    rmSync(p.pgData, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    await move(p.pgOld, p.pgData);
  }
  await pg.startUserProcess({ binDir, dataDir: p.pgData });
  try {
    let now = null;
    try { now = migrationsOf(binDir, l).join(); } catch { /* the database was being replaced */ }
    if (now !== state.migrations.join()) { loadDump(p.dump, binDir, l, { replace: true }); log("data put back as it was before the upgrade"); }
  } finally { pg.stopUserProcess({ binDir, dataDir: p.pgData }); }
  rmSync(p.state, { force: true });
  execFileSync(join(node, "node.exe"), [join(appDir, "runtime", "configure.mjs"), "--app", appDir, "--data", dataRoot, ...(useServices ? [] : ["--no-services"])], { stdio: "pipe", windowsHide: true, cwd: appDir });
  rmSync(p.previous, { recursive: true, force: true });
  rmSync(p.dir, { recursive: true, force: true });
  log("the earlier version is running again");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const appDir = arg("app"), dataRoot = arg("data") ?? join(process.env.ProgramData ?? "C:\\ProgramData", "TIMS");
  mkdirSync(join(dataRoot, "logs"), { recursive: true });
  const log = (m) => { const line = `${new Date().toISOString()} ${m}`; console.log(line); writeFileSync(join(dataRoot, "logs", "install.log"), line + "\n", { flag: "a" }); };
  if (process.argv[2] !== "prepare" || !appDir) { console.error("usage: upgrade.mjs prepare --app <folder>"); process.exit(2); }
  prepare({ appDir, dataRoot, useServices: !process.argv.includes("--no-services"), log })
    .catch((e) => { log(`prepare FAILED: ${String(e.message).split(/\r?\n/)[0]}`); process.exit(1); });
}

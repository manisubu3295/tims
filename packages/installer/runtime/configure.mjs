// Post-install configurator. Run by Setup.exe (as Administrator) with the bundled Node:
//   node configure.mjs --app "<program folder>" [--data "C:\ProgramData\TIMS"] [--no-services]
// Safe to run again: an existing database is kept, services are re-registered, nothing is deleted.
// --no-services runs everything as user processes (used for testing without admin rights).
import { existsSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, cpSync, renameSync, rmSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import * as pg from "./pg.mjs";
import { finish, loadDump, logins, places, readState, rollBack } from "./upgrade.mjs";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]);
  return acc;
}, []));
const appDir = args.app;
const dataRoot = args.data ?? join(process.env.ProgramData ?? "C:\\ProgramData", "TIMS");
const useServices = !args["no-services"];
if (!appDir || !existsSync(appDir)) { console.error("--app <program folder> is required"); process.exit(2); }

const binDir = join(appDir, "pgsql", "bin");
const nodeExe = join(appDir, "node", "node.exe");
const pgData = join(dataRoot, "pgdata");
const configDir = join(dataRoot, "config");
const logDir = join(dataRoot, "logs");
const connFile = join(configDir, "connection.json");
const appCfgFile = join(configDir, "app.json");
const DB_SERVICE = "TIMS-Database";
const API_SERVICE = "TIMS-API";
const READER_SERVICE = "TIMS-Reader";

mkdirSync(logDir, { recursive: true });
mkdirSync(configDir, { recursive: true });
const logFile = join(logDir, "install.log");
// Never log passwords: only steps and outcomes.
const log = (m) => { const line = `${new Date().toISOString()} ${m}`; console.log(line); appendFileSync(logFile, line + "\n"); };
const run = (exe, a) => execFileSync(exe, a, { stdio: "pipe", encoding: "utf8", windowsHide: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SID = { networkService: "*S-1-5-20", admins: "*S-1-5-32-544", system: "*S-1-5-18", users: "*S-1-5-32-545" };

function serviceExists(name) { try { run("sc.exe", ["query", name]); return true; } catch { return false; } }
function serviceState(name) { try { return /STATE\s+:\s+\d+\s+(\w+)/.exec(run("sc.exe", ["query", name]))?.[1] ?? "UNKNOWN"; } catch { return "MISSING"; } }
async function startService(name, timeoutMs = 90_000) {
  if (serviceState(name) !== "RUNNING") { try { run("sc.exe", ["start", name]); } catch { /* may already be starting */ } }
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (serviceState(name) === "RUNNING") return; await sleep(1000); }
  throw new Error(`${name} did not start within ${timeoutMs / 1000} s`);
}

async function waitForPg(port, superPassword) {
  for (let i = 0; i < 60; i++) {
    try { pg.psql({ binDir, port, superPassword, sql: "SELECT 1" }); return; } catch { await sleep(1000); }
  }
  throw new Error("database did not accept connections");
}

async function waitForApi(port, ended = () => false) {
  for (let i = 0; i < 90 && !ended(); i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/v1/health`); if (r.ok) return await r.json(); } catch { /* starting */ }
    await sleep(1000);
  }
  throw new Error("TIMS API did not answer on its health check");
}

/** A new major version of PostgreSQL cannot open the old data files: a new cluster is made and the saved copy loaded. The old files stay until the end. */
async function majorUpgrade(cfg) {
  const p = places(appDir, dataRoot), have = readFileSync(join(pgData, "PG_VERSION"), "utf8").trim();
  const ours = /\)\s+(\d+)/.exec(run(join(binDir, "postgres.exe"), ["--version"]))?.[1];
  if (have === ours) return;
  if (!readState(p) || !existsSync(p.dump)) throw new Error(`the data is from PostgreSQL ${have} and this version brings ${ours}, but no saved copy was made`);
  log(`database moves from PostgreSQL ${have} to ${ours}`);
  const l = logins(p);
  if (!existsSync(p.pgOld)) renameSync(pgData, p.pgOld); else rmSync(pgData, { recursive: true, force: true });
  pg.initCluster({ binDir, dataDir: pgData, port: cfg.dbPort, superPassword: l.superPassword, log });
  await pg.startUserProcess({ binDir, dataDir: pgData });
  try { pg.createAppDatabase({ binDir, ...l }); loadDump(p.dump, binDir, l, { replace: true }); }
  finally { pg.stopUserProcess({ binDir, dataDir: pgData }); }
  if (useServices) run("icacls", [pgData, "/grant", `${SID.networkService}:(OI)(CI)M`, "/T", "/Q"]);
}

/** Without services: start the application once, to see that it updates the database and answers. */
async function tryApplication(port) {
  const p = spawn(nodeExe, [join(appDir, "api", "dist", "main.js")], { stdio: "ignore", windowsHide: true, cwd: join(appDir, "api"),
    env: { ...process.env, TIMS_CONNECTION: connFile, TIMS_PORT: String(port), TIMS_WEB_DIR: join(appDir, "web"), TIMS_DATA_DIR: dataRoot, TIMS_PG_BIN: binDir } });
  let ended = false; p.on("exit", () => { ended = true; }); p.on("error", () => { ended = true; });
  try { return await waitForApi(port, () => ended); } finally { p.kill(); }
}

function lockDown() {
  // data folder: SYSTEM, Administrators and the service account only
  run("icacls", [dataRoot, "/inheritance:r", "/grant:r", `${SID.system}:(OI)(CI)F`, `${SID.admins}:(OI)(CI)F`, `${SID.networkService}:(OI)(CI)M`, "/T", "/Q"]);
  // app.json (port only, no secrets) is readable by every user so the window can find the service
  if (existsSync(appCfgFile)) run("icacls", [appCfgFile, "/grant", `${SID.users}:R`]);
  run("icacls", [configDir, "/grant", `${SID.users}:(RX)`]);
}

/** Both services run the same installed program files, each in its own process, so one can fail without the other. */
function writeServiceConfig(id, { name, description, script, env = {} }) {
  const svcDir = join(appDir, "services");
  mkdirSync(svcDir, { recursive: true });
  cpSync(join(appDir, "winsw", "WinSW-x64.exe"), join(svcDir, `${id}.exe`));
  const xml = `<service>
  <id>${id}</id>
  <name>${name}</name>
  <description>${description}</description>
  <executable>${nodeExe}</executable>
  <arguments>"${join(appDir, "api", "dist", script)}"</arguments>
  <workingdirectory>${join(appDir, "api")}</workingdirectory>
  <env name="TIMS_CONNECTION" value="${connFile}"/>
${Object.entries(env).map(([k, v]) => `  <env name="${k}" value="${v}"/>\n`).join("")}  <env name="TIMS_DATA_DIR" value="${dataRoot}"/>
  <env name="NODE_ENV" value="production"/>
  <startmode>Automatic</startmode>
  <depend>${DB_SERVICE}</depend>
  <serviceaccount><username>NT AUTHORITY\\NetworkService</username></serviceaccount>
  <onfailure action="restart" delay="5 sec"/>
  <onfailure action="restart" delay="15 sec"/>
  <onfailure action="restart" delay="60 sec"/>
  <resetfailure>1 hour</resetfailure>
  <stoptimeout>20 sec</stoptimeout>
  <logpath>${logDir}</logpath>
  <log mode="roll-by-size"><sizeThreshold>5120</sizeThreshold><keepFiles>5</keepFiles></log>
</service>
`;
  writeFileSync(join(svcDir, `${id}.xml`), xml);
  return join(svcDir, `${id}.exe`);
}

async function main() {
  log(`configure start: app=${appDir} data=${dataRoot} services=${useServices}`);
  let cfg = existsSync(appCfgFile) ? JSON.parse(readFileSync(appCfgFile, "utf8")) : null;

  if (!existsSync(join(pgData, "PG_VERSION"))) {
    const dbPort = await pg.findFreePort(Number(args["db-port"] ?? 55432), 55479);
    const apiPort = await pg.findFreePort(55480, 55499);
    const superPassword = pg.randomPassword(), appPassword = pg.randomPassword();
    log(`new installation: database port ${dbPort}, application port ${apiPort}`);
    pg.initCluster({ binDir, dataDir: pgData, port: dbPort, superPassword, log });
    if (useServices) {
      pg.registerService({ binDir, dataDir: pgData, serviceName: DB_SERVICE });
      await startService(DB_SERVICE);
    } else {
      await pg.startUserProcess({ binDir, dataDir: pgData });
    }
    await waitForPg(dbPort, superPassword);
    pg.createAppDatabase({ binDir, port: dbPort, superPassword, appPassword });
    pg.writeConnectionFile(connFile, { port: dbPort, appPassword, superPassword });
    cfg = { port: apiPort, dbPort, installedAt: new Date().toISOString() };
    writeFileSync(appCfgFile, JSON.stringify(cfg, null, 2));
    log("database created; logins stored with Windows data protection");
  } else {
    if (!cfg) throw new Error(`Existing database found in ${pgData} but ${appCfgFile} is missing. Repair needs support.`);
    log(`existing installation kept (database port ${cfg.dbPort}, application port ${cfg.port})`);
    await majorUpgrade(cfg);
    if (useServices && !serviceExists(DB_SERVICE)) pg.registerService({ binDir, dataDir: pgData, serviceName: DB_SERVICE });
    if (useServices) await startService(DB_SERVICE);
    else if (!pg.isRunning({ binDir, dataDir: pgData })) await pg.startUserProcess({ binDir, dataDir: pgData });
  }

  if (useServices) {
    const api = writeServiceConfig(API_SERVICE, { name: "TIMS application", script: "main.js",
      description: `TIMS: attendance and salary (local only, http://127.0.0.1:${cfg.port})`, env: { TIMS_PORT: cfg.port, TIMS_WEB_DIR: join(appDir, "web"), TIMS_PG_BIN: binDir } });
    // more file threads: a network folder that hangs must not hold up the other sources
    const reader = writeServiceConfig(READER_SERVICE, { name: "TIMS reader", script: "agent-main.js", description: "TIMS: reads attendance machines' data automatically", env: { UV_THREADPOOL_SIZE: 16, TIMS_PG_BIN: binDir } });
    // the reader stops first and starts last: the application updates the database before anything reads into it
    for (const [id, exe] of [[READER_SERVICE, reader], [API_SERVICE, api]]) {
      if (serviceExists(id)) { try { run(exe, ["stop"]); } catch {} try { run(exe, ["uninstall"]); } catch {} await sleep(1500); }
    }
    run(api, ["install"]);
    run(reader, ["install"]);
    lockDown();
    await startService(API_SERVICE);
    const h = await waitForApi(cfg.port);
    log(`application ready: version ${h.version}, database ${h.db}`);
    await startService(READER_SERVICE);
    log("reader ready");
  } else if (readState(places(appDir, dataRoot))) {
    const h = await tryApplication(cfg.port);
    log(`application answered: version ${h.version}, database ${h.db}`);
  } else {
    log("no-services mode: database running as a user process; start the API yourself to test");
  }
  finish({ appDir, dataRoot });
  log("configure finished");
}

// Exit codes for Setup: 0 done, 3 the update failed and the earlier version is running again, 1 failed.
main().catch(async (e) => {
  log(`configure FAILED: ${String(e.message).split(/\r?\n/)[0]}`);
  if (!readState(places(appDir, dataRoot))) process.exit(1);
  try { await rollBack({ appDir, dataRoot, useServices, log }); process.exit(3); }
  catch (e2) { log(`going back FAILED: ${String(e2.message).split(/\r?\n/)[0]}`); process.exit(1); }
});

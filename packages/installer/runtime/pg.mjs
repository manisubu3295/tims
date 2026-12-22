// Shared PostgreSQL runtime: used by the installer (as a service), by development (user process) and by tests.
// Plain JavaScript so it runs on the bundled Node with no build step.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, appendFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { protect } from "./secret.mjs";

export const SUPERUSER = "tims_owner"; // owns the cluster; used for install, migrations, backup
export const APP_USER = "tims_app";    // what the API connects as
export const DB_NAME = "tims";

/** First free TCP port on 127.0.0.1 from `start`, avoiding the PostgreSQL default 5432. */
export async function findFreePort(start = 55432, end = 55499) {
  for (let p = start; p <= end; p++) {
    const free = await new Promise((res) => {
      const s = createServer().once("error", () => res(false)).once("listening", () => s.close(() => res(true)));
      s.listen(p, "127.0.0.1");
    });
    if (free) return p;
  }
  throw new Error(`No free port between ${start} and ${end}`);
}

export const randomPassword = () => randomBytes(24).toString("base64url");

/**
 * Create a new cluster. Never touches an existing data folder.
 * Writes config: localhost only, private port, crash-safe settings, small memory use.
 */
export function initCluster({ binDir, dataDir, port, superPassword, log = console.log }) {
  if (existsSync(join(dataDir, "PG_VERSION"))) throw new Error(`Data folder already holds a database: ${dataDir}`);
  mkdirSync(dataDir, { recursive: true });
  const pwFile = join(dataDir, "..", `.initpw-${process.pid}`);
  writeFileSync(pwFile, superPassword, { mode: 0o600 });
  try {
    execFileSync(join(binDir, "initdb.exe"), ["-D", dataDir, "-U", SUPERUSER, `--pwfile=${pwFile}`,
      "--auth=scram-sha-256", "--encoding=UTF8", "--locale=C", "--data-checksums"], { stdio: "pipe" });
  } finally { rmSync(pwFile, { force: true }); }
  appendFileSync(join(dataDir, "postgresql.conf"), `
# ---- TIMS settings (installer-managed) ----
listen_addresses = 'localhost'
port = ${port}
max_connections = 40
shared_buffers = 128MB
work_mem = 8MB
maintenance_work_mem = 64MB
effective_cache_size = 1GB
fsync = on
synchronous_commit = on
full_page_writes = on
timezone = 'UTC'
log_timezone = 'UTC'
logging_collector = on
log_directory = 'log'
log_filename = 'postgresql-%a.log'
log_truncate_on_rotation = on
log_rotation_age = 1d
log_rotation_size = 0
log_min_messages = warning
log_connections = off
`);
  writeFileSync(join(dataDir, "pg_hba.conf"),
    "# TIMS: loopback only, password (scram) required\n" +
    "host all all 127.0.0.1/32 scram-sha-256\n" +
    "host all all ::1/128      scram-sha-256\n");
  log(`initialised ${dataDir} on port ${port}`);
}

export function pgCtl(binDir, args) {
  return execFileSync(join(binDir, "pg_ctl.exe"), args, { stdio: "pipe", encoding: "utf8" });
}

/** Start as a user process, fully detached so the caller never hangs on inherited handles. */
export function startUserProcess({ binDir, dataDir }) {
  return new Promise((res, rej) => {
    const p = spawn(join(binDir, "pg_ctl.exe"), ["-D", dataDir, "-l", join(dataDir, "..", "pg-start.log"), "-w", "-t", "60", "start"],
      { stdio: "ignore", detached: true, windowsHide: true });
    p.on("exit", (c) => (c === 0 ? res() : rej(new Error(`pg_ctl start exited ${c}; see pg-start.log`))));
  });
}
export function isRunning({ binDir, dataDir }) {
  try { pgCtl(binDir, ["-D", dataDir, "status"]); return true; } catch { return false; }
}
export function stopUserProcess({ binDir, dataDir }) {
  if (isRunning({ binDir, dataDir })) pgCtl(binDir, ["-D", dataDir, "-m", "fast", "-w", "stop"]);
}

/** Register as an auto-start Windows service under NetworkService with restart on failure (admin). */
export function registerService({ binDir, dataDir, serviceName }) {
  execFileSync("icacls", [dataDir, "/grant", "*S-1-5-20:(OI)(CI)M", "/T", "/Q"], { stdio: "pipe" }); // NetworkService
  pgCtl(binDir, ["register", "-N", serviceName, "-D", dataDir, "-S", "auto", "-U", "NT AUTHORITY\\NetworkService", "-w"]);
  execFileSync("sc.exe", ["failure", serviceName, "reset=", "86400", "actions=", "restart/5000/restart/10000/restart/30000"], { stdio: "pipe" });
  execFileSync("sc.exe", ["description", serviceName, "TIMS database (local only)"], { stdio: "pipe" });
}
export function unregisterService({ binDir, serviceName }) {
  try { execFileSync("sc.exe", ["stop", serviceName], { stdio: "pipe" }); } catch {}
  try { pgCtl(binDir, ["unregister", "-N", serviceName]); } catch {}
}

/** Run SQL as the superuser through psql (install-time only; the app uses node-postgres). */
export function psql({ binDir, port, superPassword, db = "postgres", sql }) {
  return execFileSync(join(binDir, "psql.exe"), ["-h", "127.0.0.1", "-p", String(port), "-U", SUPERUSER, "-d", db,
    "-v", "ON_ERROR_STOP=1", "-X", "-q", "-t", "-A", "-c", sql],
    { stdio: "pipe", encoding: "utf8", env: { ...process.env, PGPASSWORD: superPassword } });
}

/** Create the application database and a login that owns only it. */
export function createAppDatabase({ binDir, port, superPassword, appPassword }) {
  // passwords are base64url (no quotes), safe to inline
  if (!/^[A-Za-z0-9_-]+$/.test(appPassword)) throw new Error("unexpected password characters");
  psql({ binDir, port, superPassword, sql: `CREATE ROLE ${APP_USER} LOGIN PASSWORD '${appPassword}'` });
  psql({ binDir, port, superPassword, sql: `CREATE DATABASE ${DB_NAME} OWNER ${APP_USER} ENCODING 'UTF8' TEMPLATE template0` });
  psql({ binDir, port, superPassword, db: DB_NAME, sql: `REVOKE ALL ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO ${APP_USER}` });
}

/**
 * Connection file read by the API and agent. Passwords are encrypted with Windows data protection
 * (machine scope), so the file is useless if copied to another PC.
 */
export function writeConnectionFile(file, { port, appPassword, superPassword }) {
  writeFileSync(file, JSON.stringify({
    host: "127.0.0.1", port, database: DB_NAME, user: APP_USER,
    password: { dpapi: protect(appPassword) },
    owner: { user: SUPERUSER, password: { dpapi: protect(superPassword) } },
  }, null, 2));
}

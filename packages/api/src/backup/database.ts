import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { Client } from "pg";
import { MIGRATIONS_DIR, createPool, migrate, type DbConfig } from "@tims/db";
import { AppError } from "../errors";

/** Everything here works on whole databases: dump, load beside the live one, and swap the two. */
export interface DbTools { bin: string; app: DbConfig; owner: () => DbConfig }

const env = (c: DbConfig) => ({ SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, PGPASSWORD: c.password, PGCONNECT_TIMEOUT: "15", PGCLIENTENCODING: "UTF8" });
const where = (c: DbConfig) => ["-h", c.host, "-p", String(c.port), "-U", c.user];
export const defaultPgBin = () => [join(__dirname, "..", "..", "..", "pgsql", "bin"), join(__dirname, "..", "..", "..", "installer", "vendor", "pgsql", "bin")]
  .find((d) => existsSync(join(d, "pg_dump.exe"))) ?? "";

function tool(t: DbTools, exe: string, args: string[], c?: DbConfig) {
  const p = spawn(join(t.bin, exe), args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: c ? env(c) : { SystemRoot: process.env.SystemRoot } });
  let err = "";
  p.stderr.on("data", (d) => { if (err.length < 4000) err += d; });
  const done = new Promise<void>((ok, no) => {
    p.on("error", no);
    // the message can quote rows, so only its first line's kind is kept for the log
    p.on("close", (code) => (code === 0 ? ok() : no(new Error(`${exe} ended with ${code}: ${err.split(/\r?\n/)[0]?.slice(0, 160)}`))));
  });
  done.catch(() => { /* awaited by the caller */ });
  return { p, done };
}

/** A consistent copy of the whole database while people keep working. Signed-in sessions are left out. */
export function dump(t: DbTools): { out: Readable; done: Promise<void> } {
  const { p, done } = tool(t, "pg_dump.exe", [...where(t.app), "-d", t.app.database, "-Fc", "-Z", "zstd:3", "--no-owner", "--no-acl", "--exclude-table-data=user_session"], t.app);
  p.stdin.end();
  return { out: p.stdout, done };
}

/** Reads every row of a dump without storing it: proves that the backup opens. */
export async function readThrough(t: DbTools, feed: (to: Writable) => Promise<void>) {
  const { p, done } = tool(t, "pg_restore.exe", ["-f", "NUL"]);
  p.stdout.resume();
  await run(feed(p.stdin), done);
}

/** The feed's own error (damaged, wrong password) says more than the tool's "input ended early". */
async function run(feeding: Promise<void>, done: Promise<void>) {
  const [a, b] = await Promise.allSettled([feeding, done]);
  if (a.status === "rejected" && a.reason instanceof AppError) throw a.reason;
  if (b.status === "rejected") throw b.reason;
  if (a.status === "rejected") throw a.reason;
}

const q = (n: string) => { if (!/^[a-z0-9_]{1,63}$/.test(n)) throw new Error("unexpected database name"); return `"${n}"`; };
export const names = (db: string) => ({ live: db, fresh: `${db}_restoring`, previous: `${db}_previous` });

export async function asOwner<T>(t: DbTools, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ ...t.owner(), database: "postgres", connectionTimeoutMillis: 15_000 });
  c.on("error", () => { /* the query in hand reports it */ });
  await c.connect();
  try { return await fn(c); } finally { await c.end().catch(() => {}); }
}

/** Loads a dump into a new database beside the live one and updates it to this version. The live one is not touched. */
export async function loadBeside(t: DbTools, feed: (to: Writable) => Promise<void>): Promise<DbConfig> {
  const n = names(t.app.database), fresh = { ...t.app, database: n.fresh };
  await asOwner(t, async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${q(n.fresh)} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${q(n.fresh)} OWNER ${q(t.app.user)} ENCODING 'UTF8' TEMPLATE template0`);
  });
  const { p, done } = tool(t, "pg_restore.exe", [...where(t.app), "-d", n.fresh, "--no-owner", "--no-acl", "--exit-on-error"], t.app);
  await run(feed(p.stdin), done);
  const pool = createPool(fresh, 1);
  try {
    const known = new Set(readdirSync(MIGRATIONS_DIR));
    const theirs = (await pool.query<{ version: string }>("SELECT version FROM schema_migration")).rows;
    if (theirs.some((m) => !known.has(m.version))) throw new AppError("backup_newer", 400);
    await migrate(pool);
    if (!(await pool.query("SELECT 1 FROM app_user WHERE role = 'admin' LIMIT 1")).rowCount) throw new AppError("backup_damaged", 400);
  } finally { await pool.end(); }
  return fresh;
}
export const dropFresh = (t: DbTools) => asOwner(t, (c) => c.query(`DROP DATABASE IF EXISTS ${q(names(t.app.database).fresh)} WITH (FORCE)`)).then(() => {});

/** Puts the new database in place of the live one. The old one stays as "_previous"; any failure puts it back. */
export async function swap(t: DbTools): Promise<void> {
  const n = names(t.app.database);
  await asOwner(t, async (c) => {
    const rename = async (from: string, to: string) => {
      for (let i = 0; ; i++) {
        await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [from]);
        try { await c.query(`ALTER DATABASE ${q(from)} RENAME TO ${q(to)}`); return; }
        catch (e) { if (i >= 40 || (e as { code?: string }).code !== "55006") throw e; await new Promise((r) => setTimeout(r, 250)); }
      }
    };
    await c.query(`DROP DATABASE IF EXISTS ${q(n.previous)} WITH (FORCE)`);
    await c.query(`ALTER DATABASE ${q(n.live)} WITH ALLOW_CONNECTIONS false`);
    try {
      await rename(n.live, n.previous);
      await rename(n.fresh, n.live);
    } catch (e) { await putBack(c, n); throw e; }
  });
}

async function putBack(c: Client, n: ReturnType<typeof names>) {
  const have = new Map((await c.query<{ datname: string; datallowconn: boolean }>("SELECT datname, datallowconn FROM pg_database WHERE datname = ANY($1)", [[n.live, n.previous]])).rows.map((r) => [r.datname, r.datallowconn]));
  if (!have.has(n.live) && have.has(n.previous)) await c.query(`ALTER DATABASE ${q(n.previous)} RENAME TO ${q(n.live)}`);
  else if (have.get(n.live) !== false) return false;
  await c.query(`ALTER DATABASE ${q(n.live)} WITH ALLOW_CONNECTIONS true`);
  return true;
}
/** Used at start-up: a power cut in the middle of a swap must not leave TIMS without its database. */
export const finishSwap = (t: DbTools): Promise<boolean> => asOwner(t, (c) => putBack(c, names(t.app.database)));
export const dropPrevious = (t: DbTools) => asOwner(t, (c) => c.query(`DROP DATABASE IF EXISTS ${q(names(t.app.database).previous)} WITH (FORCE)`)).then(() => {});

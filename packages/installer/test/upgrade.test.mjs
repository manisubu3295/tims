// Upgrade and way-back tests without admin rights (no Windows services): node packages/installer/test/upgrade.test.mjs
// Old version: a worktree of an earlier commit, built, in .dev/old-src (see docs/PHASE7.md). New version: this repository's build.
// PostgreSQL 18, used only as "the older database", is copied from an existing installation if there is one; that installation is not changed.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as pg from "../runtime/pg.mjs";
import { logins, places } from "../runtime/upgrade.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."), root = join(repo, ".dev", `upgrade-test-${process.pid}`);
const vendor = join(repo, "packages", "installer", "vendor"), oldApi = join(repo, ".dev", "old-src", "packages", "api"), newApi = join(repo, "packages", "api"), pg18 = "C:\\Program Files\\PostgreSQL\\18";
if (!existsSync(join(oldApi, "dist", "main.js"))) { console.error("build an earlier commit in .dev/old-src first (docs/PHASE7.md)"); process.exit(2); }
const latest = readdirSync(join(repo, "packages", "db", "migrations")).filter((f) => f.endsWith(".sql")).length;
const shim = (dir, code) => { mkdirSync(join(dir, "dist"), { recursive: true }); writeFileSync(join(dir, "dist", "main.js"), code); writeFileSync(join(dir, "package.json"), "{}"); };
const load = (api) => `require(${JSON.stringify(join(api, "dist", "main.js"))});`;
// a new version that changes the database and then cannot start
const BROKEN = `const {createRequire}=require("node:module");const r=createRequire(${JSON.stringify(join(newApi, "package.json"))});const d=r("@tims/db");
(async()=>{const p=d.createPool(d.loadConnection(process.env.TIMS_CONNECTION),2);await d.migrate(p);await p.query("UPDATE employee SET name='spoiled by the update'");await p.end();process.exit(1)})().catch(()=>process.exit(1));`;
const run = (script, args) => new Promise((ok) => { let out = ""; const p = spawn(process.execPath, [script, ...args], { windowsHide: true }); p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.on("exit", (code) => ok({ code, out })); });

let failed = 0; const started = [];
const check = (name, what, good, extra = "") => { if (!good) failed++; console.log(`${good ? "ok  " : "FAIL"} ${name}: ${what}${good ? "" : ` ${extra}`}`); };

/** pgsql folders: only what is needed, so copies are quick */
const pgCopy = (from, to) => { for (const d of ["bin", "lib", "share"]) cpSync(join(from, d), join(to, d), { recursive: true, filter: (s) => !/\\(pgAdmin|StackBuilder|locale|man|doc|symbols|bitcode)(\\|$)/i.test(s) && !/wx.*\.dll$/i.test(s) }); };

async function pc(name, port, oldPg = vendor + "\\pgsql") {
  const app = join(root, name, "app"), data = join(root, name, "data");
  cpSync(join(vendor, "node"), join(app, "node"), { recursive: true });
  pgCopy(oldPg, join(app, "pgsql"));
  cpSync(join(repo, "packages", "installer", "runtime"), join(app, "runtime"), { recursive: true });
  mkdirSync(join(app, "web")); writeFileSync(join(app, "web", "version.txt"), "old");
  shim(join(app, "api"), load(oldApi));
  const args = ["--app", app, "--data", data, "--no-services", "--db-port", String(55440 + (port - 55600) * 5)];
  started.push(() => { try { pg.stopUserProcess({ binDir: join(app, "pgsql", "bin"), dataDir: join(data, "pgdata") }); } catch (e) { console.error(`${name}: ${e.message}`); } });
  const r = await run(join(app, "runtime", "configure.mjs"), args);
  if (r.code) throw new Error(`${name}: first install failed\n${r.out}`);
  const cfg = JSON.parse(readFileSync(join(data, "config", "app.json"), "utf8")); cfg.port = port;    // so PCs do not get in each other's way
  writeFileSync(join(data, "config", "app.json"), JSON.stringify(cfg));
  const p = places(app, data), bin = join(app, "pgsql", "bin");
  const sql = (s) => pg.psql({ binDir: bin, ...logins(p), db: "tims", sql: s }).trim();
  // the old version starts once and builds its own database
  const old = spawn(process.execPath, [join(app, "api", "dist", "main.js")], { stdio: "ignore", env: { ...process.env, TIMS_CONNECTION: p.conn, TIMS_PORT: String(port), TIMS_DATA_DIR: data } });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/api/v1/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 500)); }
  old.kill();
  sql("INSERT INTO employee (tenant_id, code, name) SELECT '00000000-0000-0000-0000-000000000001', 'T' || g, 'Test Person ' || g FROM generate_series(1, 500) g");
  const seen = () => sql("SELECT count(*) || ':' || md5(string_agg(code || name, ',' ORDER BY code)) FROM employee");
  return {
    name, app, data, p, sql, seen, before: { data: seen(), migrations: sql("SELECT count(*) FROM schema_migration") },
    prepare: () => run(join(app, "runtime", "upgrade.mjs"), ["prepare", ...args]),
    newFiles(api, newPg) {
      cpSync(join(repo, "packages", "installer", "runtime"), join(app, "runtime"), { recursive: true });
      if (newPg !== null) pgCopy(newPg ?? vendor + "\\pgsql", join(app, "pgsql"));
      mkdirSync(join(app, "web"), { recursive: true }); writeFileSync(join(app, "web", "version.txt"), "new");
      shim(join(app, "api"), api);
    },
    configure: () => run(join(app, "runtime", "configure.mjs"), args),
    web: () => readFileSync(join(app, "web", "version.txt"), "utf8"),
  };
}
const same = (c) => check(c.name, "all 500 people are there, unchanged", c.seen() === c.before.data, c.seen());
const tidy = (c) => check(c.name, "nothing is left behind", !existsSync(c.p.previous) && !existsSync(c.p.dir) && !existsSync(c.p.pgOld));
function updated(c, r) {
  check(c.name, "the update finished", r.code === 0, r.out.slice(-1500));
  check(c.name, "the database is updated", c.sql("SELECT count(*) FROM schema_migration") === String(latest) && c.before.migrations === "2");
  check(c.name, "the new program is in place", c.web() === "new"); same(c); tidy(c);
}
function back(c, r) {
  check(c.name, "it says that it went back", r.code === 3, `${r.code} ${r.out.slice(-1500)}`);
  check(c.name, "the old program is in place", c.web() === "old" && readFileSync(join(c.app, "api", "dist", "main.js"), "utf8") === load(oldApi));
  check(c.name, "the old database is in place", c.sql("SELECT count(*) FROM schema_migration") === c.before.migrations); same(c); tidy(c);
}

const t0 = Date.now();
try {
  const has18 = existsSync(join(pg18, "bin", "initdb.exe"));
  if (!has18) console.log("skip PostgreSQL 18 to 19: no older PostgreSQL on this PC");
  const jobs = [
    async () => { const good = await pc("normal update", 55601), r = await good.prepare(); check(good.name, "data saved first", r.code === 0, r.out); good.newFiles(load(newApi)); updated(good, await good.configure()); },
    async () => { const bad = await pc("broken update", 55602); await bad.prepare(); bad.newFiles(BROKEN); back(bad, await bad.configure()); },
    async () => {
      const cut = await pc("cut-off update", 55603);
      await cut.prepare();                                      // power cut while Setup was copying files, then Setup runs again
      cut.newFiles("half a file(", null);
      const r = await cut.prepare(); check(cut.name, "a second try is possible", r.code === 0, r.out);
      cut.newFiles(load(newApi)); updated(cut, await cut.configure());
    },
    async () => {
      const nosave = await pc("saving fails", 55604);
      rmSync(join(nosave.app, "pgsql", "bin", "pg_dump.exe"));
      const r = await nosave.prepare(); check(nosave.name, "Setup is told to stop", r.code === 1, r.out);
      check(nosave.name, "the installed version is untouched", nosave.web() === "old" && !existsSync(nosave.p.previous)); same(nosave);
    },
    ...(has18 ? [async () => { const major = await pc("PostgreSQL 18 to 19", 55605, pg18); await major.prepare(); major.newFiles(load(newApi)); updated(major, await major.configure()); check(major.name, "the data files are version 19", readFileSync(join(major.p.pgData, "PG_VERSION"), "utf8").trim() === "19"); },
      async () => { const majorBad = await pc("18 to 19, broken update", 55606, pg18); await majorBad.prepare(); majorBad.newFiles(BROKEN); back(majorBad, await majorBad.configure()); check(majorBad.name, "the data files are version 18 again", readFileSync(join(majorBad.p.pgData, "PG_VERSION"), "utf8").trim() === "18"); }] : []),
  ];
  const lane = async () => { for (let j; (j = jobs.shift()); ) await j(); };
  await Promise.all([lane(), lane(), lane()]);
} catch (e) { failed++; console.error(e); }
finally { for (const stop of started) stop(); await new Promise((r) => setTimeout(r, 1000)); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); }
console.log(`${failed ? `${failed} FAILED` : "all passed"} in ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(failed ? 1 : 0);

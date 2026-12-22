// Phase 0, test 6: read an Access file from another PC's shared folder *from inside a service*.
// Services cannot see a user's mapped drives, so we connect to the full UNC path with a stored login.
// Usage (run by share-test.ps1 as a service): node read-share.mjs <\\PC\share> <file-pattern-regex> <credFile>
// credFile: two lines, "user" (e.g. OFFICEPC\hr) and "password". Spike only: product stores it with DPAPI.
import { readFileSync, readdirSync, statSync, copyFileSync, rmSync, mkdtempSync, appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import MDBReader from "mdb-reader";
const [unc, pattern, credFile] = process.argv.slice(2);
const out = "C:/ProgramData/TIMS-Spike/share-test.jsonl";
const log = (o) => appendFileSync(out, JSON.stringify({ t: new Date().toISOString(), user: process.env.USERNAME, ...o }) + "\n");
try {
  const [user, pass] = readFileSync(credFile, "utf8").split(/\r?\n/);
  try { execFileSync("net", ["use", unc, pass, `/user:${user}`, "/persistent:no"], { stdio: "pipe" }); }
  catch (e) { const msg = String(e.stderr || e.message); if (!/1219|already/i.test(msg)) throw new Error("net use failed: " + msg.trim()); }
  // newest file matching the pattern (names change daily, e.g. eTimeTrackLite_2026_12_04_1.mdb)
  const re = new RegExp(pattern, "i");
  const files = readdirSync(unc).filter((f) => re.test(f)).map((f) => ({ f, m: statSync(join(unc, f)).mtimeMs })).sort((a, b) => b.m - a.m);
  if (!files.length) throw new Error("no file matches " + pattern);
  const tmp = mkdtempSync(join(tmpdir(), "tims-share-"));
  const copy = join(tmp, "copy.mdb");
  copyFileSync(join(unc, files[0].f), copy);
  let punches = 0;
  try {
    const r = new MDBReader(readFileSync(copy));
    for (const t of r.getTableNames().filter((n) => /^DeviceLogs_\d{1,2}_\d{4}$/.test(n))) punches += r.getTable(t).rowCount;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  log({ result: "PASS", file: files[0].f, candidates: files.length, punches });
} catch (e) { log({ result: "FAIL", error: e.message }); process.exitCode = 1; }
finally { try { execFileSync("net", ["use", unc, "/delete", "/y"], { stdio: "ignore" }); } catch {} }

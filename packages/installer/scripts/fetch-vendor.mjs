// Downloads bundled third-party binaries into vendor/, verifies hashes, and trims PostgreSQL to what we run.
// Re-running is cheap: files already present and verified are kept.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync, cpSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const vendor = join(root, "vendor");
const dl = join(vendor, "downloads");
const lock = JSON.parse(readFileSync(join(root, "vendor.lock.json"), "utf8"));
mkdirSync(dl, { recursive: true });

const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
async function fetchTo(url, file) {
  if (existsSync(file)) return;
  console.log("downloading", url);
  const r = await fetch(url, { redirect: "follow" });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  writeFileSync(file + ".part", Buffer.from(await r.arrayBuffer()));
  renameSync(file + ".part", file);
}
function verify(file, expected) {
  const got = sha(file);
  if (got !== expected) { rmSync(file); throw new Error(`hash mismatch for ${file}: ${got} != ${expected}`); }
}
function unzip(zip, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", zip, "-C", dest], { stdio: "inherit" }); // Windows 10+ ships bsdtar
}

// PostgreSQL
{
  const zip = join(dl, `postgresql-${lock.postgresql.version}.zip`);
  await fetchTo(lock.postgresql.url, zip);
  verify(zip, lock.postgresql.sha256);
  const out = join(vendor, "pgsql");
  if (!existsSync(join(out, "bin", "postgres.exe"))) {
    const tmp = join(vendor, "pg-extract");
    unzip(zip, tmp);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const src = join(tmp, "pgsql");
    // keep only the server and command-line tools; no pgAdmin, StackBuilder, docs, headers or debug symbols
    for (const d of ["bin", "lib", "share"]) cpSync(join(src, d), join(out, d), { recursive: true,
      filter: (p) => !/\\(pgAdmin 4|StackBuilder)(\\|$)/i.test(p) && !p.endsWith(".pdb") && !/\\(include|doc)(\\|$)/i.test(p) });
    for (const f of readdirSync(src).filter((f) => f.endsWith(".txt"))) cpSync(join(src, f), join(out, f));
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log("postgresql ok", lock.postgresql.version);
}

// WinSW
{
  const exe = join(dl, `WinSW-x64-${lock.winsw.version}.exe`);
  await fetchTo(lock.winsw.url, exe);
  verify(exe, lock.winsw.sha256);
  mkdirSync(join(vendor, "winsw"), { recursive: true });
  cpSync(exe, join(vendor, "winsw", "WinSW-x64.exe"));
  console.log("winsw ok", lock.winsw.version);
}

// Node runtime (verified against the official SHASUMS256.txt)
{
  const zip = join(dl, `node-v${lock.node.version}-win-x64.zip`);
  await fetchTo(lock.node.url, zip);
  const sums = await (await fetch(lock.node.shasums)).text();
  const line = sums.split("\n").find((l) => l.endsWith(`node-v${lock.node.version}-win-x64.zip`));
  if (!line) throw new Error("node zip not in SHASUMS256.txt");
  verify(zip, line.split(/\s+/)[0]);
  const out = join(vendor, "node");
  if (!existsSync(join(out, "node.exe"))) {
    const tmp = join(vendor, "node-extract");
    unzip(zip, tmp);
    mkdirSync(out, { recursive: true });
    const inner = join(tmp, `node-v${lock.node.version}-win-x64`);
    cpSync(join(inner, "node.exe"), join(out, "node.exe"));
    cpSync(join(inner, "LICENSE"), join(out, "LICENSE"));
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log("node ok", lock.node.version);
}

// Builds Setup.exe: node packages/installer/scripts/build.mjs
// 1. fetch + verify bundled binaries   2. build all packages   3. stage   4. compile with Inno Setup
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

const here = dirname(fileURLToPath(import.meta.url));
const inst = resolve(here, "..");
const repo = resolve(inst, "..", "..");
const vendor = join(inst, "vendor");
const out = join(inst, "output");
const stage = join(out, "stage");
const brand = JSON.parse(readFileSync(join(repo, "config", "brand.json"), "utf8"));
const version = JSON.parse(readFileSync(join(repo, "packages", "api", "package.json"), "utf8")).version;
const ISCC = process.env.ISCC ?? "C:\\Program Files\\Inno Setup 7\\ISCC.exe";
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", cwd: repo, shell: process.platform === "win32" && cmd === "pnpm", ...opts });
const step = (m) => console.log(`\n=== ${m}`);
const t0 = Date.now();

step("bundled binaries");
sh(process.execPath, [join(here, "fetch-vendor.mjs")]);

step("build packages");
sh("pnpm", ["-r", "--filter=!@tims/installer", "--filter=!tims", "run", "build"]);

step("stage");
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(vendor, "node"), join(stage, "node"), { recursive: true });
cpSync(join(vendor, "pgsql"), join(stage, "pgsql"), { recursive: true });
cpSync(join(vendor, "winsw"), join(stage, "winsw"), { recursive: true });
cpSync(join(inst, "runtime"), join(stage, "runtime"), { recursive: true });
cpSync(join(repo, "packages", "web", "dist"), join(stage, "web"), { recursive: true });
cpSync(join(repo, "config", "brand.json"), join(stage, "brand.json"));

// API with production dependencies only (workspace packages copied in, not linked)
// hoisted = real folders, no junctions (junctions would point at this build machine)
sh("pnpm", ["--filter", "@tims/api", "--config.node-linker=hoisted", "deploy", "--prod", "--legacy", join(stage, "api")]);
for (const junk of ["src", "test", "tsconfig.json", "vitest.config.mts", "tsconfig.tsbuildinfo"]) rmSync(join(stage, "api", junk), { recursive: true, force: true });

// Desktop window
const [appPath] = await packager({
  dir: join(repo, "packages", "desktop"), out: join(out, "electron"), overwrite: true,
  name: brand.productName, executableName: brand.productName, platform: "win32", arch: "x64",
  asar: true, prune: false, extraResource: [join(repo, "config", "brand.json")],
  // the shell has no runtime dependencies: node_modules (dev only) is left out entirely
  ignore: [/^\/node_modules/, /^\/src/, /^\/scripts/, /tsconfig/, /\.map$/],
  win32metadata: { CompanyName: brand.publisherName || brand.productName, ProductName: brand.productName, FileDescription: brand.productName },
});
cpSync(appPath, join(stage, "desktop"), { recursive: true });

// third-party licence texts shipped with the product
mkdirSync(join(stage, "licenses"), { recursive: true });
cpSync(join(vendor, "node", "LICENSE"), join(stage, "licenses", "node.txt"));
for (const f of readdirSync(join(vendor, "pgsql")).filter((f) => f.endsWith(".txt"))) cpSync(join(vendor, "pgsql", f), join(stage, "licenses", `postgresql-${f}`));
writeFileSync(join(stage, "licenses", "README.txt"),
  "Third-party components bundled with this product and their licences.\nWinSW: MIT. Electron: MIT. Node.js: MIT. PostgreSQL: PostgreSQL Licence.\nnpm packages: see licenses in api/node_modules/*/LICENSE.\n");

const size = (d) => readdirSync(d).reduce((s, f) => { const p = join(d, f); const st = statSync(p); return s + (st.isDirectory() ? size(p) : st.size); }, 0);
console.log(`staged ${(size(stage) / 1048576).toFixed(0)} MB`);

step("compile installer");
if (!existsSync(ISCC)) throw new Error(`Inno Setup compiler not found at ${ISCC}`);
const dist = join(out, "dist");
mkdirSync(dist, { recursive: true });
sh(ISCC, [
  `/DAppName=${brand.productName}`, `/DAppVersion=${version}`, `/DPublisher=${brand.publisherName ?? ""}`,
  `/DStageDir=${stage}`, `/DOutputDir=${dist}`, "/Q", join(inst, "inno", "TIMS.iss"),
]);
const setup = join(dist, "Setup.exe");
console.log(`\nSetup.exe: ${(statSync(setup).size / 1048576).toFixed(0)} MB, built in ${((Date.now() - t0) / 1000).toFixed(0)} s\n${setup}`);

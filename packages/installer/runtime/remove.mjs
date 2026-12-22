// Run by the uninstaller (as Administrator): stops and removes the TIMS services.
// It never deletes data. The uninstaller asks the user separately before deleting C:\ProgramData\TIMS.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const appDir = process.argv[process.argv.indexOf("--app") + 1];
const run = (exe, a) => { try { return execFileSync(exe, a, { stdio: "pipe", encoding: "utf8", windowsHide: true }); } catch (e) { return String(e.stdout ?? ""); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const id of ["TIMS-Reader", "TIMS-API"]) {
  const winsw = join(appDir, "services", `${id}.exe`);
  if (existsSync(winsw)) { run(winsw, ["stop"]); run(winsw, ["uninstall"]); }
  else { run("sc.exe", ["stop", id]); run("sc.exe", ["delete", id]); }
}

run("sc.exe", ["stop", "TIMS-Database"]);
for (let i = 0; i < 30 && /RUNNING|STOP_PENDING/.test(run("sc.exe", ["query", "TIMS-Database"])); i++) await sleep(1000);
const pgCtl = join(appDir, "pgsql", "bin", "pg_ctl.exe");
if (existsSync(pgCtl)) run(pgCtl, ["unregister", "-N", "TIMS-Database"]);
else run("sc.exe", ["delete", "TIMS-Database"]);
console.log("TIMS services removed");

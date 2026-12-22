import { spawn } from "node:child_process";
import { join } from "node:path";

const PS = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const SCRIPT = `$ErrorActionPreference='SilentlyContinue'; $exe=[Console]::In.ReadToEnd().Trim().Replace('/','\\');
$all=@(Get-CimInstance Win32_Process -Filter "Name='postgres.exe'"); $live=@{}; $all | ForEach-Object { $live[[int]$_.ProcessId]=$true };
$n=0; $all | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/','\\').StartsWith('"'+$exe+'" --forkchild',[StringComparison]::OrdinalIgnoreCase) -and -not $live.ContainsKey([int]$_.ParentProcessId) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $n++ }; $n`;

/**
 * If the database is killed at the wrong moment, a helper process can outlive it and hold its memory; PostgreSQL then refuses to
 * start ("pre-existing shared memory block is still in use") until the PC restarts. This ends such helpers, and only those:
 * a helper of our own postgres.exe by its command line (Windows may not know the program path of one that was still being born), and its database process no longer exists. Returns how many.
 */
export function clearLeftovers(pgBin: string): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(PS, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SCRIPT], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.on("error", () => resolve(0));
    p.on("close", () => resolve(Number(out.trim()) || 0));
    p.stdin.on("error", () => { /* reported by close */ });
    p.stdin.end(join(pgBin, "postgres.exe"));
  });
}

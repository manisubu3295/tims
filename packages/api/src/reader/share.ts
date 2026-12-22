import { spawn } from "node:child_process";
import { join } from "node:path";
import { ConnectorError } from "@tims/connectors";

const PS = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const SCRIPT = `$ErrorActionPreference='Stop'; [Console]::InputEncoding=[Text.Encoding]::UTF8;
$x=[Console]::In.ReadToEnd() | ConvertFrom-Json;
$m=Get-SmbMapping -RemotePath $x.share -ErrorAction SilentlyContinue;
if ($m -and $m.Status -eq 'OK') { exit 0 }
if ($m) { $m | Remove-SmbMapping -Force -UpdateProfile:$false }
New-SmbMapping -RemotePath $x.share -UserName $x.user -Password $x.password -Persistent $false | Out-Null`;

/** "\\\\PC\\share" of a network path, or null for a folder on this PC. */
export const shareOf = (path: string): string | null => /^\\\\[^\\]+\\[^\\]+/.exec(path)?.[0] ?? null;

/** Signs the service in to a shared folder. The password travels on stdin, never on a command line. */
export function connectShare(share: string, user: string, password: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(PS, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SCRIPT], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    let err = "";
    const timer = setTimeout(() => p.kill(), 40_000);
    p.stderr.on("data", (d) => { if (err.length < 2000) err += d; });
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new ConnectorError("share_login_failed", { share, reason: err.split(/\r?\n/)[0]?.replaceAll(password, "***").slice(0, 200) }));
    });
    p.stdin.on("error", () => { /* reported by close */ });
    p.stdin.end(JSON.stringify({ share, user, password }));
  });
}

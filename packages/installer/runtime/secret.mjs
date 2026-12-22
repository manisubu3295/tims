// Windows data protection (DPAPI), machine scope, through the built-in PowerShell.
// Secrets travel on stdin, never on the command line. No native module needed.
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const ENTROPY = "TIMS-dpapi-v1";
const PS = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function run(script, input) {
  return execFileSync(PS, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], windowsHide: true }).trim();
}
const prelude = `Add-Type -AssemblyName System.Security; $e=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}'); $in=[Console]::In.ReadToEnd();`;

/** Encrypt text; returns base64. Only this PC can decrypt it. */
export function protect(plain) {
  return run(`${prelude} $b=[Text.Encoding]::UTF8.GetBytes($in);` +
    `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$e,'LocalMachine'))`, plain);
}
/** Decrypt base64 produced by protect() on this PC. Throws on another PC. */
export function unprotect(b64) {
  return run(`${prelude} $b=[Convert]::FromBase64String($in.Trim());` +
    `[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$e,'LocalMachine'))`, b64);
}

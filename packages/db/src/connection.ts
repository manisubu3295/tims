import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DbConfig } from "./index";

// Same scheme as packages/installer/runtime/secret.mjs (installer side). Keep the two in step.
const ENTROPY = "TIMS-dpapi-v1";
const PS = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

export function dpapiUnprotect(b64: string): string {
  const script = `Add-Type -AssemblyName System.Security; $e=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}');` +
    `$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());` +
    `[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$e,'LocalMachine'))`;
  try {
    return execFileSync(PS, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { input: b64, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], windowsHide: true }).trim();
  } catch {
    throw new Error("Could not unlock the stored database password. If this data was restored from another PC, run repair from the installer.");
  }
}

/** The same protection without blocking the caller. Text travels on stdin and stdout only. Rejects on another PC. */
export function dpapi(op: "protect" | "unprotect", text: string): Promise<string> {
  const head = `Add-Type -AssemblyName System.Security; $e=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}'); $in=[Console]::In.ReadToEnd().Trim();`;
  // plain text crosses as base64, so spaces and non-English letters in a password survive
  const body = op === "protect"
    ? "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String($in),$e,'LocalMachine'))"
    : "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in),$e,'LocalMachine'))";
  return new Promise((resolve, reject) => {
    const p = spawn(PS, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", head + body], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 && out.trim()
      ? resolve(op === "protect" ? out.trim() : Buffer.from(out.trim(), "base64").toString("utf8"))
      : reject(new Error("Windows data protection failed"))));
    p.stdin.on("error", () => { /* reported by close */ });
    p.stdin.end(op === "protect" ? Buffer.from(text, "utf8").toString("base64") : text);
  });
}

type Secret = string | { dpapi: string };
interface ConnectionFile {
  host: string; port: number; database: string; user: string; password: Secret;
  owner?: { user: string; password: Secret };
}
const reveal = (s: Secret) => (typeof s === "string" ? s : dpapiUnprotect(s.dpapi));

/** Reads the connection file written by the installer (or dev-db). `as: "owner"` is for migrations/backup only. */
export function loadConnection(file: string, as: "app" | "owner" = "app"): DbConfig {
  const c = JSON.parse(readFileSync(file, "utf8")) as ConnectionFile;
  if (as === "owner") {
    if (!c.owner) throw new Error("connection file has no owner login");
    return { host: c.host, port: c.port, database: c.database, user: c.owner.user, password: reveal(c.owner.password) };
  }
  return { host: c.host, port: c.port, database: c.database, user: c.user, password: reveal(c.password) };
}

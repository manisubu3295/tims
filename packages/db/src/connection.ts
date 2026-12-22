import { execFileSync } from "node:child_process";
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

import { copyFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { ConnectorError } from "./types";

export interface FoundFile { name: string; path: string; size: number; modifiedMs: number }

/** File name with * and ?, compared without case, as Windows does. */
export function matchesPattern(name: string, pattern: string): boolean {
  const re = pattern.trim().split("").map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\]/g, "\\$&"))).join("");
  return new RegExp(`^${re}$`, "i").test(name);
}

function limit<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, no) => { t = setTimeout(() => no(new ConnectorError("folder_not_answering")), ms); })]).finally(() => clearTimeout(t));
}

function problem(e: unknown, path: string): ConnectorError {
  if (e instanceof ConnectorError) return e;
  const code = String((e as NodeJS.ErrnoException)?.code ?? "");
  if (["EACCES", "EPERM"].includes(code)) return new ConnectorError("folder_no_access", { path });
  if (["EBUSY", "ETXTBSY"].includes(code)) return new ConnectorError("file_in_use", { path });
  // a drive letter such as Z: may exist for the user and not for the service
  return new ConnectorError(["ENOENT", "ENOTDIR"].includes(code) ? "folder_not_found" : "folder_not_answering", { path, reason: code });
}

/** Files of the folder that match, newest first. */
export async function listFiles(folder: string, pattern: string, timeoutMs = 20_000): Promise<FoundFile[]> {
  try {
    const names = (await limit(readdir(folder, { withFileTypes: true }), timeoutMs))
      .filter((d) => d.isFile() && !d.name.startsWith("~$") && matchesPattern(d.name, pattern)).map((d) => d.name);
    const out: FoundFile[] = [];
    for (const name of names) {
      const path = join(folder, name);
      try { const s = await limit(stat(path), timeoutMs); out.push({ name, path, size: s.size, modifiedMs: Math.floor(s.mtimeMs) }); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }            // deleted while we looked
    }
    return out.sort((a, b) => b.modifiedMs - a.modifiedMs || (a.name < b.name ? 1 : -1));
  } catch (e) { throw problem(e, folder); }
}

/** Copy a file that nobody is writing to: same size and time before, a moment later and after the copy. */
export async function copyWhenStill(f: FoundFile, to: string, settleMs = 1500, timeoutMs = 300_000): Promise<void> {
  const still = async () => { const s = await limit(stat(f.path), 20_000); return s.size === f.size && Math.floor(s.mtimeMs) === f.modifiedMs; };
  try {
    await new Promise((r) => setTimeout(r, settleMs));
    if (!await still()) throw new ConnectorError("file_still_changing", { name: f.name });
    await limit(copyFile(f.path, to), timeoutMs);
    if (!await still() || (await stat(to)).size !== f.size) throw new ConnectorError("file_still_changing", { name: f.name });
  } catch (e) { throw problem(e, f.path); }
}

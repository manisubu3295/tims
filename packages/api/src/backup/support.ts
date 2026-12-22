import { existsSync } from "node:fs";
import { open, readdir, stat, statfs } from "node:fs/promises";
import { cpus, freemem, release, totalmem } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import type { BackupOptions } from "./backup.service";

const TAIL = 200 * 1024;

/**
 * Lines that could quote a value are dropped, and names of people, paths, addresses and long numbers are masked.
 * Logs are written without personal data in the first place; this is the second fence.
 */
export function clean(text: string): string {
  return text.split(/\r?\n/)
    .filter((l) => !/\b(DETAIL|STATEMENT|CONTEXT|QUERY|HINT):/.test(l) && !/^\s*(detail|where|parameters|query):/i.test(l))
    .map((l) => l
      .replace(/[A-Z]:\\Users\\[^\\\s"']+/gi, "<user folder>")
      .replace(/\\\\[^\\\s"']+\\[^\s"']+/g, "<network folder>")
      .replace(/[^\s"'<>@]+@[^\s"'<>@]+\.[^\s"'<>@]+/g, "<address>")
      .replace(/\b(?!127\.0\.0\.1\b)\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
      .replace(/(password|secret|token|cookie)(["']?\s*[:=]\s*)\S+/gi, "$1$2<hidden>")
      .replace(/(\b(?:ERROR|FATAL|WARNING):.*?)"[^"]*"/g, '$1"..."')
      .replace(/\b\d{9,}\b/g, "<number>")
      .slice(0, 600))
    .join("\n");
}

async function tail(file: string): Promise<string> {
  const f = await open(file, "r");
  try {
    const { size } = await f.stat(), n = Math.min(size, TAIL), b = Buffer.alloc(n);
    await f.read(b, 0, n, size - n);
    const s = b.toString("utf8");
    return size > n ? s.slice(s.indexOf("\n") + 1) : s;
  } finally { await f.close(); }
}

/** One readable text file, so the Admin can look through it before sending it. Counts and states, never people or pay. */
export async function supportText(pool: Pool, o: BackupOptions, warnings: string[]): Promise<string> {
  const out: string[] = [], mb = (n: number) => `${Math.round(n / 1048576)} MB`;
  const part = (t: string) => out.push("", `==== ${t} ====`);
  const table = async (sql: string) => {
    try { const r = await pool.query(sql); for (const row of r.rows) out.push(Object.entries(row).map(([k, v]) => `${k}=${v instanceof Date ? v.toISOString() : v}`).join("  ")); if (!r.rows.length) out.push("(none)"); }
    catch (e) { out.push(`not available (${(e as { code?: string }).code ?? "error"})`); }
  };
  const root = join(o.dir, ".."), disk = await statfs(o.dir);
  out.push("TIMS support file", `made ${new Date().toISOString()}`, "Contains no names, attendance, salaries or passwords. You can read it before sending it.");
  part("This PC");
  out.push(`TIMS ${o.version}, Node ${process.version}, Windows ${release()}`, `processor cores ${cpus().length}, memory ${mb(totalmem())}, free ${mb(freemem())}`,
    `disk free ${mb(disk.bavail * disk.bsize)}`, `application running for ${Math.round(process.uptime() / 60)} minutes, using ${mb(process.memoryUsage().rss)}`);
  part("Database");
  await table("SELECT split_part(version(), ',', 1) AS version, pg_size_pretty(pg_database_size(current_database())) AS size");
  await table("SELECT version AS update, applied_at FROM schema_migration ORDER BY version");
  await table(`SELECT (SELECT count(*) FROM employee) AS employees, (SELECT count(*) FROM machine) AS machines, (SELECT count(*) FROM raw_punch) AS punches, (SELECT count(*) FROM app_user) AS users`);
  part("Automatic reading");
  await table(`SELECT 'system ' || s.no AS source, s.kind, s.enabled, s.interval_minutes, t.last_attempt, t.last_success, t.last_added, t.failures, t.error, t.warning FROM source s LEFT JOIN source_state t ON t.source_id = s.id ORDER BY s.no`);
  await table("SELECT heartbeat_at, started_at, version FROM reader_status");
  part("Backups");
  out.push(`needs attention: ${warnings.join(", ") || "nothing"}`);
  const logs = join(root, "logs");
  const files = existsSync(logs) ? (await readdir(logs)).filter((f) => f.endsWith(".log")).map((f) => join(logs, f)) : [];
  const pgLog = join(root, "pgdata", "log");
  try { for (const f of await readdir(pgLog)) if (f.endsWith(".log")) files.push(join(pgLog, f)); } catch { /* not the installed layout */ }
  const recent = (await Promise.all(files.map(async (f) => ({ f, m: (await stat(f)).mtimeMs })))).sort((a, b) => b.m - a.m).slice(0, 8);
  for (const { f } of recent) { part(`Log ${f.split(/[\\/]/).pop()}`); try { out.push(clean(await tail(f))); } catch { out.push("(could not be read)"); } }
  return out.join("\r\n") + "\r\n";
}

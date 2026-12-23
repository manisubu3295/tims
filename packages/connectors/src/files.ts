import { readFileSync, statSync } from "node:fs";
import type { Container, FileFormat, InspectResult, Mapping, ParseResult, ReadOptions, Tabular } from "./types";
import { ConnectorError } from "./types";
import { readTextTable } from "./text";
import { readWorkbook, sheetList, sheetTable } from "./excel";
import { accessTable, detectProfile, listTables, openAccess, readEssl, readZk } from "./access";
import { applyMapping, suggestMapping } from "./mapping";
import { currentMaxYear } from "./wallclock";

/** Largest upload accepted. MySQL dumps over 1 GB come with the streaming reader in phase 6. */
export const MAX_FILE_BYTES = 512 * 1024 * 1024;

/** Decide the format from the file's first bytes, and the extension only where bytes cannot tell. */
export function detectFormat(head: Buffer, fileName: string): FileFormat {
  const ext = (fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]) ?? "";
  const ascii = head.subarray(0, 32).toString("latin1");
  if (ascii.includes("Standard Jet DB") || ascii.includes("Standard ACE DB")) return "access";
  if (head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0) throw new ConnectorError("xls_old");
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
    if (["xlsx", "xlsm"].includes(ext) || !ext) return "excel";
    throw new ConnectorError("unsupported_type", { ext });
  }
  if (ext === "sql") throw new ConnectorError("sql_dump_later");
  if (ext === "bak") throw new ConnectorError("bak_later");
  if (["ibd", "frm", "myd", "myi"].includes(ext)) throw new ConnectorError("mysql_raw");
  if (["mdb", "accdb"].includes(ext)) throw new ConnectorError("file_damaged", { reason: "not an Access database" });
  if (["xlsx", "xls"].includes(ext)) throw new ConnectorError("file_damaged", { reason: "not an Excel workbook" });
  return "text";
}

function readFile(path: string): Buffer {
  const size = statSync(path).size;
  if (size === 0) throw new ConnectorError("empty_file");
  if (size > MAX_FILE_BYTES) throw new ConnectorError("unsupported_type", { reason: "too_large", max: MAX_FILE_BYTES });
  return readFileSync(path);
}

const SAMPLE_ROWS = 20;

async function tabularFor(format: FileFormat, buf: Buffer, o: ReadOptions): Promise<{ t: Tabular; containers: Container[]; container: string | null; encoding?: string }> {
  if (format === "text") {
    const t = readTextTable(buf, o.hasHeader ?? o.mapping?.hasHeader);
    return { t, containers: [], container: null, encoding: t.encoding };
  }
  if (format === "excel") {
    const wb = await readWorkbook(buf);
    const containers = sheetList(wb);
    const t = sheetTable(wb, o.container, o.hasHeader ?? o.mapping?.hasHeader);
    return { t, containers, container: o.container ?? containers.find((c) => c.rows > 0)?.name ?? null };
  }
  const r = await openAccess(buf, o.password);
  const containers = listTables(r);
  const name = o.container ?? containers.find((c) => c.rows > 0)?.name;
  if (!name) throw new ConnectorError("empty_file");
  return { t: accessTable(r, name), containers, container: name };
}

/** First look at a file: its kind, and either a full read (known profile) or columns with sample rows to match. */
export async function inspectFile(path: string, fileName: string, o: ReadOptions = {}): Promise<InspectResult> {
  const buf = readFile(path);
  const format = detectFormat(buf.subarray(0, 64), fileName);
  if (format === "access" && !o.container) {
    const r = await openAccess(buf, o.password);
    const profile = detectProfile(r);
    if (profile) {
      const parsed = profile === "essl" ? readEssl(r, o.maxYear ?? currentMaxYear()) : readZk(r, o.maxYear ?? currentMaxYear());
      return { format, profile, tables: listTables(r), parsed };
    }
  }
  const { t, containers, container, encoding } = await tabularFor(format, buf, o);
  const suggested: Mapping = o.mapping ?? suggestMapping(t);
  return { format, profile: null, containers, container, columns: t.columns, hasHeader: t.hasHeader,
    sample: t.rows.slice(0, SAMPLE_ROWS), suggested, ...(encoding ? { encoding } : {}) };
}

/** Every row of a text file or sheet as it stands, headings included: for lists that are not punches. */
export async function readRows(path: string, fileName: string, o: ReadOptions = {}): Promise<{ rows: string[][]; containers: Container[]; container: string | null }> {
  const buf = readFile(path), format = detectFormat(buf.subarray(0, 64), fileName);
  if (format === "access") throw new ConnectorError("unsupported_type", { ext: "mdb" });
  const { t, containers, container } = await tabularFor(format, buf, { ...o, hasHeader: false });
  if (!t.rows.length) throw new ConnectorError("empty_file");
  return { rows: t.rows.slice(0, MAX_LIST_ROWS + 1), containers, container };
}
export const MAX_LIST_ROWS = 20_000;

/** Full read into punches. Access files with a known profile ignore the mapping. */
export async function parseFile(path: string, fileName: string, o: ReadOptions = {}): Promise<ParseResult> {
  const buf = readFile(path);
  const format = detectFormat(buf.subarray(0, 64), fileName);
  const maxYear = o.maxYear ?? currentMaxYear();
  if (format === "access" && !o.container) {
    const r = await openAccess(buf, o.password);
    const profile = detectProfile(r);
    if (profile === "essl") return readEssl(r, maxYear);
    if (profile === "zkteco") return readZk(r, maxYear);
  }
  if (!o.mapping) throw new ConnectorError("mapping_invalid", ["enrolled", "datetime"]);
  if (format === "access") {
    const r = await openAccess(buf, o.password);
    const m = o.mapping;
    const cols = [m.enrolled, m.datetime, m.date, m.time, m.code, m.name, m.machine, m.direction].filter((v): v is number => v !== null && v >= 0);
    const t = accessTable(r, o.container!, { columnsToRead: cols });
    return applyMapping(t, m, format, maxYear, [o.container!]);
  }
  const { t, container } = await tabularFor(format, buf, o);
  return applyMapping(t, o.mapping, format, maxYear, container ? [container] : []);
}

import type { Container, Tabular } from "./types";
import { ConnectorError } from "./types";
import { detectHeader, toTabular } from "./text";
import { dateToWallClock } from "./wallclock";

type ExcelJS = typeof import("exceljs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const loadExcel = (): ExcelJS => require("exceljs");

/** A cell as text. Dates use the stored wall-clock value (exceljs gives UTC fields); a time-only cell becomes "HH:MM:SS". */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) {
    const w = dateToWallClock(v);
    if (!w) return "";
    if (w.startsWith("1899-12-30") || w.startsWith("1899-12-31") || w.startsWith("1900-01-00")) return w.slice(11); // time only
    return w.endsWith(" 00:00:00") ? w.slice(0, 10) : w;
  }
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v);
  if (typeof v === "string") return v.trim();
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("result" in o) return cellText(o.result);           // formula
    if ("richText" in o && Array.isArray(o.richText)) return o.richText.map((p: { text?: string }) => p.text ?? "").join("").trim();
    if ("text" in o) return cellText(o.text);               // hyperlink
    if ("error" in o) return "";
  }
  return String(v);
}

export async function readWorkbook(buf: Buffer) {
  const ExcelJS = loadExcel();
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf as unknown as ArrayBuffer); }
  catch (e) { throw new ConnectorError("file_damaged", { reason: String((e as Error).message ?? e).slice(0, 200) }); }
  return wb;
}

export function sheetList(wb: import("exceljs").Workbook): Container[] {
  return wb.worksheets.map((ws) => ({ name: ws.name, rows: ws.actualRowCount }));
}

export function sheetTable(wb: import("exceljs").Workbook, name: string | undefined, hasHeader?: boolean): Tabular {
  const ws = name ? wb.getWorksheet(name) : wb.worksheets.find((w) => w.actualRowCount > 0) ?? wb.worksheets[0];
  if (!ws) throw new ConnectorError("table_not_found", { name });
  const rows: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const vals = row.values as unknown[]; // 1-based
    const cells: string[] = [];
    for (let i = 1; i < vals.length; i++) cells.push(cellText(vals[i]));
    if (cells.some((c) => c)) rows.push(cells);
  });
  if (!rows.length) throw new ConnectorError("empty_file");
  return toTabular(rows, hasHeader ?? detectHeader(rows));
}

import type { Container, Tabular } from "./types";
import { ConnectorError } from "./types";
import { detectHeader, toTabular } from "./text";
import { openXlsx, type Xlsx } from "./xlsx";

/** An opened workbook; each sheet is read at most once. */
export interface Workbook { x: Xlsx; cache: Map<string, string[][]> }

export async function readWorkbook(buf: Buffer): Promise<Workbook> {
  return { x: openXlsx(buf), cache: new Map() };
}

function sheetRows(wb: Workbook, name: string): string[][] {
  let r = wb.cache.get(name);
  if (!r) {
    const s = wb.x.sheets.find((x) => x.name === name);
    if (!s) throw new ConnectorError("table_not_found", { name });
    r = wb.x.rows(s).filter((row) => row.some((c) => c));
    wb.cache.set(name, r);
  }
  return r;
}

export function sheetList(wb: Workbook): Container[] {
  return wb.x.sheets.map((s) => ({ name: s.name, rows: sheetRows(wb, s.name).length }));
}

export function sheetTable(wb: Workbook, name: string | undefined, hasHeader?: boolean): Tabular {
  if (!wb.x.sheets.length) throw new ConnectorError("empty_file");
  const pick = name ?? wb.x.sheets.find((s) => sheetRows(wb, s.name).length > 0)?.name ?? wb.x.sheets[0]!.name;
  const rows = sheetRows(wb, pick);
  if (!rows.length) throw new ConnectorError("empty_file");
  return toTabular(rows, hasHeader ?? detectHeader(rows));
}

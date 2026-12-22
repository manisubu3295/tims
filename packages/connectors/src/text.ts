import type { Tabular } from "./types";
import { ConnectorError } from "./types";
import { parseDateTime, parseTimePart, parseDatePart } from "./wallclock";

/** UTF-8 (with or without BOM), UTF-16 with BOM, otherwise Windows-1252 (what older Windows tools write). */
export function decodeText(buf: Buffer): { text: string; encoding: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: buf.subarray(3).toString("utf8"), encoding: "utf-8" };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder("utf-16le").decode(buf.subarray(2)), encoding: "utf-16le" };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder("utf-16be").decode(buf.subarray(2)), encoding: "utf-16be" };
  // UTF-16 without BOM: every other byte is zero in ASCII text
  const head = buf.subarray(0, Math.min(buf.length, 4000));
  let zeroOdd = 0, zeroEven = 0;
  for (let i = 0; i < head.length; i++) if (head[i] === 0) { if (i % 2) zeroOdd++; else zeroEven++; }
  if (zeroOdd > head.length / 4 && zeroEven < head.length / 50) return { text: new TextDecoder("utf-16le").decode(buf), encoding: "utf-16le" };
  if (zeroOdd + zeroEven > head.length / 50) throw new ConnectorError("unsupported_type", { reason: "binary" });
  try { return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), encoding: "utf-8" }; }
  catch { return { text: new TextDecoder("windows-1252").decode(buf), encoding: "windows-1252" }; }
}

export type Delimiter = "," | "\t" | ";" | "|" | "space";

/** Split one line respecting quotes (used only to choose the delimiter). */
function countFields(line: string, d: string): number {
  let n = 1, q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') q = !q;
    else if (c === d && !q) n++;
  }
  return n;
}

export function detectDelimiter(text: string): Delimiter {
  const lines = text.split(/\r\n|\n|\r/).filter((l) => l.trim()).slice(0, 40);
  if (!lines.length) return ",";
  let best: { d: Delimiter; score: number } = { d: "space", score: 0 };
  for (const d of [",", "\t", ";", "|"] as const) {
    const counts = lines.map((l) => countFields(l, d));
    const freq = new Map<number, number>();
    for (const c of counts) freq.set(c, (freq.get(c) ?? 0) + 1);
    const [mode, times] = [...freq].sort((a, b) => b[1] - a[1])[0]!;
    if (mode < 2) continue;
    const score = (times / lines.length) * 100 + Math.min(mode, 20);
    if (times / lines.length >= 0.8 && score > best.score) best = { d, score };
  }
  return best.d;
}

/** RFC 4180 CSV (quotes, doubled quotes, line breaks inside quotes), or runs of spaces for "space". */
export function parseDelimited(text: string, d: Delimiter, maxRows = Infinity): string[][] {
  const rows: string[][] = [];
  if (d === "space") {
    for (const line of text.split(/\r\n|\n|\r/)) {
      if (!line.trim()) continue;
      rows.push(line.trim().split(/\s+/));
      if (rows.length >= maxRows) break;
    }
    return rows;
  }
  let row: string[] = [], cell = "", q = false, i = 0;
  const n = text.length;
  const endRow = () => { row.push(cell); cell = ""; if (row.length > 1 || row[0]!.trim() !== "") rows.push(row); row = []; };
  while (i < n) {
    const c = text[i]!;
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i += 2; continue; } q = false; i++; continue; }
      cell += c; i++; continue;
    }
    if (c === '"' && cell.trim() === "") { q = true; cell = ""; i++; continue; }
    if (c === d) { row.push(cell); cell = ""; i++; continue; }
    if (c === "\r" || c === "\n") {
      endRow();
      if (rows.length >= maxRows) return rows;
      i += c === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    cell += c; i++;
  }
  if (cell !== "" || row.length) endRow();
  return rows.map((r) => r.map((c) => c.trim()));
}

const looksLikeData = (c: string) =>
  parseDateTime(c, "DMY", 9999).ok || !!parseDatePart(c, "DMY") || !!parseTimePart(c) || /^-?\d+(\.\d+)?$/.test(c);

/** A header row has words and no dates, times or plain numbers; the next row has data. */
export function detectHeader(rows: string[][]): boolean {
  const [first, second] = rows;
  if (!first || !second) return false;
  const firstData = first.filter((c) => c && looksLikeData(c)).length;
  const firstWords = first.filter((c) => /[A-Za-z\u0B80-\u0BFF]/.test(c)).length;
  const secondData = second.filter((c) => c && looksLikeData(c)).length;
  return firstData === 0 && firstWords > 0 && secondData > 0;
}

export function toTabular(rows: string[][], hasHeader: boolean): Tabular {
  const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
  const header = hasHeader ? rows[0]! : [];
  const columns = Array.from({ length: width }, (_, i) => (header[i]?.trim() || `Column ${i + 1}`));
  return { columns, hasHeader, rows: hasHeader ? rows.slice(1) : rows, firstRowNumber: hasHeader ? 2 : 1 };
}

export function readTextTable(buf: Buffer, hasHeader?: boolean): Tabular & { encoding: string } {
  const { text, encoding } = decodeText(buf);
  if (!text.trim()) throw new ConnectorError("empty_file");
  const rows = parseDelimited(text, detectDelimiter(text));
  if (!rows.length) throw new ConnectorError("empty_file");
  return { ...toTabular(rows, hasHeader ?? detectHeader(rows)), encoding };
}

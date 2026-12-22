// A small reader for Excel .xlsx files: cell values only (text, numbers, booleans, dates and times).
// Built on fflate (MIT, no dependencies). It replaces exceljs, whose dependency tree shipped a package with no licence.
// Formatting, formulas (we use the saved result), charts and pictures are ignored: TIMS only needs the values.
import { unzipSync } from "fflate";
import { ConnectorError } from "./types";

/** Largest single part we will inflate (a sheet with millions of cells is far smaller). Guards against zip bombs. */
const MAX_PART_BYTES = 400 * 1024 * 1024;
const MAX_TOTAL_BYTES = 800 * 1024 * 1024;

export interface XlsxSheet { name: string; path: string }
export interface Xlsx { sheets: XlsxSheet[]; rows(sheet: XlsxSheet): string[][] }

/* ---------------- XML helpers (the parts we read are machine-written and simple) ---------------- */

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

export function xmlText(s: string): string {
  return s
    .replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e: string) =>
      e[0] === "#" ? String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e]!)
    // Excel escapes control characters as _xHHHH_ (and a literal "_x" as _x005F_x)
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

/** Attributes of one start tag, without namespace prefixes ("r:id" becomes "id"). */
function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const k = m[1]!.includes(":") ? m[1]!.slice(m[1]!.indexOf(":") + 1) : m[1]!;
    out[k] = xmlText(m[2] ?? m[3] ?? "");
  }
  return out;
}

/** Every element named `name` (any namespace prefix): its attributes and inner XML ("" when self-closing). */
function* elements(xml: string, name: string): Generator<{ a: Record<string, string>; inner: string }> {
  const open = new RegExp(`<(?:\\w+:)?${name}(?=[\\s/>])([^>]*?)(/?)>`, "g");
  let m: RegExpExecArray | null;
  while ((m = open.exec(xml))) {
    if (m[2] === "/") { yield { a: attrs(m[1]!), inner: "" }; continue; }
    const close = new RegExp(`</(?:\\w+:)?${name}>`, "g");
    close.lastIndex = open.lastIndex;
    const c = close.exec(xml);
    if (!c) { yield { a: attrs(m[1]!), inner: xml.slice(open.lastIndex) }; return; }
    yield { a: attrs(m[1]!), inner: xml.slice(open.lastIndex, c.index) };
    open.lastIndex = close.lastIndex;
  }
}

/** All text of <t> elements inside (rich text runs joined); phonetic hints (<rPh>) are skipped. */
function texts(inner: string): string {
  const clean = inner.replace(/<(?:\w+:)?rPh[\s\S]*?<\/(?:\w+:)?rPh>/g, "");
  let s = "";
  for (const t of elements(clean, "t")) s += xmlText(t.inner);
  return s;
}

/* ---------------- dates ---------------- */

// Built-in number formats that show a date or time (ECMA-376 part 1, 18.8.30, plus common East Asian ids)
const BUILTIN_DATE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** True when a custom format code shows a date or time: d, m, y, h or s outside quotes, escapes and [colour] blocks. */
export function isDateFormat(code: string): boolean {
  const first = code.split(";")[0] ?? "";
  const stripped = first
    .replace(/"[^"]*"/g, "")       // quoted text
    .replace(/\\./g, "")           // escaped characters
    .replace(/\[(?!h\]|hh\]|m\]|mm\]|s\]|ss\])[^\]]*\]/gi, "") // [Red], [$-409], [>100]; keep elapsed [h] [mm] [ss]
    .replace(/_.|\*./g, "");       // padding and fill
  return /[dmyhs]/i.test(stripped) && !/^[#0.,%\sE+-]*$/i.test(stripped);
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** Excel serial date to wall-clock text. Whole days become "YYYY-MM-DD", fractions under one day "HH:MM:SS". */
export function serialToText(serial: number, date1904: boolean): string {
  if (!Number.isFinite(serial) || serial < 0) return String(serial);
  // to the nearest second; Excel stores times as binary fractions of a day
  const totalSec = Math.round(serial * 86400);
  const days = Math.floor(totalSec / 86400), sec = totalSec - days * 86400;
  const time = `${pad(Math.floor(sec / 3600))}:${pad(Math.floor((sec % 3600) / 60))}:${pad(sec % 60)}`;
  if (days === 0) return time;  // time-only cell: Excel stores it as a fraction of a day in both date systems
  // 1900 system: day 1 = 1900-01-01, and Excel counts a 29 Feb 1900 that never existed (serial 60).
  // Counting from 1899-12-30 is right for every serial after 60, which covers any attendance date.
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const d = new Date(base + days * 86400000);
  const day = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return sec === 0 ? day : `${day} ${time}`;
}

/** "AB12" -> 27 (0-based column) */
function colIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

/** A number as Excel shows it in a plain cell: no float noise ("0.1", not "0.10000000000000001"). */
function numberText(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return v.trim();
  return Number.isInteger(n) ? String(n) : String(Number(n.toPrecision(15)));
}

/* ---------------- the workbook ---------------- */

function resolvePath(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/").slice(0, -1);
  for (const p of target.split("/")) {
    if (p === "..") parts.pop(); else if (p !== ".") parts.push(p);
  }
  return parts.join("/");
}

export function openXlsx(buf: Uint8Array): Xlsx {
  let total = 0;
  const wanted = (name: string) => name === "xl/workbook.xml" || name === "xl/_rels/workbook.xml.rels" || name === "xl/sharedStrings.xml"
    || name === "xl/styles.xml" || /^xl\/worksheets\/[^/]+\.xml$/.test(name) || name === "[Content_Types].xml";
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(buf, {
      filter: (f) => {
        if (!wanted(f.name)) return false;
        if (f.originalSize > MAX_PART_BYTES) throw new ConnectorError("too_many_rows", { part: f.name });
        total += f.originalSize;
        if (total > MAX_TOTAL_BYTES) throw new ConnectorError("too_many_rows", { total });
        return true;
      },
    });
  } catch (e) {
    if (e instanceof ConnectorError) throw e;
    throw new ConnectorError("file_damaged", { reason: String((e as Error).message ?? e).slice(0, 200) });
  }
  const dec = new TextDecoder("utf-8");
  const text = (name: string) => (files[name] ? dec.decode(files[name]) : null);

  const workbook = text("xl/workbook.xml");
  if (!workbook) throw new ConnectorError("file_damaged", { reason: "no workbook part" });
  const date1904 = [...elements(workbook, "workbookPr")].some((w) => w.a.date1904 === "1" || w.a.date1904 === "true");

  const rels = new Map<string, string>();
  for (const r of elements(text("xl/_rels/workbook.xml.rels") ?? "", "Relationship")) if (r.a.Id && r.a.Target) rels.set(r.a.Id, resolvePath("xl/workbook.xml", r.a.Target));
  const sheets: XlsxSheet[] = [];
  for (const s of elements(workbook, "sheet")) {
    const path = rels.get(s.a.id ?? "");
    if (path && files[path]) sheets.push({ name: s.a.name ?? path, path });  // chart sheets and missing parts are skipped
  }

  const shared: string[] = [];
  for (const si of elements(text("xl/sharedStrings.xml") ?? "", "si")) shared.push(texts(si.inner));

  // style index -> is it a date format?
  const custom = new Map<number, string>();
  const styles = text("xl/styles.xml") ?? "";
  for (const f of elements(styles, "numFmt")) custom.set(Number(f.a.numFmtId), f.a.formatCode ?? "");
  const dateStyle: boolean[] = [];
  const cellXfs = [...elements(styles, "cellXfs")][0]?.inner ?? "";
  for (const xf of elements(cellXfs, "xf")) {
    const id = Number(xf.a.numFmtId ?? 0);
    dateStyle.push(custom.has(id) ? isDateFormat(custom.get(id)!) : BUILTIN_DATE.has(id));
  }

  function cellValue(t: string | undefined, style: string | undefined, inner: string): string {
    const v = valueOf(inner);
    switch (t) {
      case "s": return v !== undefined ? shared[Number(v)] ?? "" : "";
      case "inlineStr": return texts(inner);
      case "str": return v !== undefined ? xmlText(v) : "";              // formula returning text
      case "b": return v === undefined ? "" : v.trim() === "1" ? "TRUE" : "FALSE";
      case "e": return "";                                                // #N/A, #DIV/0! ...
      case "d": return v !== undefined ? isoText(xmlText(v)) : "";        // ISO date cell (Strict files)
      default:
        if (v === undefined || v.trim() === "") return "";
        return dateStyle[Number(style ?? 0)] ? serialToText(Number(v), date1904) : numberText(xmlText(v));
    }
  }

  // One pass over the sheet: row starts and cells in document order. Sheets can hold millions of cells,
  // so this avoids building a pattern per cell.
  const TOKEN = /<(?:\w+:)?(row|c)(?=[\s/>])([^>]*?)(\/?)>|<\/(?:\w+:)?sheetData>/g;
  const CELL_END = /<\/(?:\w+:)?c>/g;
  const ATTR_R = /\br="([A-Z]+)\d*"/, ATTR_T = /\bt="(\w+)"/, ATTR_S = /\bs="(\d+)"/;

  function rows(sheet: XlsxSheet): string[][] {
    const xml = text(sheet.path) ?? "";
    const out: string[][] = [];
    let cells: string[] | null = null, next = 0;
    const flush = () => { if (cells && cells.length) out.push(cells); };
    const from = xml.search(/<(?:\w+:)?sheetData[\s>]/);
    if (from < 0) return out;
    TOKEN.lastIndex = from;
    let m: RegExpExecArray | null;
    while ((m = TOKEN.exec(xml))) {
      if (!m[1]) break;                                   // </sheetData>
      if (m[1] === "row") { flush(); cells = []; next = 0; if (m[3] === "/") { flush(); cells = null; } continue; }
      if (!cells) cells = [];
      const a = m[2]!;
      const ref = ATTR_R.exec(a);
      const col = ref ? colIndex(ref[1]!) : next;
      next = col + 1;
      let inner = "";
      if (m[3] !== "/") {
        CELL_END.lastIndex = TOKEN.lastIndex;
        const e = CELL_END.exec(xml);
        if (!e) break;
        inner = xml.slice(TOKEN.lastIndex, e.index);
        TOKEN.lastIndex = CELL_END.lastIndex;
      }
      const value = cellValue(ATTR_T.exec(a)?.[1], ATTR_S.exec(a)?.[1], inner).trim();
      if (value === "") continue;
      while (cells.length < col) cells.push("");
      cells[col] = value;
    }
    flush();
    return out;
  }

  return { sheets, rows };
}

/** The <v> of a cell, with or without a namespace prefix. */
function valueOf(inner: string): string | undefined {
  const i = inner.indexOf("<v>");
  if (i >= 0) { const j = inner.indexOf("</v>", i); return j < 0 ? undefined : inner.slice(i + 3, j); }
  if (!inner.includes("v>") && !inner.includes("v ")) return undefined;
  const m = /<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner);
  return m ? m[1] : undefined;
}

/** "2026-11-24T08:10:00" or "2026-11-24" kept as wall clock, no zone conversion. */
function isoText(s: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2})?))?/.exec(s.trim());
  if (!m) return s.trim();
  if (!m[2] || /^00:00(:00)?$/.test(m[2])) return m[1]!;
  return `${m[1]} ${m[2].length === 5 ? `${m[2]}:00` : m[2]}`;
}

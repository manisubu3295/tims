// Report files made in the browser from the same table the preview shows: CSV (UTF-8 with a byte-order mark so
// Excel shows Tamil correctly), Excel .xlsx (a minimal workbook), and PDF through the print page.
import { strToU8, zipSync } from "fflate";
import { hhmm } from "./format";

export type Cell = string | number | null;
/** hours: a number of minutes, shown as 8:10 and written to Excel as a time that adds up */
export interface Column { label: string; kind: "text" | "number" | "hours"; /** the field of a report row it shows: such columns can be sorted and hidden */ key?: string }
/** One person's day, so that a figure on the screen can be opened and corrected. */
export interface DayRef { employeeId: string; date: string }
export interface Table { /** the day behind each row, or behind each cell: used on the screen only */ rowDays?: (DayRef | null)[]; cellDays?: (DayRef | null)[][]; title: string; subtitle: string; /** the company's address, under the title */ address?: string; columns: Column[]; rows: Cell[][]; foot?: string; /** colour of a cell on screen, for statuses; files ignore it */ tones?: (string | null)[][]; /** headings in the first row, no title: a list to be read back */ plain?: boolean }

export function show(v: Cell, kind: Column["kind"]): string {
  if (v === null || v === undefined) return "";
  if (kind === "hours") return typeof v === "number" ? (v ? hhmm(v) : "") : String(v);
  return String(v);
}

/** Money arrives as decimal text; in a number column it is still a number for Excel. */
const DECIMAL = /^-?\d{1,15}(\.\d+)?$/;

export function toCsv(t: Table): Blob {
  const esc = (v: Cell, kind?: Column["kind"]) => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    if (DECIMAL.test(s) && kind === "number") return s;
    // a leading = + - @ would run as a formula in Excel: keep it text
    const safe = /^[=+\-@\t\r]/.test(s) && typeof v !== "number" ? `'${s}` : s;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [t.columns.map((c) => esc(c.label)).join(","), ...t.rows.map((r) => r.map((v, i) => esc(t.columns[i]?.kind === "hours" ? show(v, "hours") : v, t.columns[i]?.kind)).join(","))];
  return new Blob(["\uFEFF" + lines.join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" });
}

const xml = (s: string) => s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]!)
  // characters XML 1.0 does not allow
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
const colName = (i: number) => { let s = ""; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };

export function toXlsx(t: Table): Blob {
  const h = t.plain ? 0 : 3;                                    // the row of the headings
  const rows: Cell[][] = [...(t.plain ? [] : [[t.title], [t.subtitle], t.address ? [t.address] : []]), t.columns.map((c) => c.label), ...t.rows];
  const sheetRows = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
    const ref = `${colName(ci)}${ri + 1}`;
    if (v === null || v === undefined || v === "") return "";
    const hours = ri > h && t.columns[ci]?.kind === "hours";
    if (typeof v === "number" && Number.isFinite(v)) return hours ? `<c r="${ref}" s="2"><v>${v / 1440}</v></c>` : `<c r="${ref}"><v>${v}</v></c>`;
    if (ri > h && t.columns[ci]?.kind === "number" && DECIMAL.test(String(v))) return `<c r="${ref}"><v>${v}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${ri === 0 || ri === h ? ' s="1"' : ""}><is><t xml:space="preserve">${xml(String(v))}</t></is></c>`;
  }).join("")}</row>`).join("");
  const widths = t.columns.map((c, i) => Math.min(40, Math.max(c.label.length, ...t.rows.slice(0, 500).map((r) => show(r[i] ?? null, c.kind).length)) + 2));
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xml(t.title.slice(0, 31).replace(/[\\/?*[\]:]/g, " "))}" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
    "xl/styles.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="[h]:mm"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf fontId="0"/><xf fontId="1" applyFont="1"/><xf fontId="0" numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>`),
    "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="${h + 1}" topLeftCell="A${h + 2}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols><sheetData>${sheetRows}</sheetData></worksheet>`),
  };
  return new Blob([zipSync(files, { level: 6 }) as BlobPart], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** File names safe on Windows. */
export function fileName(base: string, ext: string) { return `${base.replace(/[\\/:*?"<>|]+/g, " ").trim()}.${ext}`; }

declare global {
  interface Window { timsDesktop?: { savePdf: (path: string, suggestedName: string) => Promise<"saved" | "cancelled"> } }
}

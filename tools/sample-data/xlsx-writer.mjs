// Minimal .xlsx writer for invented test data (development only, never shipped).
// Writes the cell forms real Excel files use, so the reader is tested on each:
// shared strings (plain and rich text), inline strings, numbers, booleans, errors,
// formulas with saved results, date/time number formats, gaps between cells, the 1904 date system.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
// fflate is a dependency of the reader package; borrow it from there (this folder is not a package)
const connectors = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "packages", "connectors", "package.json");
const { zipSync, strToU8 } = createRequire(connectors)("fflate");

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const colName = (i) => { let s = ""; for (i += 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };

/** Days since the epoch of the workbook's date system, as Excel stores dates. `d` holds wall-clock time in its UTC fields. */
export function serial(d, date1904 = false) {
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return (d.getTime() - base) / 86400000;
}

/**
 * sheets: [{ name, rows: [[cell, ...], ...] }]. A cell is one of:
 *   string | number | boolean | null (empty)
 *   { date: Date, fmt }          a number cell with a date/time format (fmt: builtin id or custom code)
 *   { time: "HH:MM:SS", fmt }    a fraction-of-a-day cell
 *   { inline: "text" }           inline string
 *   { rich: ["a", "b"] }         shared string made of rich-text runs
 *   { formula, result }          formula with its saved result (number or string)
 *   { error: "#N/A" }
 *   { number, fmt }              a number with a custom format
 */
export function writeXlsx(sheets, { date1904 = false } = {}) {
  const shared = [], sharedIx = new Map();
  const share = (key, xml) => { if (!sharedIx.has(key)) { sharedIx.set(key, shared.length); shared.push(xml); } return sharedIx.get(key); };
  const customFmts = new Map(); // code -> id
  const xfs = [0];              // numFmtId per style index; style 0 = General
  const styleFor = (fmt) => {
    let id = fmt;
    if (typeof fmt === "string") { if (!customFmts.has(fmt)) customFmts.set(fmt, 164 + customFmts.size); id = customFmts.get(fmt); }
    let s = xfs.indexOf(id);
    if (s < 0) { xfs.push(id); s = xfs.length - 1; }
    return s;
  };

  const files = {};
  sheets.forEach((sh, si) => {
    const rowsXml = sh.rows.map((row, ri) => {
      const cells = row.map((v, ci) => {
        const r = `${colName(ci)}${ri + 1}`;
        if (v === null || v === undefined) return "";
        if (typeof v === "string") return `<c r="${r}" t="s"><v>${share("s:" + v, `<t xml:space="preserve">${esc(v)}</t>`)}</v></c>`;
        if (typeof v === "number") return `<c r="${r}"><v>${v}</v></c>`;
        if (typeof v === "boolean") return `<c r="${r}" t="b"><v>${v ? 1 : 0}</v></c>`;
        if (v.date) return `<c r="${r}" s="${styleFor(v.fmt ?? 14)}"><v>${serial(v.date, date1904)}</v></c>`;
        if (v.time) { const [h, m, s] = v.time.split(":").map(Number); return `<c r="${r}" s="${styleFor(v.fmt ?? 21)}"><v>${(h * 3600 + m * 60 + (s ?? 0)) / 86400}</v></c>`; }
        if (v.inline !== undefined) return `<c r="${r}" t="inlineStr"><is><t>${esc(v.inline)}</t></is></c>`;
        if (v.rich) return `<c r="${r}" t="s"><v>${share("r:" + v.rich.join("\u0000"), v.rich.map((t, i) => `<r>${i ? "<rPr><b/></rPr>" : ""}<t>${esc(t)}</t></r>`).join(""))}</v></c>`;
        if (v.formula) return typeof v.result === "string"
          ? `<c r="${r}" t="str"><f>${esc(v.formula)}</f><v>${esc(v.result)}</v></c>`
          : `<c r="${r}"><f>${esc(v.formula)}</f><v>${v.result}</v></c>`;
        if (v.error) return `<c r="${r}" t="e"><v>${esc(v.error)}</v></c>`;
        if (v.number !== undefined) return `<c r="${r}" s="${styleFor(v.fmt)}"><v>${v.number}</v></c>`;
        throw new Error(`unknown cell ${JSON.stringify(v)}`);
      }).join("");
      return `<row r="${ri + 1}">${cells}</row>`;
    }).join("");
    files[`xl/worksheets/sheet${si + 1}.xml`] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`);
  });

  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  files["xl/workbook.xml"] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook ${ns}><workbookPr${date1904 ? ' date1904="1"' : ""}/><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`);
  files["xl/_rels/workbook.xml.rels"] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rIdT" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
  files["xl/sharedStrings.xml"] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared.map((x) => `<si>${x}</si>`).join("")}</sst>`);
  files["xl/styles.xml"] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="${customFmts.size}">${[...customFmts].map(([c, id]) => `<numFmt numFmtId="${id}" formatCode="${esc(c)}"/>`).join("")}</numFmts><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.map((id) => `<xf numFmtId="${id}"${id ? ' applyNumberFormat="1"' : ""}/>`).join("")}</cellXfs></styleSheet>`);
  files["[Content_Types].xml"] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`);
  files["_rels/.rels"] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  return zipSync(files, { level: 6 });
}

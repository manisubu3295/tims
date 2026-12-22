import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { zipSync, strToU8 } from "fflate";
import { openXlsx, isDateFormat, serialToText, xmlText } from "../src/xlsx";
import { ConnectorError, inspectFile } from "../src";
import { samples } from "./samples";

let s: ReturnType<typeof samples>;
beforeAll(() => { s = samples(); });

// Expected values written by hand from what each cell holds, not taken from any reader.
const EXPECTED = (date1904: boolean) => [
  ["Card No", "Name", "When", "", "Tamil"],
  ["7", "Selvi & <Co> \"x\"", "2026-11-24 08:10:06", "", "செல்வி"],
  ["0.1", "TRUE", "2026-11-24"],
  ["14", "Selvi!", "18:37:00"],
  ["12345678901", "inline text", "2026-02-28 23:59:59"],
  ["3.5", "", "2026-12-01"],
  ["08:05:00", "kept", "2026-12-01 09:00:00"],
].map((r) => r.slice(), date1904);

describe("own .xlsx reader", () => {
  for (const [file, date1904] of [["cells.xlsx", false], ["cells-1904.xlsx", true]] as const) {
    it(`reads every cell form (${date1904 ? "1904" : "1900"} date system)`, () => {
      const x = openXlsx(readFileSync(s.file(file)));
      expect(x.sheets.map((v) => v.name)).toEqual(["Empty first", "Data"]);
      expect(x.rows(x.sheets[0]!)).toEqual([]);
      expect(x.rows(x.sheets[1]!)).toEqual(EXPECTED(date1904));
    });
  }

  it("skips the empty first sheet and offers both sheets", async () => {
    const r = await inspectFile(s.file("cells.xlsx"), "cells.xlsx");
    if (r.profile !== null) throw new Error("expected tabular");
    expect(r.containers).toEqual([{ name: "Empty first", rows: 0 }, { name: "Data", rows: 7 }]);
    expect(r.container).toBe("Data");
    expect(r.columns[0]).toBe("Card No");
  });

  it("knows date formats from number formats", () => {
    for (const f of ["dd/mm/yyyy", "d-mmm-yy", "h:mm AM/PM", "[h]:mm", "[$-409]yyyy-mm-dd;@", "[Red]dd/mm/yy hh:mm", "mm:ss"]) expect(isDateFormat(f), f).toBe(true);
    for (const f of ["0.00", "#,##0", '0.00" hrs"', "General", "0%", "[Red]0.00", '"day "0', "0.00E+00", "\\d0"]) expect(isDateFormat(f), f).toBe(false);
  });

  it("turns serial numbers into wall-clock text with no time-zone shift", () => {
    expect(serialToText(46350, false)).toBe("2026-11-24");                 // 1900 system
    expect(serialToText(46350 - 1462, true)).toBe("2026-11-24");           // 1904 system
    expect(serialToText(46350.340347222, false)).toBe("2026-11-24 08:10:06");
    expect(serialToText(0.775694444, false)).toBe("18:37:00");             // time only
    expect(serialToText(0.775694444, true)).toBe("18:37:00");
    expect(serialToText(46350.99999999, false)).toBe("2026-11-25");        // rounds to the second
  });

  it("decodes XML entities and Excel's _xHHHH_ escapes", () => {
    expect(xmlText("a &amp; b &lt;c&gt; &#2970;&#x0BC6;")).toBe("a & b <c> செ");
    expect(xmlText("line_x000A_break")).toBe("line\nbreak");
  });

  it("refuses damaged files and parts that inflate beyond the limit", () => {
    const err = (f: () => unknown) => { try { f(); return "no error"; } catch (e) { return (e as ConnectorError).code; } };
    expect(err(() => openXlsx(new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3])))).toBe("file_damaged");
    expect(err(() => openXlsx(zipSync({ "hello.txt": strToU8("not a workbook") })))).toBe("file_damaged");
    // 500 MB of zeros compresses to about 0.5 MB: a zip bomb
    const bomb = zipSync({ "xl/workbook.xml": strToU8("<workbook/>"), "xl/worksheets/sheet1.xml": new Uint8Array(500 * 1024 * 1024) }, { level: 9 });
    expect(bomb.length).toBeLessThan(5 * 1024 * 1024);
    expect(err(() => openXlsx(bomb))).toBe("too_many_rows");
  });
});

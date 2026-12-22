import { beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeText, detectDelimiter, detectFormat, inspectFile, inspectIsolated, parseDelimited, parseFile, parseIsolated, ConnectorError, type InspectResult, type Mapping } from "../src";
import { samples } from "./samples";

let s: ReturnType<typeof samples>;
beforeAll(() => { s = samples(); });
const unique = (ps: { machineKey: string; enrolled: string; at: string }[]) => new Set(ps.map((p) => `${p.machineKey}|${p.enrolled}|${p.at}`)).size;
const code = async (p: Promise<unknown>) => { try { await p; return "no error"; } catch (e) { return (e as ConnectorError).code; } };
function tabular(r: InspectResult) { if (r.profile !== null) throw new Error("expected tabular"); return r; }

describe("format detection", () => {
  it("uses file bytes first", () => {
    expect(detectFormat(readFileSync(s.file("essl-etimetracklite.mdb")).subarray(0, 64), "renamed.txt")).toBe("access");
    expect(detectFormat(readFileSync(s.file("punches.xlsx")).subarray(0, 64), "punches.xlsx")).toBe("excel");
    expect(detectFormat(Buffer.from("1,2026-11-05 08:00"), "a.csv")).toBe("text");
  });
  it("explains what it cannot read", () => {
    const t = (b: Buffer, n: string) => { try { detectFormat(b, n); return "ok"; } catch (e) { return (e as ConnectorError).code; } };
    expect(t(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]), "old.xls")).toBe("xls_old");
    expect(t(Buffer.from("CREATE TABLE x"), "dump.sql")).toBe("sql_dump_later");
    expect(t(Buffer.from("x"), "data.ibd")).toBe("mysql_raw");
    expect(t(Buffer.from("not access"), "fake.mdb")).toBe("file_damaged");
  });
});

describe("text decoding and splitting", () => {
  it("handles BOM, UTF-16 and Windows-1252", () => {
    expect(decodeText(Buffer.from("\uFEFFa,b", "utf8")).text).toBe("a,b");
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("a,b", "utf16le")])).text).toBe("a,b");
    expect(decodeText(Buffer.from("a,b,c\r\n1,2,3", "utf16le")).text).toBe("a,b,c\r\n1,2,3");
    expect(decodeText(Buffer.from([0x52, 0xe9, 0x6e, 0x61])).text).toBe("Réna");
    expect(decodeText(Buffer.from("முருகன்", "utf8")).text).toBe("முருகன்");
  });
  it("chooses the delimiter and respects quotes", () => {
    expect(detectDelimiter("a;b;c\n1;2;3\n4;5;6")).toBe(";");
    expect(detectDelimiter("        1\t2026-12-02 09:00:00\t1\n       12\t2026-12-02 09:01:00\t1")).toBe("\t");
    expect(parseDelimited('1,"Kumar, R",2\n2,"say ""hi""",3\n', ",")).toEqual([["1", "Kumar, R", "2"], ["2", 'say "hi"', "3"]]);
    expect(parseDelimited('1,"two\nlines",3', ",")).toEqual([["1", "two\nlines", "3"]]);
  });
});

describe("eSSL eTimeTrackLite (Access) profile", () => {
  it("reads every punch, machine and allow-listed person", async () => {
    const r = await parseFile(s.file("essl-etimetracklite.mdb"), "essl.mdb");
    const e = s.expected.essl;
    expect(r.profile).toBe("essl");
    expect(r.punches.length).toBe(e.rawRows);
    expect(unique(r.punches)).toBe(e.uniquePunches);
    expect(r.rejectedCount).toBe(0);
    expect([...new Set(r.punches.map((p) => Number(p.machineKey)))].sort((a, b) => a - b)).toEqual(e.devicesWithPunches);
    const m = new Map(r.machines.map((x) => [x.key, x]));
    expect(m.get("14")?.serial).toBe("CGXK204860131");
    expect(m.get("15")?.serial).toBeNull(); // serial "0": the user must choose
    expect(m.get("1")?.serial).toBeNull();
    expect(r.people.length).toBe(e.employees);
    expect(r.people.filter((p) => p.deviceCode === "99").length).toBe(2);
    expect(r.people.find((p) => p.deviceCode === "38")?.status).toBe("left");
    expect(r.people.find((p) => p.deviceCode === "40")?.joinedOn).toBe("2026-11-20");
    const first = r.punches.reduce((a, b) => (a.at < b.at ? a : b)).at;
    expect(first).toBe(e.firstPunch);
  });
  it("never reads templates, ID numbers or passwords", async () => {
    const r = await parseFile(s.file("essl-etimetracklite.mdb"), "essl.mdb");
    expect(r.tablesRead).not.toContain("EmployeesBio");
    // AttendanceLogs feeds only the comparison report: every punch still comes from the DeviceLogs tables
    expect(r.punches.length).toBe(s.expected.essl.rawRows);
    expect(Object.keys(r.vendorDays![0]!).sort()).toEqual(["day", "deviceCode", "firstIn", "lastOut", "status"]);
    expect(r.vendorDays!.some((d) => d.firstIn?.startsWith("1900") || d.lastOut?.startsWith("1900"))).toBe(false);
    const text = JSON.stringify(r);
    expect(text).not.toContain("FAKE-AADHAAR");
    expect(text).not.toContain("FAKEPW");
    expect(text).not.toContain("FAKE-PHONE");
    expect(text).not.toContain("FAKE-FINGERPRINT");
    expect(text).not.toContain("FAKEKEY");
    expect(Object.keys(r.people[0]!).sort()).toEqual(["code", "department", "deviceCode", "joinedOn", "key", "leftOn", "name", "status"]);
  });
  it("needs the client's password for a password-protected file and never bypasses it", async () => {
    const f = s.file("essl-password.mdb");
    expect(await code(parseFile(f, "p.mdb"))).toBe("password_needed");
    expect(await code(parseFile(f, "p.mdb", { password: "wrong-one" }))).toBe("password_wrong");
    const r = await parseFile(f, "p.mdb", { password: s.expected.password.password });
    expect(r.punches.length).toBe(s.expected.password.punchRows);
  });
});

describe("ZKTeco att2000 (Access) profile", () => {
  it("joins CHECKINOUT to USERINFO and uses Badgenumber", async () => {
    const r = await parseFile(s.file("zkteco-att2000.mdb"), "att2000.mdb");
    expect(r.profile).toBe("zkteco");
    expect(r.punches.length).toBe(s.expected.zk.punches);
    expect(r.machines.find((m) => m.punches > 0)?.serial).toBe(s.expected.zk.serial);
    expect(new Set(r.punches.map((p) => p.direction))).toEqual(new Set(["I", "O"]));
    expect(new Set(r.punches.map((p) => p.enrolled)).size).toBeLessThanOrEqual(12);
    expect(JSON.stringify(r)).not.toContain("FAKE-SSN");
    expect(r.tablesRead).not.toContain("TEMPLATE");
  });
});

describe("tabular files with column matching", () => {
  it("eSSL CSV export: suggests the right columns, rejects the two broken lines with reasons", async () => {
    const i = tabular(await inspectFile(s.file("essl-export.csv"), "export.csv"));
    expect(i.columns).toEqual(["Sr No", "Employee Code", "Employee Name", "User Id", "Log Date", "Direction"]);
    expect(i.suggested).toMatchObject({ hasHeader: true, enrolled: 3, datetime: 4, code: 1, name: 2, direction: 5, dateOrder: "DMY" });
    const r = await parseFile(s.file("essl-export.csv"), "export.csv", { mapping: i.suggested });
    expect(r.punches.length).toBe(s.expected.csv.dataRows);
    expect(r.rejectedCount).toBe(2);
    expect(r.rejected.map((x) => x.reason).sort()).toEqual(["date_invalid", "enrolled_missing"]);
    expect(r.people.find((p) => p.deviceCode === "1")?.code).toBe("EMP101");
  });
  it("ZKTeco attlog.dat without a header", async () => {
    const i = tabular(await inspectFile(s.file("zk-attlog.dat"), "1_attlog.dat"));
    expect(i.hasHeader).toBe(false);
    expect(i.suggested).toMatchObject({ enrolled: 0, datetime: 1, dateOrder: "YMD" });
    const r = await parseFile(s.file("zk-attlog.dat"), "1_attlog.dat", { mapping: i.suggested });
    expect(r.punches.length).toBe(s.expected.dat.rows);
    expect(r.rejectedCount).toBe(0);
  });
  it("Excel with real date cells and text time cells", async () => {
    const i = tabular(await inspectFile(s.file("punches.xlsx"), "punches.xlsx"));
    expect(i.containers.map((c) => c.name)).toEqual(["Punches"]);
    expect(i.suggested).toMatchObject({ enrolled: 0, name: 1, date: 2, time: 3 });
    expect(i.sample[0]![2]).toMatch(/^2026-11-2\d$/); // date cell, wall clock, no time-zone shift
    const r = await parseFile(s.file("punches.xlsx"), "punches.xlsx", { mapping: i.suggested });
    expect(r.punches.length).toBe(s.expected.xlsx.rows);
    expect(r.rejectedCount).toBe(0);
  });
  it("refuses an incomplete column match", async () => {
    const bad: Mapping = { hasHeader: true, enrolled: 3, datetime: null, date: null, time: null, code: null, name: null, machine: null, direction: null, dateOrder: "DMY" };
    expect(await code(parseFile(s.file("essl-export.csv"), "export.csv", { mapping: bad }))).toBe("mapping_invalid");
    expect(await code(parseFile(s.file("essl-export.csv"), "export.csv", { mapping: { ...bad, datetime: 3 } }))).toBe("mapping_invalid");
  });
  it("an Access table without a profile can be matched by hand; template tables are never offered", async () => {
    const i = tabular(await inspectFile(s.file("zkteco-att2000.mdb"), "att2000.mdb", { container: "CHECKINOUT" }));
    expect(i.containers.map((c) => c.name)).not.toContain("TEMPLATE");
    expect(i.columns).toEqual(["USERID", "CHECKTIME", "CHECKTYPE", "VERIFYCODE", "SENSORID"]);
    expect(await code(inspectFile(s.file("zkteco-att2000.mdb"), "att2000.mdb", { container: "TEMPLATE" }))).toBe("table_not_found");
    const r = await parseFile(s.file("zkteco-att2000.mdb"), "att2000.mdb", { container: "CHECKINOUT", mapping: { ...i.suggested, enrolled: 0, datetime: 1, date: null, time: null } });
    expect(r.punches.length).toBe(s.expected.zk.punches);
  });
});

describe("isolated parsing", () => {
  it("gives the same result in a worker", async () => {
    const r = await parseIsolated(s.file("essl-etimetracklite.mdb"), "essl.mdb");
    expect(r.punches.length).toBe(s.expected.essl.rawRows);
    const i = await inspectIsolated(s.file("essl-etimetracklite.mdb"), "essl.mdb");
    expect(i.profile).toBe("essl");
  });
  it("stops a parse that runs too long or uses too much memory, and reports it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tims-big-"));
    const big = join(dir, "big.csv");
    const lines = ["User Id,Log Date"];
    for (let i = 0; i < 400_000; i++) lines.push(`${i % 900},${String((i % 28) + 1).padStart(2, "0")}-11-2026 ${String(i % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00`);
    writeFileSync(big, lines.join("\n"));
    const i = tabular(await inspectFile(big, "big.csv"));
    expect(await code(parseIsolated(big, "big.csv", { mapping: i.suggested }, { timeoutMs: 1, maxMemoryMb: 512 }))).toBe("parse_timeout");
    expect(["parse_memory", "parse_failed"]).toContain(await code(parseIsolated(big, "big.csv", { mapping: i.suggested }, { timeoutMs: 60_000, maxMemoryMb: 8 })));
    const ok = await parseIsolated(big, "big.csv", { mapping: i.suggested });
    expect(ok.punches.length).toBe(400_000);
  });
});

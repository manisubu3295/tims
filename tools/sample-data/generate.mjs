// Invented sample data with the same faults as the real eSSL file (see docs/SPEC.md "What the real eSSL file showed").
// No real names, codes or punches. Deterministic (seeded), so tests can rely on exact counts.
//   node tools/sample-data/generate.mjs <outDir>
// Writes: essl-etimetracklite.mdb, zkteco-att2000.mdb, essl-export.csv, zk-attlog.dat, punches.xlsx, cells.xlsx, cells-1904.xlsx, expected.json
import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeXlsx } from "./xlsx-writer.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(process.argv[2] ?? join(here, "out"));
mkdirSync(outDir, { recursive: true });

// ---------- seeded random ----------
let seed = 20261104;
const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const between = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pad = (n, w = 2) => String(n).padStart(w, "0");
// wall-clock values are handled as UTC fields throughout, never converted
const fmt = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
const at = (y, m, d, h = 0, mi = 0, s = 0) => new Date(Date.UTC(y, m - 1, d, h, mi, s));
const addSec = (d, s) => new Date(d.getTime() + s * 1000);

// ---------- people (invented) ----------
const FIRST = ["Arun", "Kavya", "Murugan", "Selvi", "Ravi", "Meena", "Karthik", "Divya", "Senthil", "Anitha", "Vignesh", "Priya",
  "Bala", "Revathi", "Ganesh", "Lakshmi", "Saravanan", "Deepa", "Mani", "Nithya", "Prakash", "Uma", "Siva", "Gowri", "Raja",
  "Malathi", "Vijay", "Sangeetha", "Kumar", "Jothi", "Dinesh", "Kala", "Hari", "Sudha", "Mohan", "Bhavani", "Suresh", "Indira", "Babu", "Amudha"];
const employees = [];
for (let i = 1; i <= 40; i++) {
  const noName = i % 7 === 0; // fault: code instead of a name
  employees.push({
    id: i, code: `EMP${100 + i}`, deviceCode: String(i),
    name: noName ? `EMP${100 + i}` : `${FIRST[i - 1]} Test`,
    status: i === 38 || i === 39 ? "Resigned" : "Working", // fault: resigned but still punching
    doj: i === 40 ? "2026-11-20 00:00:00" : "2024-06-01 00:00:00",
    dor: i === 38 || i === 39 ? "2026-10-31 00:00:00" : null,
    night: i >= 31 && i <= 34,
  });
}
// fault: unused records sharing one device code (nobody punches with it)
employees.push({ id: 41, code: "EMP141", deviceCode: "99", name: "EMP141", status: "Working", doj: "2025-01-01 00:00:00", dor: null });
employees.push({ id: 42, code: "EMP142", deviceCode: "99", name: "EMP142", status: "Working", doj: "2025-01-01 00:00:00", dor: null });

const devices = [
  { id: 1, name: "Old gate", serial: null }, { id: 2, name: "Canteen", serial: null },
  { id: 14, name: "Main gate", serial: "CGXK204860131" }, { id: 15, name: "Store", serial: "0" },
  { id: 16, name: "Factory", serial: "CGXK204860177" },
];

// ---------- punches 3 Nov .. 3 Dec 2026 ----------
const punches = []; // { device, user, at: Date, download: Date }
function punch(device, user, when) {
  // late delivery: most within 2 days, 14% 8-15 days late
  const late = rnd() < 0.14 ? between(8 * 24, 15 * 24 - 1) : between(1, 48);
  punches.push({ device, user, at: when, download: addSec(when, late * 3600 + between(0, 3599)) });
  if (rnd() < 0.8) punches.push({ device, user, at: addSec(when, between(5, 110)), download: addSec(when, late * 3600 + 120) }); // fault: repeat within 2 min
}
for (let day = at(2026, 11, 3); day <= at(2026, 12, 3); day = addSec(day, 86400)) {
  if (day.getUTCDay() === 0) continue; // Sunday weekly off
  for (const e of employees.slice(0, 40)) {
    if (e.id === 40 && day < at(2026, 11, 20)) continue; // joined mid-month
    if (rnd() < 0.08) continue; // absent
    const dev = e.id <= 20 ? 14 : 16;
    const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate();
    const single = rnd() < 0.25; // fault: one punch only
    if (e.night) {
      punch(dev, e.deviceCode, at(y, m, d, 21, between(40, 59), between(0, 59)));
      if (!single) punch(dev, e.deviceCode, addSec(at(y, m, d, 6, between(0, 25), between(0, 59)), 86400));
    } else {
      punch(dev, e.deviceCode, at(y, m, d, between(8, 9) === 8 ? 8 : 9, between(0, 25), between(0, 59)));
      if (!single) punch(rnd() < 0.05 ? (dev === 14 ? 16 : 14) : dev, e.deviceCode, at(y, m, d, between(17, 18), between(30, 59), between(0, 59)));
    }
  }
}
// an enrolled number with no employee record (goes to the unmatched queue)
for (const d of [5, 6, 9]) punch(16, "77", at(2026, 11, d, 9, 3, 0));
// fault: identical duplicate row (same device, user, second) delivered twice
punches.push({ ...punches[10] });

// eSSL stores punches in DeviceLogs_{M}_{yyyy} by log month; ids follow download order (not time order)
const byTable = new Map();
for (const p of [...punches].sort((a, b) => a.download - b.download)) {
  const t = `DeviceLogs_${p.at.getUTCMonth() + 1}_${p.at.getUTCFullYear()}`;
  if (!byTable.has(t)) byTable.set(t, []);
  byTable.get(t).push(p);
}

// ---------- eSSL's own day results for 3 Nov: right for most people, wrong for three ----------
const compare = [];
const attendance = employees.slice(0, 40).flatMap((e) => {
  const times = punches.filter((p) => p.user === e.deviceCode && fmt(p.at).startsWith("2026-11-03")).map((p) => p.at).sort((a, b) => a - b);
  const kept = []; for (const t of times) if (!kept.length || t - kept.at(-1) > 120_000) kept.push(t);
  const none = "1900-01-01 00:00:00", fault = kept.length ? ["empty", "no row", "wrong time"][compare.length] : undefined;
  if (fault) compare.push({ code: e.code, difference: fault === "wrong time" ? "times_differ" : "vendor_empty" });
  if (fault === "no row") return [];
  if (fault === "empty" || !kept.length) return [["2026-11-03 00:00:00", e.id, none, none, "Absent"]];
  return [["2026-11-03 00:00:00", e.id, fmt(fault ? addSec(kept[0], 600) : kept[0]), kept.length > 1 ? fmt(kept.at(-1)) : none, "Present"]];
});

const fakeBlob = Buffer.from("FAKE-FINGERPRINT-TEMPLATE-DO-NOT-IMPORT").toString("base64");
const esslSpec = {
  tables: [
    { name: "Employees", columns: [
      { name: "EmployeeId", type: "LONG" }, { name: "EmployeeName", type: "TEXT(100)" }, { name: "EmployeeCode", type: "TEXT(50)" },
      { name: "EmployeeCodeInDevice", type: "TEXT(50)" }, { name: "Status", type: "TEXT(20)" }, { name: "DepartmentId", type: "LONG" },
      { name: "DOJ", type: "DATETIME" }, { name: "DOR", type: "DATETIME" }, { name: "AadhaarNumber", type: "TEXT(20)" },
      { name: "EmployeeDevicePassword", type: "TEXT(20)" }, { name: "ContactNo", type: "TEXT(20)" }],
      rows: employees.map((e) => [e.id, e.name, e.code, e.deviceCode, e.status, 1, e.doj, e.dor, "FAKE-AADHAAR-0000", "FAKEPW", "FAKE-PHONE"]) },
    { name: "EmployeesBio", columns: [{ name: "EmployeeBioId", type: "LONG" }, { name: "EmployeeId", type: "LONG" }, { name: "BioData", type: "LONGBINARY" }],
      rows: [[1, 1, fakeBlob], [2, 2, fakeBlob]] },
    { name: "Departments", columns: [{ name: "DepartmentId", type: "LONG" }, { name: "DepartmentFName", type: "TEXT(100)" }], rows: [[1, "Production"]] },
    { name: "Devices", columns: [{ name: "DeviceId", type: "LONG" }, { name: "DeviceFName", type: "TEXT(100)" }, { name: "SerialNumber", type: "TEXT(50)" },
      { name: "DeviceType", type: "TEXT(20)" }, { name: "Timezone", type: "LONG" }, { name: "CommKey", type: "TEXT(20)" }],
      rows: devices.map((d) => [d.id, d.name, d.serial, d.id === 2 ? "Canteen" : "Attendance", 330, "FAKEKEY"]) },
    { name: "DeviceLogs", columns: logColumns(), rows: [] }, // plain table is empty, as in the real file
    ...[...byTable].map(([name, rows]) => ({ name, columns: logColumns(),
      rows: rows.map((p, i) => [i + 1, fmt(p.download), p.device, p.user, fmt(p.at), "", "", "in"]) })),
    { name: "AttendanceLogs", columns: [{ name: "AttendanceDate", type: "DATETIME" }, { name: "EmployeeId", type: "LONG" },
      { name: "InTime", type: "TEXT(30)" }, { name: "OutTime", type: "TEXT(30)" }, { name: "Status", type: "TEXT(20)" }],
      rows: attendance },
  ],
};
function logColumns() {
  return [{ name: "DeviceLogId", type: "LONG" }, { name: "DownloadDate", type: "DATETIME" }, { name: "DeviceId", type: "LONG" },
    { name: "UserId", type: "TEXT(50)" }, { name: "LogDate", type: "DATETIME" }, { name: "Direction", type: "TEXT(10)" },
    { name: "AttDirection", type: "TEXT(10)" }, { name: "C1", type: "TEXT(10)" }];
}

// ---------- ZKTeco att2000.mdb (different source: enrolled numbers 1..12 overlap eSSL numbers on purpose) ----------
const zkUsers = Array.from({ length: 12 }, (_, i) => ({ userId: 500 + i, badge: String(i + 1), name: i === 3 ? "" : `ZK Person ${i + 1}` }));
const zkPunches = [];
for (let d = 2; d <= 14; d++) for (const u of zkUsers) {
  if (rnd() < 0.1) continue;
  zkPunches.push([u.userId, fmt(at(2026, 12, d, 9, between(0, 20), between(0, 59))), "I", 1, "1"]);
  zkPunches.push([u.userId, fmt(at(2026, 12, d, 18, between(0, 20), between(0, 59))), "O", 1, "1"]);
}
const zkSpec = { tables: [
  { name: "USERINFO", columns: [{ name: "USERID", type: "LONG" }, { name: "Badgenumber", type: "TEXT(24)" }, { name: "Name", type: "TEXT(40)" },
    { name: "SSN", type: "TEXT(20)" }], rows: zkUsers.map((u) => [u.userId, u.badge, u.name, "FAKE-SSN"]) },
  { name: "CHECKINOUT", columns: [{ name: "USERID", type: "LONG" }, { name: "CHECKTIME", type: "DATETIME" }, { name: "CHECKTYPE", type: "TEXT(1)" },
    { name: "VERIFYCODE", type: "LONG" }, { name: "SENSORID", type: "TEXT(5)" }], rows: zkPunches },
  { name: "Machines", columns: [{ name: "ID", type: "LONG" }, { name: "MachineAlias", type: "TEXT(20)" }, { name: "MachineNumber", type: "LONG" },
    { name: "sn", type: "TEXT(20)" }], rows: [[1, "Branch door", 1, "ZKBR77310044"]] },
  { name: "TEMPLATE", columns: [{ name: "TEMPLATEID", type: "LONG" }, { name: "USERID", type: "LONG" }, { name: "TEMPLATE", type: "LONGBINARY" }], rows: [[1, 500, fakeBlob]] },
] };

function makeMdb(spec, file, password = "") {
  const specFile = join(outDir, `${file}.spec.json`);
  writeFileSync(specFile, JSON.stringify(spec));
  const ps32 = join(process.env.SystemRoot ?? "C:\\Windows", "SysWOW64", "WindowsPowerShell", "v1.0", "powershell.exe");
  execFileSync(ps32, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(here, "make-mdb.ps1"), "-Spec", specFile, "-Out", join(outDir, file), ...(password ? ["-Password", password] : [])], { stdio: "pipe" });
  rmSync(specFile);
}

// ---------- text exports ----------
// eSSL report export as CSV: device 14 only, 20-30 Nov (overlaps the .mdb: same punches by a second route)
const csvRows = punches.filter((p) => p.device === 14 && p.at >= at(2026, 11, 20) && p.at < at(2026, 12, 1)).sort((a, b) => a.at - b.at);
const dmy = (d) => `${pad(d.getUTCDate())}-${pad(d.getUTCMonth() + 1)}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
const empByDevice = new Map(employees.slice(0, 40).map((e) => [e.deviceCode, e]));
const csv = ["Sr No,Employee Code,Employee Name,User Id,Log Date,Direction"]
  .concat(csvRows.map((p, i) => { const e = empByDevice.get(p.user); return `${i + 1},${e?.code ?? ""},"${e?.name ?? ""}",${p.user},${dmy(p.at)},`; }));
// plus a few broken lines that must be rejected with a reason, not guessed
csv.push(`${csvRows.length + 1},EMP101,"Arun Test",1,31-11-2026 09:00:00,`); // impossible date
csv.push(`${csvRows.length + 2},EMP101,"Arun Test",,25-11-2026 09:00:00,`);  // missing user id
writeFileSync(join(outDir, "essl-export.csv"), "\uFEFF" + csv.join("\r\n") + "\r\n");

// ZKTeco attlog.dat: tab separated, enrolled number right-aligned
const dat = zkPunches.map(([uid, t]) => `${String(zkUsers.find((u) => u.userId === uid).badge).padStart(9)}\t${t}\t1\t0\t1\t0`);
writeFileSync(join(outDir, "zk-attlog.dat"), dat.join("\r\n") + "\r\n");

// Excel: separate date (real Excel date cell, dd/mm/yyyy) and time (text) columns
const xlsxRows = punches.filter((p) => p.device === 16 && p.at >= at(2026, 11, 24) && p.at < at(2026, 11, 29)).sort((a, b) => a.at - b.at);
writeFileSync(join(outDir, "punches.xlsx"), writeXlsx([{ name: "Punches", rows: [["Card No", "Name", "Date", "Time"],
  ...xlsxRows.map((p) => [Number(p.user), empByDevice.get(p.user)?.name ?? "", { date: at(p.at.getUTCFullYear(), p.at.getUTCMonth() + 1, p.at.getUTCDate()), fmt: "dd/mm/yyyy" },
    `${pad(p.at.getUTCHours())}:${pad(p.at.getUTCMinutes())}:${pad(p.at.getUTCSeconds())}`])] }]));

// Excel with every cell form the reader must handle (1900 and 1904 date systems)
for (const date1904 of [false, true]) {
  const d = (y, m, dd, h = 0, mi = 0, s = 0) => new Date(Date.UTC(y, m - 1, dd, h, mi, s));
  writeFileSync(join(outDir, date1904 ? "cells-1904.xlsx" : "cells.xlsx"), writeXlsx([
    { name: "Empty first", rows: [] },
    { name: "Data", rows: [
      ["Card No", { rich: ["Na", "me"] }, "When", null, "Tamil"],
      [7, "Selvi & <Co> \"x\"", { date: d(2026, 11, 24, 8, 10, 6), fmt: "dd/mm/yyyy hh:mm:ss" }, null, "செல்வி"],
      [0.1, true, { date: d(2026, 11, 24), fmt: "d-mmm-yy" }],
      [{ formula: "A2*2", result: 14 }, { formula: "B2&\"!\"", result: "Selvi!" }, { time: "18:37:00", fmt: "h:mm AM/PM" }],
      [12345678901, { inline: "  inline text  " }, { date: d(2026, 2, 28, 23, 59, 59), fmt: "[$-409]yyyy-mm-dd hh:mm:ss;@" }],
      [{ number: 3.5, fmt: '0.00" hrs"' }, { error: "#N/A" }, { date: d(2026, 12, 1), fmt: 22 }],
      [{ time: "08:05:00" }, "_x000D_ kept", { date: d(2026, 12, 1, 9, 0, 0), fmt: "[Red]dd/mm/yy hh:mm" }],
    ] },
  ], { date1904 }));
}

makeMdb(esslSpec, "essl-etimetracklite.mdb");
makeMdb(zkSpec, "zkteco-att2000.mdb");
// password-protected copy (invented password; the real product only uses passwords the client supplies)
const small = { tables: esslSpec.tables.filter((t) => ["Employees", "Devices", "DeviceLogs_11_2026"].includes(t.name))
  .map((t) => (t.name.startsWith("DeviceLogs") ? { ...t, rows: t.rows.slice(0, 25) } : t)) };
makeMdb(small, "essl-password.mdb", "sample-pass-42");

// ---------- expected values for tests ----------
const key = (p) => `${p.device}|${p.user}|${fmt(p.at)}`;
const uniq = (list) => new Set(list.map(key)).size;
const esslUnique = uniq(punches);
const expected = {
  essl: {
    rawRows: punches.length, uniquePunches: esslUnique, tables: [...byTable.keys()],
    devicesWithPunches: [...new Set(punches.map((p) => p.device))].sort(),
    employees: employees.length, duplicateDeviceCodes: ["99"], resignedPunching: ["38", "39"], unmatchedUsers: ["77"], compare,
    firstPunch: fmt(punches.reduce((a, b) => (a.at < b.at ? a : b)).at), lastPunch: fmt(punches.reduce((a, b) => (a.at > b.at ? a : b)).at),
  },
  csv: { dataRows: csvRows.length, badRows: 2, uniquePunches: uniq(csvRows), machineSerial: "CGXK204860131" },
  xlsx: { rows: xlsxRows.length, uniquePunches: uniq(xlsxRows) },
  zk: { users: zkUsers.length, punches: zkPunches.length, serial: "ZKBR77310044" },
  dat: { rows: dat.length },
  password: { file: "essl-password.mdb", password: "sample-pass-42", punchRows: 25 },
};
writeFileSync(join(outDir, "expected.json"), JSON.stringify(expected, null, 2));
console.log(JSON.stringify(expected, null, 2));

// Phase 0, test 2: read a real eSSL eTimeTrackLite Access file safely and build first/last punch per employee day.
// Usage: node t2-mdb/read-mdb.mjs <file.mdb> [--vendor vendor-report.csv]
//   Writes results/our-daily.csv (git-ignored). Prints counts only: no names or personal data.
// Vendor CSV (optional) columns: EmployeeCode,Date(yyyy-mm-dd),InTime(HH:mm),OutTime(HH:mm)
import MDBReader from "mdb-reader";
import { copyFileSync, readFileSync, rmSync, mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { accessDateToWallClock } from "./wallclock.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const [src, ...rest] = process.argv.slice(2);
const vendorCsv = rest[rest.indexOf("--vendor") + 1] && rest.includes("--vendor") ? rest[rest.indexOf("--vendor") + 1] : null;
if (!src) { console.error("usage: read-mdb.mjs <file.mdb> [--vendor report.csv]"); process.exit(2); }

// 1. copy, read the copy, delete the copy (never open the vendor's live file)
const tmp = mkdtempSync(join(tmpdir(), "tims-mdb-"));
const copy = join(tmp, "copy.mdb");
const t0 = performance.now();
copyFileSync(src, copy);
let reader;
try { reader = new MDBReader(readFileSync(copy)); }
finally { rmSync(tmp, { recursive: true, force: true }); }

// 2. allow-list only; never read Employees beyond these columns
const names = reader.getTableNames();
const logTables = names.filter((n) => /^DeviceLogs_\d{1,2}_\d{4}$/.test(n));
const EMP_COLS = ["EmployeeId", "EmployeeCode", "EmployeeCodeInDevice", "Status", "DepartmentId", "DOJ", "DOR"];
const empCols = reader.getTable("Employees").getColumnNames();
for (const c of EMP_COLS) if (!empCols.includes(c)) throw new Error(`Employees.${c} not in file; check profile`);
const employees = reader.getTable("Employees").getData({ columns: EMP_COLS });

// 3. punches, keyed by (table, DeviceLogId) for the source and by (device, user, wall clock) for de-duplication
const punches = [];
for (const t of logTables) {
  for (const r of reader.getTable(t).getData({ columns: ["DeviceLogId", "DeviceId", "UserId", "LogDate"] })) {
    punches.push({ table: t, id: r.DeviceLogId, device: r.DeviceId, user: String(r.UserId).trim(), at: accessDateToWallClock(r.LogDate) });
  }
}
const readMs = performance.now() - t0;
const uniq = new Map();
for (const p of punches) uniq.set(`${p.device}|${p.user}|${p.at}`, p);

// 4. match employee by device code, only when exactly one record fits
const byCode = new Map();
for (const e of employees) {
  const k = String(e.EmployeeCodeInDevice ?? "").trim();
  if (!byCode.has(k)) byCode.set(k, []);
  byCode.get(k).push(e);
}
const dupCodes = [...byCode].filter(([k, v]) => k && v.length > 1).length;

// 5. first/last per employee calendar day (day-change and shift logic come in phase 3)
const days = new Map();
let unmatched = 0, resignedPunching = new Set();
for (const p of uniq.values()) {
  const m = byCode.get(p.user) ?? [];
  if (m.length !== 1) { unmatched++; continue; }
  const e = m[0];
  if (String(e.Status).toLowerCase() === "resigned") resignedPunching.add(e.EmployeeId);
  const key = `${e.EmployeeId}|${p.at.slice(0, 10)}`;
  const d = days.get(key) ?? { emp: e.EmployeeId, code: e.EmployeeCode, date: p.at.slice(0, 10), first: p.at, last: p.at, n: 0 };
  if (p.at < d.first) d.first = p.at;
  if (p.at > d.last) d.last = p.at;
  d.n++;
  days.set(key, d);
}
const single = [...days.values()].filter((d) => d.n === 1).length;
// single punch after ignoring repeats within 2 minutes (pairing view, phase 3 rule)
const perDay = new Map();
for (const p of uniq.values()) {
  const m = byCode.get(p.user) ?? []; if (m.length !== 1) continue;
  const k = `${m[0].EmployeeId}|${p.at.slice(0, 10)}`;
  (perDay.get(k) ?? perDay.set(k, []).get(k)).push(Date.parse(p.at.replace(" ", "T") + "Z"));
}
let singleAfterGap = 0;
for (const ts of perDay.values()) { ts.sort((a, b) => a - b); if (ts.at(-1) - ts[0] <= 120000) singleAfterGap++; }

mkdirSync(join(here, "..", "results"), { recursive: true });
const out = ["EmployeeId,EmployeeCode,Date,First,Last,Punches"];
for (const d of [...days.values()].sort((a, b) => a.emp - b.emp || a.date.localeCompare(b.date)))
  out.push([d.emp, d.code, d.date, d.first.slice(11, 16), d.last.slice(11, 16), d.n].join(","));
writeFileSync(join(here, "..", "results", "our-daily.csv"), out.join("\n"));

// 6. comparison with eSSL AttendanceLogs (expected to be incomplete; spec says do not trust it)
const att = reader.getTable("AttendanceLogs").getData({ columns: ["AttendanceDate", "EmployeeId", "InTime", "OutTime", "Status"] });
const attByKey = new Map(att.map((a) => [`${a.EmployeeId}|${accessDateToWallClock(a.AttendanceDate)?.slice(0, 10)}`, a]));
let attMissing = 0, attNoTimes = 0, attTimesDiffer = 0;
for (const [k, d] of days) {
  const a = attByKey.get(k);
  if (!a) { attMissing++; continue; }
  // eSSL stores these as text "yyyy-mm-dd HH:MM:SS"; "1900-01-01 ..." means empty
  const txt = (v) => (v instanceof Date ? accessDateToWallClock(v) : String(v ?? ""));
  const inS = txt(a.InTime), outS = txt(a.OutTime);
  if (!inS || inS.startsWith("1900-01-01")) { attNoTimes++; continue; }
  const inT = inS.slice(11, 16), outT = outS.startsWith("1900-01-01") ? null : outS.slice(11, 16);
  if (inT !== d.first.slice(11, 16) || (d.n > 1 && outT !== d.last.slice(11, 16))) attTimesDiffer++;
}

const report = {
  file: { tables: names.length, punchTables: logTables, readMs: Math.round(readMs) },
  punches: { raw: punches.length, uniqueByMachineUserTime: uniq.size, unmatched, duplicateDeviceCodes: dupCodes },
  employees: { total: employees.length, resignedStillPunching: resignedPunching.size },
  employeeDays: { withPunches: days.size, singlePunchOnly: single, singlePct: +(100 * single / days.size).toFixed(1),
    singleAfter2MinRepeats: singleAfterGap, singleAfter2MinPct: +(100 * singleAfterGap / days.size).toFixed(1) },
  vsAttendanceLogs: { daysMissingThere: attMissing, daysWithNoTimesThere: attNoTimes,
    daysShowingNothingTotal: attMissing + attNoTimes, daysWithDifferentTimes: attTimesDiffer },
};

// 7. optional: compare with the vendor's own report, exported by the user
if (vendorCsv) {
  const lines = readFileSync(vendorCsv, "utf8").trim().split(/\r?\n/).slice(1);
  const ours = new Map([...days.values()].map((d) => [`${String(d.code).trim()}|${d.date}`, d]));
  let same = 0, diff = 0, missingOurs = 0; const examples = [];
  for (const l of lines) {
    const [code, date, inT, outT] = l.split(",").map((s) => s.trim());
    const d = ours.get(`${code}|${date}`);
    if (!d) { if (inT) { missingOurs++; examples.push(`missing ${date}`); } continue; }
    if (d.first.slice(11, 16) === inT && (!outT || d.last.slice(11, 16) === outT)) same++;
    else { diff++; if (examples.length < 10) examples.push(`${date}: ours ${d.first.slice(11, 16)}-${d.last.slice(11, 16)} vendor ${inT}-${outT}`); }
  }
  report.vsVendorReport = { rows: lines.length, same, diff, missingOurs, examples };
}
console.log(JSON.stringify(report, null, 2));

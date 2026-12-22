import type { Container, ParsedPerson, ParseResult, Profile, TableMark, Tabular, VendorDay } from "./types";
import { ConnectorError } from "./types";
import { Collector, normaliseEnrolled } from "./mapping";
import { dateToDay, dateToWallClock, isRealDate, YEAR_MIN, currentMaxYear } from "./wallclock";

type MDBReaderT = import("mdb-reader").default;
type TableT = ReturnType<MDBReaderT["getTable"]>;

/** mdb-reader is an ES module; load it with import() from this CommonJS package. */
async function loadReader(): Promise<new (buf: Buffer, o?: { password?: string }) => MDBReaderT> {
  const mod = await import("mdb-reader");
  return mod.default as unknown as new (buf: Buffer, o?: { password?: string }) => MDBReaderT;
}

/** Opens a copy of the file read-only (mdb-reader never writes). A password is used only if the client supplies it. */
export async function openAccess(buf: Buffer, password?: string): Promise<MDBReaderT> {
  const Reader = await loadReader();
  let r: MDBReaderT;
  try { r = new Reader(buf, password ? { password } : undefined); }
  catch (e) { throw classify(e, password); }
  try { r.getTableNames(); }
  catch (e) { throw classify(e, password); }
  // A Jet 4 database password does not encrypt the data, so the file opens without it. Reading it anyway
  // would bypass the client's password: require the password they set, compare it, and never show or log it.
  let stored: string | null = null;
  try { stored = r.getPassword(); } catch { stored = null; }
  if (stored) {
    if (!password) throw new ConnectorError("password_needed");
    if (password !== stored) throw new ConnectorError("password_wrong");
  }
  return r;
}

function classify(e: unknown, password?: string): ConnectorError {
  const msg = String((e as Error)?.message ?? e);
  if (/password|decrypt|encrypt/i.test(msg)) return new ConnectorError(password ? "password_wrong" : "password_needed");
  return new ConnectorError("file_damaged", { reason: msg.slice(0, 200) });
}

/** Case-insensitive lookup against the table's own column list. Names we were not given by the file are never used. */
function col(t: TableT, wanted: string, required = true): string | null {
  const found = t.getColumnNames().find((c) => c.toLowerCase() === wanted.toLowerCase()) ?? null;
  if (!found && required) throw new ConnectorError("profile_columns_missing", { table: t.name, column: wanted });
  return found;
}
function table(r: MDBReaderT, wanted: string, required = true): TableT | null {
  const name = r.getTableNames().find((n) => n.toLowerCase() === wanted.toLowerCase());
  if (!name) { if (required) throw new ConnectorError("profile_columns_missing", { table: wanted }); return null; }
  return r.getTable(name);
}
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v).trim() || null);

export const ESSL_LOG_TABLE = /^DeviceLogs_(\d{1,2})_(\d{4})$/i;

export function detectProfile(r: MDBReaderT): Profile | null {
  const names = r.getTableNames().map((n) => n.toLowerCase());
  if (names.includes("employees") && names.includes("devices") && r.getTableNames().some((n) => ESSL_LOG_TABLE.test(n))) return "essl";
  if (names.includes("checkinout") && names.includes("userinfo")) return "zkteco";
  return null;
}

/** Tables never offered for plain-table reading: they hold fingerprint/face templates or passwords. */
const BLOCKED_TABLES = /^(employeesbio|template|templatev10|fingervein|facetemp|bio|biotemplate|userinfo_bio|.*(template|bio|face|finger|photo).*)$/i;
const BLOCKED_TYPES = new Set(["binary", "ole", "complex"]);

export function listTables(r: MDBReaderT): Container[] {
  return r.getTableNames().filter((n) => !BLOCKED_TABLES.test(n)).map((n) => ({ name: n, rows: r.getTable(n).rowCount }));
}

function wall(v: unknown, c: Collector, row: number, maxYear: number): string | null {
  const w = dateToWallClock(v);
  if (!w) { c.reject(row, "date_missing"); return null; }
  const y = Number(w.slice(0, 4));
  if (y < YEAR_MIN || y > maxYear) { c.reject(row, "date_out_of_range", w); return null; }
  return w;
}

/**
 * eSSL eTimeTrackLite (Access). Checked against a real client file; see docs/SPEC.md.
 * Punches: DeviceLogs_{M}_{yyyy}. People: Employees, allow-listed columns only. Machines: Devices.
 */
export function readEssl(r: MDBReaderT, maxYear = currentMaxYear()): ParseResult {
  const c = new Collector();
  const tablesRead: string[] = [];

  const dev = table(r, "Devices")!;
  const dId = col(dev, "DeviceId")!, dName = col(dev, "DeviceFName", false), dSerial = col(dev, "SerialNumber", false);
  for (const d of dev.getData({ columns: [dId, dName, dSerial].filter((x): x is string => !!x) })) {
    c.machine(String(d[dId]), dName ? str(d[dName]) : null, dSerial ? str(d[dSerial]) : null);
  }
  tablesRead.push(dev.name);

  const depts = new Map<string, string>();
  const dep = table(r, "Departments", false);
  if (dep) {
    const id = col(dep, "DepartmentId", false), nm = col(dep, "DepartmentFName", false);
    if (id && nm) for (const d of dep.getData({ columns: [id, nm] })) { const n = str(d[nm]); if (n) depts.set(String(d[id]), n); }
    tablesRead.push(dep.name);
  }

  // Employees: allow-list only. Never AadhaarNumber, passwords, phone numbers or bio data.
  const emp = table(r, "Employees")!;
  const eId = col(emp, "EmployeeId")!, eCode = col(emp, "EmployeeCode")!, eDev = col(emp, "EmployeeCodeInDevice")!,
        eName = col(emp, "EmployeeName", false), eStatus = col(emp, "Status", false), eDept = col(emp, "DepartmentId", false),
        eDoj = col(emp, "DOJ", false), eDor = col(emp, "DOR", false);
  const people: ParsedPerson[] = [];
  for (const e of emp.getData({ columns: [eId, eCode, eDev, eName, eStatus, eDept, eDoj, eDor].filter((x): x is string => !!x) })) {
    const deviceCode = normaliseEnrolled(String(e[eDev] ?? ""));
    if (!deviceCode) continue;
    const status = eStatus ? str(e[eStatus]) : null;
    people.push({
      key: String(e[eId]), code: str(e[eCode]), deviceCode, name: eName ? str(e[eName]) : null,
      status: status ? (/resign|left|inactive|terminat|relie/i.test(status) ? "left" : "active") : null,
      department: eDept ? depts.get(String(e[eDept])) ?? null : null,
      joinedOn: eDoj ? dateToDay(e[eDoj]) : null, leftOn: eDor ? dateToDay(e[eDor]) : null,
    });
  }
  tablesRead.push(emp.name);

  const marks: Record<string, TableMark> = {};
  const logTables = r.getTableNames().filter((n) => ESSL_LOG_TABLE.test(n) || n.toLowerCase() === "devicelogs");
  for (const name of logTables) {
    const t = r.getTable(name);
    const mark = marks[name] = { rows: t.rowCount, max: 0 };
    if (!t.rowCount) continue;
    const cId = col(t, "DeviceLogId", false);
    const cDev = col(t, "DeviceId")!, cUser = col(t, "UserId")!, cDate = col(t, "LogDate")!, cDir = col(t, "Direction", false);
    let row = 0;
    for (const p of t.getData({ columns: [cId, cDev, cUser, cDate, cDir].filter((x): x is string => !!x) })) {
      row++; c.rowsRead++;
      const id = cId ? Number(p[cId]) || 0 : 0;
      if (id > mark.max) mark.max = id;
      const enrolled = normaliseEnrolled(String(p[cUser] ?? ""));
      if (!enrolled) { c.reject(row, "enrolled_missing"); continue; }
      const at = wall(p[cDate], c, row, maxYear);
      if (!at) continue;
      c.punch({ machineKey: String(p[cDev] ?? ""), enrolled, at, direction: cDir ? str(p[cDir]) : null, ...(id ? { ref: { table: name, id } } : {}) });
    }
    tablesRead.push(name);
  }
  const vendorDays = readVendorDays(r, people, tablesRead);
  return { ...c.result("access", "essl", people, tablesRead), vendorDays, marks };
}

/** eSSL writes these times as text; 1900-01-01 means "none". Anything that is not a plain date and time counts as none. */
function vendorTime(v: unknown): string | null {
  const s = v instanceof Date ? dateToWallClock(v) : str(v);
  const m = s ? /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?/.exec(s) : null;
  return m && Number(m[1]!.slice(0, 4)) >= YEAR_MIN && isRealDate(+m[1]!.slice(0, 4), +m[1]!.slice(5, 7), +m[1]!.slice(8)) && m[2]! < "24:00" && m[2]!.slice(3) < "60" ? `${m[1]} ${m[2]}${m[3] ?? ":00"}` : null;
}

/** AttendanceLogs: often incomplete, so it feeds only the comparison report. A missing table or column just means no comparison. */
function readVendorDays(r: MDBReaderT, people: ParsedPerson[], tablesRead: string[]): VendorDay[] {
  const t = table(r, "AttendanceLogs", false);
  if (!t || !t.rowCount) return [];
  const cDay = col(t, "AttendanceDate", false), cEmp = col(t, "EmployeeId", false), cIn = col(t, "InTime", false), cOut = col(t, "OutTime", false), cStatus = col(t, "Status", false);
  if (!cDay || !cEmp || !cIn || !cOut) return [];
  const uses = new Map<string, number>();
  for (const p of people) uses.set(p.deviceCode, (uses.get(p.deviceCode) ?? 0) + 1);
  const code = new Map(people.filter((p) => uses.get(p.deviceCode) === 1).map((p) => [p.key, p.deviceCode]));   // a shared number belongs to nobody for certain
  const out = new Map<string, VendorDay>();
  for (const x of t.getData({ columns: [cDay, cEmp, cIn, cOut, cStatus].filter((c): c is string => !!c) })) {
    const deviceCode = code.get(String(x[cEmp])), day = dateToDay(x[cDay]);
    if (deviceCode && day) out.set(`${deviceCode}|${day}`, { deviceCode, day, firstIn: vendorTime(x[cIn]), lastOut: vendorTime(x[cOut]), status: cStatus ? str(x[cStatus])?.slice(0, 40) ?? null : null });
  }
  tablesRead.push(t.name);
  return [...out.values()];
}

/** ZKTeco att2000.mdb. CHECKINOUT joined to USERINFO on USERID; the enrolled number is Badgenumber. Not yet checked on a real client file. */
export function readZk(r: MDBReaderT, maxYear = currentMaxYear()): ParseResult {
  const c = new Collector();
  const tablesRead: string[] = [];
  const machineByNumber = new Map<string, string>();
  const mt = table(r, "Machines", false);
  if (mt) {
    const id = col(mt, "ID", false), num = col(mt, "MachineNumber", false), alias = col(mt, "MachineAlias", false), sn = col(mt, "sn", false);
    if (num) for (const m of mt.getData({ columns: [id, num, alias, sn].filter((x): x is string => !!x) })) {
      const key = String(m[num]);
      machineByNumber.set(key, key);
      c.machine(key, alias ? str(m[alias]) : null, sn ? str(m[sn]) : null);
    }
    tablesRead.push(mt.name);
  }
  const ui = table(r, "USERINFO")!;
  const uId = col(ui, "USERID")!, uBadge = col(ui, "Badgenumber")!, uName = col(ui, "Name", false);
  const badgeOf = new Map<string, string>();
  const people: ParsedPerson[] = [];
  for (const u of ui.getData({ columns: [uId, uBadge, uName].filter((x): x is string => !!x) })) {
    const deviceCode = normaliseEnrolled(String(u[uBadge] ?? ""));
    if (!deviceCode) continue;
    badgeOf.set(String(u[uId]), deviceCode);
    people.push({ key: String(u[uId]), code: null, deviceCode, name: uName ? str(u[uName]) : null, status: null, department: null, joinedOn: null, leftOn: null });
  }
  tablesRead.push(ui.name);
  const ci = table(r, "CHECKINOUT")!;
  const cUser = col(ci, "USERID")!, cTime = col(ci, "CHECKTIME")!, cType = col(ci, "CHECKTYPE", false), cSensor = col(ci, "SENSORID", false);
  let row = 0;
  for (const p of ci.getData({ columns: [cUser, cTime, cType, cSensor].filter((x): x is string => !!x) })) {
    row++; c.rowsRead++;
    const enrolled = badgeOf.get(String(p[cUser]));
    if (!enrolled) { c.reject(row, "person_unknown"); continue; }
    const at = wall(p[cTime], c, row, maxYear);
    if (!at) continue;
    const sensor = cSensor ? str(p[cSensor]) ?? "" : "";
    c.punch({ machineKey: machineByNumber.get(sensor) ?? sensor, enrolled, at, direction: cType ? str(p[cType]) : null });
  }
  tablesRead.push(ci.name);
  return { ...c.result("access", "zkteco", people, tablesRead), marks: { [ci.name]: { rows: ci.rowCount, max: 0 } } };
}

function cell(v: unknown): string {
  if (v instanceof Date) { const w = dateToWallClock(v); return w ? (w.endsWith(" 00:00:00") ? w.slice(0, 10) : w) : ""; }
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

/** An Access table without a profile: the user matches columns. Binary columns and template tables are never read. */
export function accessTable(r: MDBReaderT, name: string, opts: { hasHeader?: boolean; columnsToRead?: number[]; sampleOnly?: boolean } = {}): Tabular {
  if (BLOCKED_TABLES.test(name)) throw new ConnectorError("table_not_found", { name });
  const real = r.getTableNames().find((n) => n === name);
  if (!real) throw new ConnectorError("table_not_found", { name });
  const t = r.getTable(real);
  const columns = t.getColumns().filter((c) => !BLOCKED_TYPES.has(c.type)).map((c) => c.name);
  const read = opts.columnsToRead ? opts.columnsToRead.map((i) => columns[i]).filter((x): x is string => !!x) : columns;
  const data = t.getData({ columns: read, ...(opts.sampleOnly ? { rowLimit: 50 } : {}) });
  const rows = data.map((d) => columns.map((cName) => (read.includes(cName) ? cell(d[cName]) : "")));
  return { columns, hasHeader: true, rows, firstRowNumber: 1 };
}

import type { Mapping, ParseResult, ParsedMachine, ParsedPerson, ParsedPunch, Rejected, RejectReason, Tabular, FileFormat } from "./types";
import { ConnectorError } from "./types";
import { combineDateTime, guessDateOrder, parseDatePart, parseDateTime, parseTimePart, currentMaxYear } from "./wallclock";

/** Enrolled numbers: trimmed; all-digit values lose leading zeros ("0005" and "5" are the same user on a machine). */
export function normaliseEnrolled(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return String(BigInt(s));
  if (/^\d+\.0+$/.test(s)) return String(BigInt(s.split(".")[0]!)); // Excel number shown as "5.0"
  return s;
}

/** A serial number we can trust to identify a machine: 8-20 letters and digits with at least one digit. */
export function looksLikeSerial(v: string | null | undefined): v is string {
  return !!v && /^[A-Za-z0-9]{8,20}$/.test(v.trim()) && /\d/.test(v) && !/^0+$/.test(v.trim());
}

const has = (h: string, re: RegExp) => re.test(h.toLowerCase().replace(/[_\s.-]+/g, " ").trim());

/** Suggest a column match from header names, then from the shape of the values. The user always confirms it. */
export function suggestMapping(t: Tabular): Mapping {
  const cols = t.columns;
  const sample = t.rows.slice(0, 200);
  const values = (i: number) => sample.map((r) => r[i] ?? "").filter(Boolean);
  const share = (i: number, ok: (v: string) => boolean) => { const v = values(i); return v.length ? v.filter(ok).length / v.length : 0; };
  const isDt = (v: string) => parseDateTime(v, "DMY", 9999).ok || parseDateTime(v, "MDY", 9999).ok;
  const isDate = (v: string) => !!(parseDatePart(v.replace(/[T\s]+00:00(:00)?$/, ""), "DMY") || parseDatePart(v, "MDY"));
  const isTime = (v: string) => !!parseTimePart(v);
  const isId = (v: string) => /^\d{1,12}(\.0+)?$/.test(v.trim()) || /^[A-Za-z0-9-]{1,20}$/.test(v.trim());

  const m: Mapping = { hasHeader: t.hasHeader, enrolled: -1, datetime: null, date: null, time: null, code: null, name: null, machine: null, direction: null, dateOrder: "DMY" };
  const used = new Set<number>();
  const pick = (test: (h: string, i: number) => boolean): number | null => {
    for (let i = 0; i < cols.length; i++) if (!used.has(i) && test(cols[i]!, i)) { used.add(i); return i; }
    return null;
  };
  if (t.hasHeader) {
    m.enrolled = pick((h) => has(h, /(user ?id|enrol|card|badge|in ?device|ac ?no|pin|biometric ?id|device ?code|punch ?id)/)) ?? -1;
    m.datetime = pick((h, i) => has(h, /(log ?date|date ?time|punch ?time|check ?time|time ?stamp|log ?time)/) && share(i, isDt) > 0.5);
    if (m.datetime === null) {
      m.date = pick((h, i) => has(h, /(^date$|att(endance)? ?date|punch ?date|^day$|log ?date)/) && share(i, isDate) > 0.5);
      m.time = pick((h, i) => has(h, /(^time$|punch ?time|log ?time|in ?time)/) && share(i, isTime) > 0.5);
    }
    m.code = pick((h) => has(h, /(emp(loyee)? ?(code|no|id)|staff ?(code|no|id)|^code$)/));
    m.name = pick((h) => has(h, /name/));
    m.machine = pick((h) => has(h, /(device|machine|terminal|serial|^sn$)/));
    m.direction = pick((h) => has(h, /(direction|in ?out|check ?type|punch ?type)/));
    if (m.enrolled < 0) m.enrolled = pick((h) => has(h, /^(id|user|emp(loyee)? ?id)$/)) ?? -1;
  }
  // by value shape when headers did not settle it
  if (m.datetime === null && (m.date === null || m.time === null)) {
    const dt = pick((_, i) => share(i, isDt) > 0.8);
    if (dt !== null) { m.datetime = dt; m.date = null; m.time = null; }
    else {
      m.date ??= pick((_, i) => share(i, isDate) > 0.8);
      m.time ??= pick((_, i) => share(i, isTime) > 0.8);
    }
  }
  if (m.enrolled < 0) m.enrolled = pick((_, i) => share(i, isId) > 0.95) ?? -1;
  const dateCol = m.datetime ?? m.date;
  if (dateCol !== null) m.dateOrder = guessDateOrder(values(dateCol));
  return m;
}

export function mappingProblems(m: Mapping, columnCount: number): string[] {
  const p: string[] = [];
  const ok = (i: number | null) => i === null || (Number.isInteger(i) && i >= 0 && i < columnCount);
  if (!(m.enrolled >= 0 && ok(m.enrolled))) p.push("enrolled");
  if (m.datetime === null && (m.date === null || m.time === null)) p.push("datetime");
  for (const k of ["datetime", "date", "time", "code", "name", "machine", "direction"] as const) if (!ok(m[k])) p.push(k);
  const chosen = [m.enrolled, m.datetime, m.date, m.time, m.code, m.name, m.machine, m.direction].filter((v): v is number => v !== null && v >= 0);
  if (new Set(chosen).size !== chosen.length) p.push("same_column_twice");
  return p;
}

const MAX_REJECT_SAMPLES = 200;

export class Collector {
  punches: ParsedPunch[] = [];
  rejected: Rejected[] = [];
  rejectedCount = 0;
  rowsRead = 0;
  private machines = new Map<string, ParsedMachine>();
  reject(row: number, reason: RejectReason, value?: string) {
    this.rejectedCount++;
    if (this.rejected.length < MAX_REJECT_SAMPLES) this.rejected.push(value === undefined ? { row, reason } : { row, reason, value: value.slice(0, 40) });
  }
  machine(key: string, name: string | null, serial: string | null) {
    if (!this.machines.has(key)) this.machines.set(key, { key, name, serial: looksLikeSerial(serial) ? serial.trim().toUpperCase() : null, punches: 0, first: null, last: null });
  }
  punch(p: ParsedPunch) {
    this.punches.push(p);
    let m = this.machines.get(p.machineKey);
    if (!m) { this.machine(p.machineKey, null, null); m = this.machines.get(p.machineKey)!; }
    m.punches++;
    if (!m.first || p.at < m.first) m.first = p.at;
    if (!m.last || p.at > m.last) m.last = p.at;
  }
  result(format: FileFormat, profile: ParseResult["profile"], people: ParsedPerson[], tablesRead: string[]): ParseResult {
    return { format, profile, machines: [...this.machines.values()].filter((m) => m.punches > 0 || profile !== null),
      people, punches: this.punches, rejected: this.rejected, rejectedCount: this.rejectedCount, rowsRead: this.rowsRead, tablesRead };
  }
}

export const MAX_ROWS = 5_000_000;

/** Turn rows into punches with the user's column match. Every row is a punch or a rejection with a reason; nothing is guessed. */
export function applyMapping(t: Tabular, m: Mapping, format: FileFormat, maxYear = currentMaxYear(), tables: string[] = []): ParseResult {
  const problems = mappingProblems(m, t.columns.length);
  if (problems.length) throw new ConnectorError("mapping_invalid", problems);
  if (t.rows.length > MAX_ROWS) throw new ConnectorError("too_many_rows", { max: MAX_ROWS });
  const c = new Collector();
  const people = new Map<string, ParsedPerson>();
  const need = Math.max(m.enrolled, m.datetime ?? -1, m.date ?? -1, m.time ?? -1);
  for (let i = 0; i < t.rows.length; i++) {
    const r = t.rows[i]!;
    const rowNo = t.firstRowNumber + i;
    c.rowsRead++;
    if (r.length <= need && r.every((x) => !x)) { c.rowsRead--; continue; } // blank line
    if (r.length <= need) { c.reject(rowNo, "row_too_short"); continue; }
    const enrolledRaw = r[m.enrolled] ?? "";
    const enrolled = normaliseEnrolled(enrolledRaw);
    if (!enrolled) { c.reject(rowNo, "enrolled_missing"); continue; }
    if (enrolled.length > 32) { c.reject(rowNo, "enrolled_invalid", enrolledRaw); continue; }
    const dt = m.datetime !== null
      ? parseDateTime(r[m.datetime] ?? "", m.dateOrder, maxYear)
      : combineDateTime(r[m.date!] ?? "", r[m.time!] ?? "", m.dateOrder, maxYear);
    if (!dt.ok) {
      const shown = m.datetime !== null ? r[m.datetime] : `${r[m.date!] ?? ""} ${r[m.time!] ?? ""}`;
      c.reject(rowNo, dt.problem, shown); continue;
    }
    const machineVal = m.machine !== null ? (r[m.machine] ?? "").trim() : "";
    c.machine(machineVal, machineVal || null, machineVal || null);
    const direction = m.direction !== null ? ((r[m.direction] ?? "").trim() || null) : null;
    c.punch({ machineKey: machineVal, enrolled, at: dt.value, direction });
    if (m.code !== null || m.name !== null) {
      const key = `dc:${enrolled}`;
      const code = m.code !== null ? (r[m.code] ?? "").trim() || null : null;
      const name = m.name !== null ? (r[m.name] ?? "").trim() || null : null;
      const p = people.get(key);
      if (!p) people.set(key, { key, code, deviceCode: enrolled, name, status: null, department: null, joinedOn: null, leftOn: null });
      else { p.code ??= code; p.name ??= name; }
    }
  }
  return c.result(format, null, [...people.values()], tables);
}

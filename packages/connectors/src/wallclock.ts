import type { DateOrder, WallClock } from "./types";

const p2 = (n: number) => String(n).padStart(2, "0");
export const YEAR_MIN = 2000;

/**
 * Access and Excel store no time zone. mdb-reader and exceljs return a JS Date whose UTC fields hold
 * the stored value. Read the UTC fields and never convert: 08:12:44 stays 08:12:44 on any PC time zone.
 */
export function dateToWallClock(d: unknown): WallClock | null {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ` +
         `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
}

/** Calendar date of a stored Access/Excel date, or null for empty and the vendor "no date" value 1900-01-01 or earlier. */
export function dateToDay(d: unknown): string | null {
  const w = dateToWallClock(d);
  if (!w || w < "1901-01-01") return null;
  return w.slice(0, 10);
}

export function isRealDate(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1) return false;
  const days = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;
  return d <= days;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const FULL_MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
function monthName(s: string): number | undefined {
  const v = s.toLowerCase();
  if (MONTHS[v]) return MONTHS[v];
  const i = FULL_MONTHS.indexOf(v);
  return i >= 0 ? i + 1 : undefined;
}

export interface Ymd { y: number; m: number; d: number }

/** "05-11-2026", "2026/11/05", "05 Nov 2026", "Nov 5, 2026", "5.11.26". A 4-digit first part is always year-first. */
export function parseDatePart(s: string, order: DateOrder): Ymd | null {
  const t = s.trim().split(/[-/.\s,]+/).filter(Boolean);
  if (t.length !== 3) return null;
  let y: number, m: number, d: number;
  const alpha = (x: string) => /^[A-Za-z]+$/.test(x);
  if (alpha(t[1]!)) { d = Number(t[0]); m = monthName(t[1]!) ?? NaN; y = Number(t[2]); }
  else if (alpha(t[0]!)) { m = monthName(t[0]!) ?? NaN; d = Number(t[1]); y = Number(t[2]); }
  else {
    if (!t.every((x) => /^\d+$/.test(x))) return null;
    const n = t.map(Number) as [number, number, number];
    if (t[0]!.length === 4) [y, m, d] = n;
    else if (order === "YMD") [y, m, d] = n;
    else if (order === "MDY") [m, d, y] = n;
    else [d, m, y] = n;
    if (t[2]!.length !== 4 && t[2]!.length !== 2 && t[0]!.length !== 4) return null;
  }
  if (y < 100) y += 2000;
  return isRealDate(y, m, d) ? { y, m, d } : null;
}

export interface Hms { h: number; mi: number; s: number }
const TIME_RE = /^(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:\.\d{1,7})?\s*(?:([AaPp])\.?[Mm]\.?)?$/;

/** "08:12", "8:12:44", "08.12.44", "8:12 PM", "08:12:44.000". */
export function parseTimePart(s: string): Hms | null {
  const m = TIME_RE.exec(s.trim());
  if (!m) return null;
  let h = Number(m[1]);
  const mi = Number(m[2]), sec = m[3] ? Number(m[3]) : 0;
  if (m[4]) {
    if (h < 1 || h > 12) return null;
    const pm = m[4].toLowerCase() === "p";
    if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12;
  }
  if (h > 23 || mi > 59 || sec > 59) return null;
  return { h, mi, s: sec };
}

const TRAILING_TIME = /(\d{1,2}[:.]\d{2}(?:[:.]\d{2})?(?:\.\d{1,7})?\s*(?:[AaPp]\.?[Mm]\.?)?)\s*$/;

export type DtProblem = "date_missing" | "date_invalid" | "time_missing" | "time_invalid" | "date_out_of_range";
export type DtResult = { ok: true; value: WallClock } | { ok: false; problem: DtProblem };

function build(d: Ymd, t: Hms, maxYear: number): DtResult {
  if (d.y < YEAR_MIN || d.y > maxYear) return { ok: false, problem: "date_out_of_range" };
  return { ok: true, value: `${d.y}-${p2(d.m)}-${p2(d.d)} ${p2(t.h)}:${p2(t.mi)}:${p2(t.s)}` };
}

/** Date and time in one cell. A time-zone suffix (Z, +05:30) is not accepted: the row is rejected, never guessed. */
export function parseDateTime(s: string, order: DateOrder, maxYear: number): DtResult {
  const v = s.trim();
  if (!v) return { ok: false, problem: "date_missing" };
  const tm = TRAILING_TIME.exec(v);
  if (!tm) return parseDatePart(v, order) ? { ok: false, problem: "time_missing" } : { ok: false, problem: "date_invalid" };
  const datePart = v.slice(0, tm.index).replace(/[T,\s]+$/, "");
  const d = parseDatePart(datePart, order);
  if (!d) return { ok: false, problem: "date_invalid" };
  const t = parseTimePart(tm[1]!);
  if (!t) return { ok: false, problem: "time_invalid" };
  return build(d, t, maxYear);
}

/** Separate date and time cells. A date cell may carry 00:00:00 from Excel; its time part is ignored. */
export function combineDateTime(dateCell: string, timeCell: string, order: DateOrder, maxYear: number): DtResult {
  const dv = dateCell.trim(), tv = timeCell.trim();
  if (!dv) return { ok: false, problem: "date_missing" };
  if (!tv) return { ok: false, problem: "time_missing" };
  const dateOnly = dv.replace(/[T\s]+00:00(:00)?(\.0+)?$/, "");
  const d = parseDatePart(dateOnly, order);
  if (!d) return { ok: false, problem: "date_invalid" };
  // a time cell may hold a full date-time (Excel 1899-12-30 08:12:00); take its time
  const tm = TRAILING_TIME.exec(tv);
  const t = tm ? parseTimePart(tm[1]!) : null;
  if (!t) return { ok: false, problem: "time_invalid" };
  return build(d, t, maxYear);
}

/** Guess the day/month order from sample values: a first part over 12 means day-first; a second part over 12 means month-first. */
export function guessDateOrder(samples: string[]): DateOrder {
  let dmy = 0, mdy = 0, ymd = 0;
  for (const s of samples) {
    const t = s.trim().split(/[-/.\s,T:]+/).filter(Boolean);
    if (t.length < 3 || !/^\d+$/.test(t[0]!) || !/^\d+$/.test(t[1]!)) continue;
    if (t[0]!.length === 4) { ymd++; continue; }
    if (Number(t[0]) > 12) dmy++;
    else if (Number(t[1]) > 12) mdy++;
  }
  if (ymd && !dmy && !mdy) return "YMD";
  return mdy > dmy ? "MDY" : "DMY"; // India: day first unless the data says otherwise
}

export function currentMaxYear(): number { return new Date().getFullYear() + 1; }

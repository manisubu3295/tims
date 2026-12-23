import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useAuth } from "../auth";
import { api, type DayStatus, type EmployeeRow, type Totals } from "../api";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice } from "../components/ui";
import { GroupFilters, Icon, Pick, SortTh, Stepper, TONE, useFilters } from "../components/kit";
import { addDays, clock, day, hhmm, monday, monthEnd, monthName, monthStart, num, today, weekday } from "../format";
import { download, fileName, show, toCsv, toXlsx, type Cell, type Column, type DayRef, type Table } from "../export";
import { DayPanel } from "./DayPanel";
import { useShifts } from "./Attendance";

/** The catalogue, grouped by the question being asked. */
export const REPORT_GROUPS = {
  day: ["daily", "weekly", "muster", "inout", "roster"],
  period: ["summary", "department", "yearly", "leave"],
  follow: ["late_early", "absent", "missing", "overtime"],
  person: ["employee", "compare"],
} as const;
export type ReportKind = (typeof REPORT_GROUPS)[keyof typeof REPORT_GROUPS][number];
export const REPORT_KINDS: readonly ReportKind[] = Object.values(REPORT_GROUPS).flat();
type T = (k: string, v?: Record<string, string | number>) => string;

interface DayRow { code: string; name: string; department: string | null; date: string; shift: string; status: DayStatus; firstIn: string | null; lastOut: string | null;
  workedMinutes: number; breakMinutes: number; payableMinutes: number; lateMinutes: number; earlyMinutes: number; otMinutes: number; otApprovedMinutes: number | null; exceptions: string[] }
interface Measures { people: number; presentDays: number; absentDays: number; leaveDays: number; paidDays: number; lateDays: number; lateMinutes: number; earlyMinutes: number;
  payableMinutes: number; otMinutes: number; toCheck: number; attendance: number | null; averageMinutes: number }
interface GridRow { code: string; name: string; department: string | null; days: { date: string; status: DayStatus; payableMinutes: number; otMinutes: number }[]; totals: Totals }
export interface Report { kind: ReportKind; from: string; to: string; company: string; address?: string; months?: string[]; show?: string; generatedAt: string; rows: any[]; totals?: Totals | null; compared?: number; department?: string | null; site?: string | null }

/** Report figures into one table, used by the preview, the CSV, the Excel file and the PDF alike. */
export function buildTable(r: Report, t: T, loc: string): Table {
  const range = r.from === r.to ? weekday(r.from, loc, true) : t("reports.range", { from: day(r.from, loc), to: day(r.to, loc) });
  const base = { title: t(`reports.kind_${r.kind}`), address: r.address || undefined, subtitle: [r.company, range, r.department === "-" ? t("kit.noDepartment") : r.department, r.site === "-" ? t("kit.noSite") : r.site].filter(Boolean).join(". ") };
  const C = (label: string, kind: Column["kind"] = "text", key?: string): Column => ({ label: t(label), kind, key });
  const note = (x: string[]) => x.map((c) => t(`exception.${c}`)).join(" ");
  const who: Column[] = [C("reports.col_code", "text", "code"), C("reports.col_name", "text", "name")];
  switch (r.kind) {
    case "daily": case "employee": {
      const rows = r.rows as DayRow[];
      const lead: Column[] = r.kind === "daily" ? [...who, C("reports.col_department", "text", "department")] : [C("reports.col_date", "text", "date")];
      return { ...base, ...(r.kind === "employee" && rows[0] ? { title: `${base.title}: ${rows[0].name || rows[0].code} (${rows[0].code})` } : {}),
        columns: [...lead, C("att.shift", "text", "shift"), C("att.in", "text", "firstIn"), C("att.out", "text", "lastOut"), C("day.worked", "hours", "workedMinutes"), C("day.break", "hours", "breakMinutes"), C("att.paidHours", "hours", "payableMinutes"),
          C("reports.col_lateMin", "number", "lateMinutes"), C("reports.col_earlyMin", "number", "earlyMinutes"), C("att.ot", "hours", "otMinutes"), C("att.status", "text", "status"), C("reports.col_note", "text", "exceptions")],
        tones: rows.map((x) => [...lead.map(() => null), ...Array<null>(9).fill(null), TONE[x.status], null]),
        rows: rows.map((x) => [...(r.kind === "daily" ? [x.code, x.name, x.department ?? ""] : [weekday(x.date, loc)]), x.shift, clock(x.firstIn, loc, x.date), clock(x.lastOut, loc, x.date),
          x.workedMinutes, x.breakMinutes, x.payableMinutes, x.lateMinutes || null, x.earlyMinutes || null, x.otMinutes, t(`status.${x.status}`), note(x.exceptions)]),
        foot: r.totals ? t("reports.employeeFoot", { present: r.totals.presentDays, absent: r.totals.absentDays, leave: r.totals.leaveDays, paid: r.totals.paidDays,
          hours: show(r.totals.payableMinutes, "hours") || "0:00", ot: show(r.totals.otMinutes, "hours") || "0:00", late: r.totals.lateDays }) : undefined };
    }
    case "weekly": case "muster": {
      const rows = r.rows as GridRow[];
      const dates = rows[0]?.days.map((d) => d.date) ?? [];
      const dayCols = dates.map((d) => ({ label: r.kind === "weekly" ? weekday(d, loc) : String(Number(d.slice(8))), kind: "text" as const }));
      const totals: Column[] = r.kind === "weekly"
        ? [C("att.paidDays", "number", "totals.paidDays"), C("att.paidHours", "hours", "totals.payableMinutes"), C("att.ot", "hours", "totals.otMinutes")]
        : [C("reports.col_present", "number", "totals.presentDays"), C("reports.col_absent", "number", "totals.absentDays"), C("reports.col_leave", "number", "totals.leaveDays"), C("reports.col_off", "number", "totals.weeklyOffs"),
           C("reports.col_holidays", "number", "totals.holidays"), C("att.paidDays", "number", "totals.paidDays"), C("att.ot", "hours", "totals.otMinutes"), C("reports.col_lateDays", "number", "totals.lateDays")];
      return { ...base, ...(r.kind === "muster" ? { title: `${base.title}: ${monthName(r.from, loc)}` } : {}),
        columns: [...who, ...dayCols, ...totals],
        tones: rows.map((x) => [null, null, ...x.days.map((d) => TONE[d.status]), ...totals.map(() => null)]),
        rows: rows.map((x) => [x.code, x.name,
          ...x.days.map((d) => r.kind === "weekly" && d.payableMinutes ? `${t(`mark.${d.status}`)} ${show(d.payableMinutes, "hours")}` : t(`mark.${d.status}`)),
          ...(r.kind === "weekly" ? [x.totals.paidDays, x.totals.payableMinutes, x.totals.otMinutes]
            : [x.totals.presentDays, x.totals.absentDays, x.totals.leaveDays, x.totals.weeklyOffs, x.totals.holidays, x.totals.paidDays, x.totals.otMinutes, x.totals.lateDays])]),
        foot: dates.length ? LEGEND_KEYS.map((s) => `${t(`mark.${s}`)} ${t(`status.${s}`)}`).join(";  ") : undefined };
    }
    case "inout": {
      const rows = r.rows as { code: string; name: string; days: { date: string; status: DayStatus; firstIn: string | null; lastOut: string | null }[] }[];
      const at = (d: (typeof rows)[number]["days"][number]) => (d.firstIn || d.lastOut ? `${d.firstIn?.slice(11, 16) ?? "?"} ${d.lastOut?.slice(11, 16) ?? "?"}` : t(`mark.${d.status}`));
      return { ...base, columns: [...who, ...(rows[0]?.days ?? []).map((d): Column => ({ label: String(Number(d.date.slice(8))), kind: "text" }))],
        rows: rows.map((x) => [x.code, x.name, ...x.days.map(at)]),
        tones: rows.map((x) => [null, null, ...x.days.map((d) => (d.firstIn && d.lastOut ? null : TONE[d.status]))]),
        foot: rows.length ? `${t("reports.inoutFoot")} ${LEGEND_KEYS.slice(2).map((s) => `${t(`mark.${s}`)} ${t(`status.${s}`)}`).join(";  ")}` : undefined };
    }
    case "summary": case "department": {
      const rows = r.rows as (Measures & { code: string; name: string; department: string | null })[], one = r.kind === "summary";
      const lead = one ? [...who, C("reports.col_department", "text", "department")] : [C("reports.col_department", "text", "department"), C("reports.col_people", "number", "people")];
      return { ...base, columns: [...lead, C("reports.col_present", "number", "presentDays"), C("reports.col_absent", "number", "absentDays"), C("reports.col_leave", "number", "leaveDays"), C("att.paidDays", "number", "paidDays"),
          C("reports.col_attendance", "number", "attendance"), C("reports.col_lateDays", "number", "lateDays"), C("reports.col_lateMin", "number", "lateMinutes"), C("reports.col_earlyMin", "number", "earlyMinutes"),
          C("att.paidHours", "hours", "payableMinutes"), C("reports.col_average", "hours", "averageMinutes"), C("att.ot", "hours", "otMinutes"), C("status.exception", "number", "toCheck")],
        rows: rows.map((x) => [...(one ? [x.code, x.name, x.department ?? ""] : [x.department || t("kit.noDepartment"), x.people]), x.presentDays, x.absentDays, x.leaveDays, x.paidDays, x.attendance, x.lateDays, x.lateMinutes || null, x.earlyMinutes || null,
          x.payableMinutes, x.averageMinutes, x.otMinutes, x.toCheck || null]), foot: t("reports.attendanceFoot") };
    }
    case "yearly": {
      const months = r.months ?? [], m = YEAR_SHOWS.find((x) => x === r.show) ?? "presentDays", hours = m === "payableMinutes" || m === "otMinutes";
      return { ...base, title: `${base.title}: ${t(YEAR_LABEL[m])}`,
        columns: [...who, C("reports.col_department", "text", "department"),
          ...months.map((x, i): Column => ({ label: new Date(`${x}-01T00:00:00Z`).toLocaleDateString(loc, { timeZone: "UTC", month: "short", year: "2-digit" }), kind: hours ? "hours" : "number", key: `months.${i}.${m}` })),
          C("reports.col_present", "number", "presentDays"), C("reports.col_absent", "number", "absentDays"), C("reports.col_leave", "number", "leaveDays"), C("att.paidDays", "number", "paidDays"), C("reports.col_attendance", "number", "attendance"),
          C("reports.col_lateDays", "number", "lateDays"), C("att.paidHours", "hours", "payableMinutes"), C("att.ot", "hours", "otMinutes")],
        rows: r.rows.map((x: any) => [x.code, x.name, x.department ?? "", ...months.map((_, i) => x.months[i]?.[m] ?? null), x.presentDays, x.absentDays, x.leaveDays, x.paidDays, x.attendance, x.lateDays, x.payableMinutes, x.otMinutes]),
        foot: `${t("reports.yearlyFoot")} ${t("reports.attendanceFoot")}` };
    }
    case "leave":
      return { ...base, title: `${base.title}: ${r.to.slice(0, 4)}`, columns: [...who, C("reports.col_department", "text", "department"), C("day.leaveType", "text", "type"), C("reports.col_carried", "number", "carried"), C("reports.col_credited", "number", "credited"),
          C("reports.col_adjusted", "number", "adjusted"), C("reports.col_taken", "number", "taken"), C("reports.col_left", "number", "left")],
        rows: r.rows.map((x: any) => [x.code, x.name, x.department ?? "", x.type, x.carried || null, x.credited, x.adjusted || null, x.taken, x.left]), foot: t("reports.leaveFoot") };
    case "roster": {
      type D = { date: string; employed: boolean; off: boolean; holiday: string | null; leave: string | null; auto: boolean; shift: string };
      const rows = r.rows as { code: string; name: string; days: D[] }[], dates = rows[0]?.days ?? [], long = dates.length > 7;
      const cell = (d: D) => (!d.employed ? "" : d.leave ?? (d.holiday ? d.holiday : d.off ? t(long ? "mark.weekly_off" : "roster.off") : d.shift || (d.auto ? t("roster.auto") : "–")));
      return { ...base, columns: [...who, ...dates.map((d): Column => ({ label: long ? String(Number(d.date.slice(8))) : weekday(d.date, loc), kind: "text" }))],
        rows: rows.map((x) => [x.code, x.name, ...x.days.map(cell)]), tones: rows.map((x) => [null, null, ...x.days.map((d) => (!d.employed ? null : d.leave ? "leave" : d.off || d.holiday ? "off" : null))]) };
    }
    case "absent":
      return { ...base, columns: [...who, C("reports.col_department", "text", "department"), C("reports.col_firstDay", "text", "from"), C("reports.col_lastDay", "text", "to"), C("reports.col_daysAbsent", "number", "days")],
        rows: r.rows.map((x: any) => [x.code, x.name, x.department ?? "", weekday(x.from, loc), weekday(x.to, loc), x.days]), foot: r.rows.length ? t("reports.absentFoot") : undefined };
    case "late_early":
      return { ...base, columns: [...who, C("reports.col_date", "text", "date"), C("att.shift", "text", "shift"), C("att.in", "text", "firstIn"), C("att.out", "text", "lastOut"), C("reports.col_lateMin", "number", "lateMinutes"), C("reports.col_earlyMin", "number", "earlyMinutes")],
        rows: r.rows.map((x: DayRow) => [x.code, x.name, weekday(x.date, loc), x.shift, clock(x.firstIn, loc, x.date), clock(x.lastOut, loc, x.date), x.lateMinutes || null, x.earlyMinutes || null]) };
    case "overtime":
      return { ...base, columns: [...who, C("reports.col_date", "text", "date"), C("reports.col_otKind", "text", "otKind"), C("att.paidHours", "hours", "payableMinutes"), C("att.ot", "hours", "otMinutes"), C("reports.col_approved", "hours", "otApprovedMinutes")],
        rows: r.rows.map((x: any) => [x.code, x.name, x.basis === "week" ? t("reports.weekOf", { day: day(x.date, loc) }) : weekday(x.date, loc),
          t(`reports.ot_${x.otKind ?? "normal"}`), x.payableMinutes, x.otMinutes, x.otApprovedMinutes === null ? t("reports.notYet") : x.otApprovedMinutes]) };
    case "missing":
      return { ...base, columns: [...who, C("reports.col_date", "text", "date"), C("att.shift", "text", "shift"), C("reports.col_punches")],
        rows: r.rows.map((x: any) => [x.code, x.name, weekday(x.date, loc), x.shift, (x.punches as string[]).map((p) => clock(p, loc, x.date)).join(", ")]) };
    case "compare":
      return { ...base, columns: [...who, C("reports.col_date", "text", "date"), C("reports.col_timsIn", "text", "firstIn"), C("reports.col_timsOut", "text", "lastOut"), C("reports.col_vendorIn", "text", "vendorIn"), C("reports.col_vendorOut", "text", "vendorOut"), C("reports.col_difference", "text", "difference")],
        rows: r.rows.map((x: any) => [x.code, x.name, weekday(x.date, loc), clock(x.firstIn, loc, x.date), clock(x.lastOut, loc, x.date), clock(x.vendorIn, loc, x.date), clock(x.vendorOut, loc, x.date), t(`reports.diff_${x.difference}`)]),
        foot: t("reports.compareFoot", { n: r.rows.length, total: r.compared ?? 0 }) };
  }
}
/** What the month columns of the yearly report show. */
const YEAR_SHOWS = ["presentDays", "absentDays", "leaveDays", "paidDays", "lateDays", "payableMinutes", "otMinutes"] as const;
const YEAR_LABEL: Record<(typeof YEAR_SHOWS)[number], string> = { presentDays: "reports.fig_presentDays", absentDays: "reports.fig_absentDays", leaveDays: "reports.fig_leaveDays", paidDays: "att.paidDays", lateDays: "reports.col_lateDays", payableMinutes: "att.paidHours", otMinutes: "att.ot" };
const LEGEND_KEYS: DayStatus[] = ["present", "half_day", "absent", "leave", "weekly_off", "holiday", "exception", "waiting"];

/** Rows in the chosen order, before they become text; empty values always come last. */
export function sortReport(r: Report, by: string, desc: boolean): Report {
  if (!by) return r;
  const val = (x: any) => { const v = by.split(".").reduce((a, k) => a?.[k], x); return Array.isArray(v) ? v.join() : v; };
  const none = (v: unknown) => v === null || v === undefined || v === "";
  return { ...r, rows: r.rows.map((x) => ({ x, v: val(x) })).sort((a, b) => none(a.v) || none(b.v) ? Number(none(a.v)) - Number(none(b.v))
    : (desc ? -1 : 1) * (typeof a.v === "number" && typeof b.v === "number" ? a.v - b.v : String(a.v).localeCompare(String(b.v), undefined, { numeric: true }))).map((o) => o.x) };
}
export function hideColumns(table: Table, hidden: string[]): Table {
  const keep = table.columns.map((c, i) => (c.key && hidden.includes(c.key) ? -1 : i)).filter((i) => i >= 0);
  if (keep.length === table.columns.length || !keep.length) return table;
  const cut = <X,>(row: X[]) => keep.map((i) => row[i]!);
  return { ...table, columns: cut(table.columns), rows: table.rows.map(cut), tones: table.tones?.map(cut), cellDays: table.cellDays?.map(cut) };
}
/** Which person and day stand behind the rows (or, in a register, behind each cell). Same order as the table. */
export function withDays(r: Report, table: Table): Table {
  const ref = (x: any, date = x.date): DayRef | null => (x.employeeId && date && date <= today() ? { employeeId: x.employeeId, date } : null);
  switch (r.kind) {
    case "daily": case "employee": case "late_early": case "missing": return { ...table, rowDays: r.rows.map((x) => ref(x)) };
    case "overtime": return { ...table, rowDays: r.rows.map((x) => (x.basis === "week" ? null : ref(x))) };
    case "absent": return { ...table, rowDays: r.rows.map((x) => ref(x, x.from)) };
    case "weekly": case "muster": case "inout":
      return { ...table, cellDays: r.rows.map((x) => { const days = x.days.map((d: any) => (d.status === "not_employed" ? null : ref(x, d.date))); return table.columns.map((_, i) => days[i - 2] ?? null); }) };
  }
  return table;
}
/** The table as chosen in the address: the preview, the files and the printed page all go through here, so they always match. */
function arrange(r: Report, params: URLSearchParams, t: T, loc: string): { full: Table; table: Table } {
  const sorted = sortReport({ ...r, show: params.get("show") ?? undefined }, params.get("sort") ?? "", params.get("dir") === "desc"), full = withDays(sorted, buildTable(sorted, t, loc));
  return { full, table: hideColumns(full, (params.get("hide") ?? "").split(",").filter(Boolean)) };
}

/** The few figures that answer the report's question before anyone reads the rows. */
function figures(r: Report, t: T, loc: string): [label: string, value: string][] {
  const sum = (k: string) => r.rows.reduce((n: number, x: any) => n + (Number(k.split(".").reduce((a, p) => a?.[p], x)) || 0), 0);
  const n = (label: string, v: number): [string, string] => [t(label), num(v, loc)], h = (label: string, v: number): [string, string] => [t(label), hhmm(v)];
  const people = () => new Set(r.rows.map((x: any) => x.code)).size, is = (...s: DayStatus[]) => r.rows.filter((x: any) => s.includes(x.status)).length;
  switch (r.kind) {
    case "daily": return [n("status.present", is("present", "half_day")), n("status.absent", is("absent")), n("att.late", r.rows.filter((x: any) => x.lateMinutes > 0).length), n("status.leave", is("leave")), n("status.exception", is("exception", "waiting")), h("att.paidHours", sum("payableMinutes")), h("att.ot", sum("otMinutes"))];
    case "muster": case "weekly": return [n("reports.col_people", r.rows.length), n("att.paidDays", sum("totals.paidDays")), n("reports.fig_absentDays", sum("totals.absentDays")), n("reports.fig_leaveDays", sum("totals.leaveDays")), n("reports.col_lateDays", sum("totals.lateDays")), h("att.ot", sum("totals.otMinutes"))];
    case "summary": case "department": case "yearly": {
      const p = sum("presentDays"), due = p + sum("absentDays") + sum("leaveDays");
      return [n("reports.col_people", sum("people")), [t("reports.col_attendance"), due ? num(Math.round((p / due) * 1000) / 10, loc) : "–"], n("reports.fig_absentDays", sum("absentDays")), n("reports.col_lateDays", sum("lateDays")), h("att.paidHours", sum("payableMinutes")), h("att.ot", sum("otMinutes"))];
    }
    case "employee": return r.totals ? [n("reports.col_present", r.totals.presentDays), n("reports.col_absent", r.totals.absentDays), n("att.paidDays", r.totals.paidDays), n("reports.col_lateDays", r.totals.lateDays), h("att.paidHours", r.totals.payableMinutes), h("att.ot", r.totals.otMinutes)] : [];
    case "late_early": return [n("reports.col_people", people()), n("reports.fig_late", r.rows.filter((x: any) => x.lateMinutes > 0).length), n("reports.fig_early", r.rows.filter((x: any) => x.earlyMinutes > 0).length), h("reports.fig_lateTime", sum("lateMinutes"))];
    case "absent": return [n("reports.col_people", people()), n("reports.fig_absentDays", sum("days")), n("reports.fig_longest", Math.max(0, ...r.rows.map((x: any) => x.days)))];
    case "overtime": return [n("reports.col_people", people()), h("att.ot", sum("otMinutes")), h("reports.col_approved", sum("otApprovedMinutes")), n("reports.fig_notApproved", r.rows.filter((x: any) => x.otApprovedMinutes === null).length)];
    case "missing": return [n("reports.col_people", people()), n("reports.fig_days", r.rows.length)];
    case "leave": return [n("reports.col_people", people()), n("reports.col_taken", sum("taken")), n("reports.col_left", sum("left"))];
    case "inout": case "compare": case "roster": return [];
  }
}

const RANGES = ["pay_period", "this_week", "last_week", "this_month", "last_month"] as const, ROSTER_RANGES = ["this_week", "next_week", "this_month", "next_month"] as const;
type Period = { from: string; to: string };
function rangeOf(name: string, period: Period | null): Period | null {
  const d = today(), week = monday(d), month = monthStart(d), before = monthStart(addDays(month, -1));
  switch (name) {
    case "pay_period": return period && { from: period.from, to: period.to };
    case "this_week": return { from: week, to: addDays(week, 6) };
    case "next_week": return { from: addDays(week, 7), to: addDays(week, 13) };
    case "next_month": return { from: addDays(monthEnd(d), 1), to: monthEnd(addDays(monthEnd(d), 1)) };
    case "last_week": return { from: addDays(week, -7), to: addDays(week, -1) };
    case "this_month": return { from: month, to: monthEnd(d) };
    case "last_month": return { from: before, to: monthEnd(before) };
  }
  return null;
}
const defaultRange = (kind: ReportKind, period: Period | null) => (kind === "muster" ? "last_month" : kind === "roster" ? "this_week" : period ? "pay_period" : kind === "weekly" ? "this_week" : "last_month");

/** Reports kept under a name on this PC. Dates are kept only as "last month" and the like, so an old one opens on current days. */
interface Saved { name: string; q: string }
const STORE = "tims.reports";
const readSaved = (): Saved[] => { try { const v = JSON.parse(localStorage.getItem(STORE) ?? "[]"); return Array.isArray(v) ? v.filter((x) => typeof x?.name === "string" && typeof x?.q === "string") : []; } catch { return []; } };

export function Reports() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can, simple } = useAuth();
  const shifts = useShifts();
  const [open, setOpen] = useState<DayRef | null>(null), [turn, setTurn] = useState(0);
  const { params, get, set } = useFilters();
  const kind = (REPORT_KINDS as readonly string[]).includes(get("kind")) ? get("kind") as ReportKind : simple ? "daily" : "muster";
  // undefined: still asking; null: no pay period today, or this user may not see periods
  const [period, setPeriod] = useState<Period | null | undefined>(undefined);
  useEffect(() => { api<{ current: Period | null }>("GET", "/periods").then((r) => setPeriod(r.current)).catch(() => setPeriod(null)); }, []);
  const range = get("from") ? "" : rangeOf(get("range"), period ?? null) ? get("range") : defaultRange(kind, period ?? null);
  const dr = range ? rangeOf(range, period ?? null)! : { from: get("from"), to: get("to") || get("from") };
  // a year: "2026-01" is January to December, "2026-04" the financial year from April
  const yearly = kind === "yearly" || kind === "leave", thisYear = `${today().slice(0, 4)}-01`;
  const y = !yearly || !/^\d{4}-(01|04)$/.test(get("y")) ? thisYear : kind === "leave" ? `${get("y").slice(0, 4)}-01` : get("y");
  const yEnd = y.endsWith("-01") ? `${y.slice(0, 4)}-12-31` : `${Number(y.slice(0, 4)) + 1}-03-31`;
  const from = yearly ? `${y}-01` : kind === "daily" ? get("from") || today() : dr.from, to = yearly ? yEnd : kind === "daily" ? from : dr.to;
  const employeeId = get("employeeId"), department = kind === "employee" ? "" : get("department"), site = kind === "employee" ? "" : get("site");
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(readSaved), [naming, setNaming] = useState<string | null>(null);

  const wanted = [kind, from, to, employeeId, department, site].join("|"), last = useRef("");
  useEffect(() => {
    if (last.current !== wanted) setReport(null);        // after a correction the old figures stay until the new ones come
    last.current = wanted; setError(null);
    if (period === undefined || (kind === "employee" && !employeeId)) return;
    let stale = false;
    const q = new URLSearchParams(Object.entries({ from, to, employeeId: kind === "employee" ? employeeId : "", department, site }).filter(([, v]) => v));
    api<Report>("GET", `/reports/${kind}?${q}`).then((r) => { if (!stale) setReport(r); }).catch((e) => { if (!stale) setError(e); });
    return () => { stale = true; };
  }, [kind, from, to, employeeId, department, site, period, wanted, turn]);
  const shown = useMemo(() => (report ? arrange(report, params, t, loc) : null), [report, params, t, loc]);
  const table = shown?.table, base = table ? `${table.title} ${from}${to !== from ? ` ${to}` : ""}` : "";
  const hidden = get("hide").split(",").filter(Boolean);
  const dates = (f: string, u: string) => { const end = u < f ? f : u > addDays(f, 61) ? addDays(f, 61) : u; set({ from: f, to: end, range: null }); };

  async function pdf() {
    const q = new URLSearchParams(params);
    for (const [k, v] of Object.entries({ kind, from, to, department, site })) v ? q.set(k, v) : q.delete(k);
    if (kind !== "employee") q.delete("employeeId");
    const path = `/print/report?${q}`;
    if (window.timsDesktop) {
      setBusy(true); setError(null);
      try { await window.timsDesktop.savePdf(path, fileName(base, "pdf")); } catch (e) { setError(e); } finally { setBusy(false); }
    } else window.open(path, "_blank", "noopener");
  }
  const store = (list: Saved[]) => { try { localStorage.setItem(STORE, JSON.stringify(list)); } catch { /* private window: kept until it closes */ } setSaved(list); };
  function save() {
    const name = naming?.trim();
    if (!name) return;
    const q = new URLSearchParams(params); q.set("kind", kind); q.delete("from"); q.delete("to");
    if (range && kind !== "daily" && !yearly) q.set("range", range);
    if (y === thisYear) q.delete("y");
    store([...saved.filter((x) => x.name !== name), { name, q: q.toString() }]); setNaming(null);
  }
  const wait = !report && !error && (kind !== "employee" || employeeId);
  return (
    <section className="reports">
      <nav className="catalogue" aria-label={t("reports.choose")}>
        {saved.length > 0 && <div><h2>{t("reports.saved")}</h2><ul>{saved.map((v) => (
          <li key={v.name}><Link to={`/reports?${v.q}`} aria-current={params.toString() === v.q ? "page" : undefined}>{v.name}</Link>
            <button type="button" aria-label={t("reports.forget", { name: v.name })} title={t("reports.forget", { name: v.name })} onClick={() => store(saved.filter((x) => x !== v))}><Icon name="close" size={12} /></button></li>))}</ul></div>}
        {(Object.keys(REPORT_GROUPS) as (keyof typeof REPORT_GROUPS)[]).map((g) => (
          <div key={g}><h2>{t(`reports.group_${g}`)}</h2><ul>{REPORT_GROUPS[g].filter((k: ReportKind) => !simple || k !== "compare").map((k) => (
            <li key={k}><Link to={`/reports?${new URLSearchParams({ kind: k, ...(department ? { department } : {}), ...(site ? { site } : {}) })}`} aria-current={k === kind ? "page" : undefined}>{t(`reports.kind_${k}`)}</Link></li>))}</ul></div>))}
        {can("salary.view") && <div><h2>{t("nav.salary")}</h2><ul><li><Link to="/salary">{t("salary.runs")}</Link></li><li><Link to="/salary/summary">{t("summary.title")}</Link></li></ul></div>}
      </nav>
      <div>
        <select className="pick-filter catalogue-pick" aria-label={t("reports.choose")} value={kind} onChange={(e) => set({ kind: e.target.value, from: null, to: null, range: null, sort: null, dir: null, hide: null })}>
          {(Object.keys(REPORT_GROUPS) as (keyof typeof REPORT_GROUPS)[]).map((g) => <optgroup key={g} label={t(`reports.group_${g}`)}>{REPORT_GROUPS[g].filter((k: ReportKind) => !simple || k !== "compare").map((k) => <option key={k} value={k}>{t(`reports.kind_${k}`)}</option>)}</optgroup>)}
        </select>
        <div className="page-head" style={{ marginBottom: 0 }}>
          <div><h1 className="lead">{table?.title ?? t(`reports.kind_${kind}`)}</h1><p className="lead-help">{t(`reports.about_${kind}`)}</p></div>
          <div className="actions">
            <button className="btn" disabled={!table?.rows.length} onClick={() => table && download(toXlsx(table), fileName(base, "xlsx"))}>{t("reports.excel")}</button>
            <button className="btn quiet" disabled={!table?.rows.length || busy} onClick={pdf}>{t("reports.pdf")}</button>
            <button className="btn quiet" disabled={!table?.rows.length} onClick={() => table && download(toCsv(table), fileName(base, "csv"))}>{t("reports.csv")}</button>
          </div>
        </div>
        <div className="toolbar">
          {kind === "daily"
            ? <Stepper previous={t("att.previousDay")} next={t("att.nextDay")} onPrevious={() => set({ from: addDays(from, -1) })} onNext={() => set({ from: addDays(from, 1) })} nextDisabled={from >= today()}>
                <input type="date" aria-label={t("att.day")} value={from} max={today()} onChange={(e) => e.target.value && set({ from: e.target.value })} /></Stepper>
            : kind === "muster"
              ? <Stepper previous={t("att.previousMonth")} next={t("att.nextMonth")} onPrevious={() => { const d = monthStart(addDays(from, -1)); dates(d, monthEnd(d)); }} onNext={() => { const d = addDays(monthEnd(from), 1); dates(d, monthEnd(d)); }} nextDisabled={addDays(monthEnd(from), 1) > today()}>
                  <input type="month" aria-label={t("reports.month")} value={from.slice(0, 7)} onChange={(e) => e.target.value && dates(`${e.target.value}-01`, monthEnd(`${e.target.value}-01`))} /></Stepper>
              : yearly ? <>
                  <select className="pick-filter" aria-label={t("reports.year")} value={y} onChange={(e) => set({ y: e.target.value })}>
                    {Array.from({ length: 6 }, (_, i) => Number(thisYear.slice(0, 4)) - i).flatMap((n) => [...(kind === "yearly" ? [`${n}-04`] : []), `${n}-01`]).filter((x) => x <= today().slice(0, 7)).map((x) =>
                      <option key={x} value={x}>{x.endsWith("-01") ? x.slice(0, 4) : t("reports.finYear", { from: x.slice(0, 4), to: String(Number(x.slice(0, 4)) + 1) })}</option>)}</select>
                  {kind === "yearly" && <select className="pick-filter" aria-label={t("reports.monthShows")} value={get("show") || "presentDays"} onChange={(e) => set({ show: e.target.value, sort: null, dir: null, hide: null })}>
                    {YEAR_SHOWS.map((k) => <option key={k} value={k}>{t("reports.monthShow", { what: t(YEAR_LABEL[k]) })}</option>)}</select>}
                </>
              : <>
                  <select className="pick-filter" aria-label={t("reports.dates")} value={range} onChange={(e) => (e.target.value ? set({ range: e.target.value, from: null, to: null }) : dates(from, to))}>
                    {(kind === "roster" ? ROSTER_RANGES : RANGES).filter((x) => x !== "pay_period" || period).map((x) => <option key={x} value={x}>{t(`range.${x}`)}</option>)}<option value="">{t("range.custom")}</option></select>
                  <input type="date" aria-label={t("range.from")} value={from} onChange={(e) => e.target.value && dates(e.target.value, to)} />
                  <input type="date" aria-label={t("range.to")} value={to} min={from} max={addDays(from, 61)} onChange={(e) => e.target.value && dates(from, e.target.value)} />
                </>}
          {kind === "employee" ? <EmployeePick id={employeeId} onPick={(id) => set({ employeeId: id })} /> : <GroupFilters department={department} site={site} onChange={set} />}
          <div className="actions end">
            {shown && shown.full.columns.some((c) => c.key) && <details className="columns"><summary className="btn quiet">{t("reports.columns")}{hidden.length > 0 && ` (${shown.table.columns.length}/${shown.full.columns.length})`}</summary>
              <div>{shown.full.columns.filter((c, i) => c.key && i > 0).map((c) => <label key={c.key} className="check"><input type="checkbox" checked={!hidden.includes(c.key!)}
                onChange={(e) => set({ hide: (e.target.checked ? hidden.filter((x) => x !== c.key) : [...hidden, c.key!]).join(",") })} /><span>{c.label}</span></label>)}</div></details>}
            {naming === null ? <button type="button" className="btn quiet" onClick={() => setNaming("")}><Icon name="star" size={16} />{t("reports.keep")}</button>
              : <form className="actions" onSubmit={(e) => { e.preventDefault(); save(); }}>
                  <input className="cell-input" autoFocus aria-label={t("reports.keepName")} placeholder={t("reports.keepName")} title={t("reports.keepHint")} maxLength={40} value={naming} onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setNaming(null)} />
                  <button className="btn quiet" disabled={!naming.trim()}>{t("common.save")}</button></form>}
          </div>
        </div>
        <ErrorNotice error={error} />
        {kind === "employee" && !employeeId && <p className="muted">{t("reports.pickEmployee")}</p>}
        {wait && <p className="muted" role="status">{t("app.loading")}</p>}
        {report && table && (table.rows.length === 0
          ? <div className="panel pad"><p className="muted">{kind === "compare" ? t(report.compared ? "reports.compareSame" : "reports.compareNone", { n: report.compared ?? 0 }) : t("reports.empty")}</p></div>
          : <>
              {figures(report, t, loc).length > 0 && <dl className="strip">{figures(report, t, loc).map(([l, v]) => <div key={l}><dt>{l}</dt><dd>{v}</dd></div>)}</dl>}
              <p className="muted small" style={{ marginBottom: "var(--s2)" }}>{table.subtitle}. {t("reports.rows", { n: table.rows.length })}</p>
              <ReportTable table={table} limit={300} dense={kind === "inout"} sort={{ by: get("sort"), dir: get("dir"), on: (by, dir) => set({ sort: by, dir }) }}
                onOpen={setOpen} openLabel={t(can("attendance.edit") ? "reports.correct" : "att.look")} />
            </>)}
        {open && <DayPanel employeeId={open.employeeId} date={open.date} shifts={shifts} onClose={() => setOpen(null)} onChanged={() => setTurn((n) => n + 1)} />}
      </div>
    </section>
  );
}

export function ReportTable({ table, limit, dense, sort, onOpen, openLabel }: { onOpen?: (d: DayRef) => void; openLabel?: string; table: Table; limit?: number; dense?: boolean; sort?: { by: string; dir: string; on: (by: string, dir: "asc" | "desc") => void } }) {
  const { t } = useI18n();
  const rows = limit ? table.rows.slice(0, limit) : table.rows;
  const cls = (c?: Column) => (c && c.kind !== "text" ? "num" : undefined);
  return (
    <>
      <div className={`table-wrap report-table${dense ? " dense" : ""}`}>
        <table>
          <thead><tr>{table.columns.map((c, i) => (sort && c.key
            ? <SortTh key={i} by={c.key} sort={sort.by} dir={sort.dir} first={c.kind === "text" ? "asc" : "desc"} className={cls(c)} onSort={sort.on}>{c.label}</SortTh>
            : <th key={i} className={cls(c)}>{c.label}</th>))}{onOpen && table.rowDays && <th className="open-day"><span className="visually-hidden">{openLabel}</span></th>}</tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i}>{r.map((v: Cell, j) => { const text = show(v, table.columns[j]?.kind ?? "text"), tone = table.tones?.[i]?.[j];
            const cell = tone && text ? <span className={`${table.columns[j]?.key ? "pill" : "cellmark"} t-${tone}`}>{text}</span> : text, ref = onOpen && text ? table.cellDays?.[i]?.[j] : null;
            return <td key={j} className={cls(table.columns[j])}>{ref ? <button type="button" className="cell-open" title={openLabel} onClick={() => onOpen!(ref)}>{cell}</button> : cell}</td>; })}
            {onOpen && table.rowDays && <td className="open-day">{table.rowDays[i] && <button type="button" className="btn link small" aria-label={`${openLabel}: ${r[1] || r[0]}`} onClick={() => onOpen(table.rowDays![i]!)}>{openLabel}</button>}</td>}</tr>)}</tbody>
        </table>
      </div>
      {limit && table.rows.length > limit && <p className="muted small" style={{ marginTop: "var(--s3)" }}>{t("reports.previewLimit", { n: limit, total: table.rows.length })}</p>}
      {table.foot && <p className="muted small report-foot">{table.foot}</p>}
    </>
  );
}

function EmployeePick({ id, onPick }: { id: string; onPick: (id: string | null) => void }) {
  const { t } = useI18n();
  const [q, setQ] = useState(""), [found, setFound] = useState<EmployeeRow[]>([]), [value, setValue] = useState<EmployeeRow | null>(null);
  useEffect(() => { setValue(null); if (id) api<{ employee: EmployeeRow }>("GET", `/employees/${id}`).then((r) => setValue(r.employee)).catch(() => {}); }, [id]);
  useEffect(() => {
    if (!q.trim()) { setFound([]); return; }
    let stale = false;
    const h = setTimeout(() => { api<{ employees: EmployeeRow[] }>("GET", `/employees?q=${encodeURIComponent(q.trim())}&pageSize=8`).then((r) => { if (!stale) setFound(r.employees); }).catch(() => {}); }, 200);
    return () => { stale = true; clearTimeout(h); };
  }, [q]);
  if (id) return <span className="picked">{value ? `${value.name || value.code} (${value.code})` : t("app.loading")}<button type="button" className="btn link small" onClick={() => { onPick(null); setQ(""); }}>{t("assign.change")}</button></span>;
  return (
    <div className="find-person">
      <div className="search"><Icon name="search" size={16} /><input type="text" aria-label={t("employees.search")} placeholder={t("employees.search")} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {found.length > 0 && <ul className="pick-list">{found.map((x) => <li key={x.id}><button type="button" className="pick" onClick={() => onPick(x.id)}>{x.name || x.code}<span className="sub">{x.code}</span></button></li>)}</ul>}
    </div>
  );
}

/** The print page for a report: no menu, A4, the whole table. The desktop app saves it as PDF; a browser prints it. */
export function PrintReport() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [params] = useSearchParams();
  const kind = params.get("kind") as ReportKind;
  const [table, setTable] = useState<Table | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    const q = new URLSearchParams(params); q.delete("kind");
    api<Report>("GET", `/reports/${kind}?${q}`).then((r) => setTable(arrange(r, params, t, loc).table)).catch(setError);
  }, [params, kind, t, loc]);
  useEffect(() => {
    if (!table) return;
    document.title = table.title;
    document.body.dataset.ready = "1";             // the desktop app waits for this before making the PDF
    if (!window.timsDesktop && !params.has("noprint")) setTimeout(() => window.print(), 300);
  }, [table, params]);
  const wide = (table?.columns.length ?? 0) > 12;
  return (
    <main className={`print-page${wide ? " wide" : ""}`} id="main">
      <style>{`@page { size: A4 ${wide ? "landscape" : "portrait"}; margin: 12mm; }`}</style>
      <ErrorNotice error={error} />
      {table && (
        <>
          <header><h1>{table.title}</h1><p>{table.subtitle}</p>{table.address && <p>{table.address}</p>}</header>
          <ReportTable table={table} dense={kind === "inout"} />
          <footer>{t("reports.printedOn", { when: new Date().toLocaleString(loc, { dateStyle: "medium", timeStyle: "short" }) })}</footer>
        </>
      )}
    </main>
  );
}

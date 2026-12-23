import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import type { Pool } from "pg";
import { z } from "zod";
import { DEFAULT_TENANT_ID } from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { Needs } from "../auth/guard";
import { TimesheetService, type EmployeeView } from "./timesheet.service";
import { Group, absentRuns, inGroup, localToday, totals } from "./timesheet.controller";
import { loadEmployees } from "./load";
import { leaveBalances } from "./leave";
import { plannedDays } from "./roster.controller";

export const REPORTS = ["daily", "weekly", "muster", "late_early", "overtime", "missing", "employee", "compare", "summary", "department", "absent", "inout", "yearly", "leave", "roster"] as const;
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * Report figures. The screen turns them into words in the user's language, and makes the CSV, Excel and PDF
 * files from the same rows, so a preview and its export never differ.
 */
@Controller("reports")
export class ReportsController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(TimesheetService) private readonly ts: TimesheetService) {}

  @Get(":kind") @Needs("reports.view")
  async report(@Param("kind") kindRaw: string, @Query() query: unknown) {
    const kind = parse(z.enum(REPORTS), kindRaw);
    const q = parse(z.object({ from: Day, to: Day, employeeId: z.uuid().optional(), ...Group }).refine((r) => r.from <= r.to, { path: ["to"], message: "before from" }), query);
    const span = Math.round((Date.parse(`${q.to}T00:00:00Z`) - Date.parse(`${q.from}T00:00:00Z`)) / 86_400_000) + 1;
    if (span > (kind === "daily" ? 1 : kind === "yearly" || kind === "leave" ? 366 : 62)) throw new AppError("validation_failed", 400, [{ field: "to", problem: "range_too_long" }]);
    if (kind === "employee" && !q.employeeId) throw new AppError("validation_failed", 400, [{ field: "employeeId", problem: "required" }]);
    const company = (await this.pool.query("SELECT name, coalesce(address, '') address FROM company WHERE tenant_id = $1 ORDER BY created_at LIMIT 1", [DEFAULT_TENANT_ID])).rows[0];
    const head = { kind, from: q.from, to: q.to, company: company?.name ?? "", address: company?.address ?? "", generatedAt: new Date().toISOString(), department: q.department ?? null, site: q.site ?? null };
    if (kind === "yearly" || kind === "leave") {
      const people = (await loadEmployees(this.pool, q.from, q.to)).filter((e) => inGroup(e, q) && (!q.employeeId || e.id === q.employeeId));
      if (kind === "yearly") return { ...head, ...(await this.yearly(people.map((e) => e.id), q.from, q.to)) };
      const balances = await leaveBalances(this.pool, people.map((e) => e.id), Number(q.to.slice(0, 4)), localToday());
      return { ...head, rows: people.flatMap((e) => (balances.get(e.id) ?? []).filter((b) => b.yearlyDays !== null || b.taken > 0)
        .map((b) => ({ code: e.code, name: e.name, department: e.department, type: b.name, carried: b.carried, credited: b.credited, adjusted: b.adjusted, taken: b.taken, left: b.left }))) };
    }
    const computed = await this.ts.compute(q.from, q.to, q.employeeId ? [q.employeeId] : undefined);
    const views = computed.views.filter((v) => inGroup(v.employee, q));
    const shifts = new Map((await this.pool.query("SELECT id, name FROM shift WHERE tenant_id = $1", [DEFAULT_TENANT_ID])).rows.map((s) => [s.id, s.name]));
    const who = (v: (typeof views)[number]) => ({ employeeId: v.employee.id, code: v.employee.code, name: v.employee.name, department: v.employee.department });
    const shiftNames = (ids: string[]) => ids.map((i) => shifts.get(i) ?? "").filter(Boolean).join(" + ");

    switch (kind) {
      case "daily":
      case "employee": {
        const rows = views.flatMap((v) => v.days.filter((d) => d.status !== "not_employed").map((d) => ({
          ...who(v), date: d.date, shift: shiftNames(d.shiftIds), status: d.status, firstIn: d.firstIn, lastOut: d.lastOut,
          workedMinutes: d.workedMinutes, breakMinutes: d.breakMinutes, payableMinutes: d.payableMinutes, lateMinutes: d.lateMinutes,
          earlyMinutes: d.earlyMinutes, otMinutes: d.otMinutes, otApprovedMinutes: d.otApprovedMinutes, dayValue: d.dayValue, leaveValue: d.leaveValue,
          exceptions: d.exceptions.map((e) => e.code), locked: d.locked,
        })));
        return { ...head, rows, totals: kind === "employee" && views[0] ? totals(views[0]) : null };
      }
      case "weekly":
      case "muster":
        return { ...head, rows: views.map((v) => ({ ...who(v),
          days: v.days.map((d) => ({ date: d.date, status: d.status, dayValue: d.dayValue, leaveValue: d.leaveValue, payableMinutes: d.payableMinutes, otMinutes: d.otMinutes })),
          totals: totals(v) })) };
      case "inout":
        return { ...head, rows: views.map((v) => ({ ...who(v), days: v.days.map((d) => ({ date: d.date, status: d.status, firstIn: d.firstIn, lastOut: d.lastOut })) })) };
      case "roster":
        return { ...head, rows: views.map((v) => ({ ...who(v), days: plannedDays(v, computed.loaded).map((d) => ({ date: d.date, employed: d.employed, off: d.off, holiday: d.holiday, leave: d.leave, auto: d.auto, shift: shiftNames(d.shiftIds) })) })) };
      case "summary":
        return { ...head, rows: views.map((v) => ({ ...who(v), ...measures([v]) })) };
      case "department": {
        const by = new Map<string, EmployeeView[]>();
        for (const v of views) { const k = v.employee.department?.trim().toLowerCase() ?? ""; by.set(k, [...(by.get(k) ?? []), v]); }
        return { ...head, rows: [...by.entries()].sort(([a], [b]) => Number(!a) - Number(!b) || a.localeCompare(b))
          .map(([, list]) => ({ department: list[0]!.employee.department?.trim() ?? "", ...measures(list) })) };
      }
      case "absent":
        return { ...head, rows: views.flatMap((v) => absentRuns(v.days).map((x) => ({ ...who(v), ...x }))).sort((a, b) => b.days - a.days || a.code.localeCompare(b.code)) };
      case "late_early":
        return { ...head, rows: views.flatMap((v) => v.days.filter((d) => d.lateMinutes > 0 || d.earlyMinutes > 0).map((d) => ({
          ...who(v), date: d.date, shift: shiftNames(d.shiftIds), firstIn: d.firstIn, lastOut: d.lastOut, lateMinutes: d.lateMinutes, earlyMinutes: d.earlyMinutes }))) };
      case "overtime":
        return { ...head, rows: [
          ...views.flatMap((v) => v.days.filter((d) => d.otMinutes > 0).map((d) => ({
            ...who(v), date: d.date, basis: "day", otKind: d.otKind, payableMinutes: d.payableMinutes, otMinutes: d.otMinutes, otApprovedMinutes: d.otApprovedMinutes }))),
          ...views.flatMap((v) => v.weeks.filter((w) => w.otMinutes > 0).map((w) => ({
            ...who(v), date: w.from, basis: "week", otKind: "normal", payableMinutes: w.payableMinutes, otMinutes: w.otMinutes, otApprovedMinutes: null }))),
        ].sort((a, b) => a.code.localeCompare(b.code) || (a.date < b.date ? -1 : 1)) };
      case "missing":
        return { ...head, rows: views.flatMap((v) => v.days.filter((d) => d.exceptions.some((e) => e.code === "missing_punch")).map((d) => ({
          ...who(v), date: d.date, shift: shiftNames(d.shiftIds), punches: d.punches, status: d.status }))) };
      case "compare": return { ...head, ...(await this.compare(views, q.from, q.to)) };
    }
  }

  /** Up to twelve months, a column for each. Worked out some people at a time, so a large company does not fill the memory. */
  private async yearly(ids: string[], from: string, to: string) {
    const end = to < localToday() ? to : localToday(), rows = [], months: string[] = [];
    for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = nextMonth(m)) months.push(m);
    for (let i = 0; end >= from && i < ids.length; i += 50) {
      for (const v of (await this.ts.compute(from, end, ids.slice(i, i + 50))).views) {
        rows.push({ code: v.employee.code, name: v.employee.name, department: v.employee.department, ...measures([v]),
          months: months.map((m) => {
            const days = v.days.filter((d) => d.date.startsWith(m));
            if (!days.some((d) => d.status !== "not_employed")) return null;           // not here, or still to come
            const { presentDays, absentDays, leaveDays, paidDays, lateDays, payableMinutes, otMinutes } = measures([{ ...v, days, weeks: v.weeks.filter((w) => (w.from < from ? from : w.from).startsWith(m)) }]);
            return { presentDays, absentDays, leaveDays, paidDays, lateDays, payableMinutes, otMinutes };
          }) });
      }
    }
    return { months, rows };
  }

  /**
   * TIMS beside the vendor's own day results, only where they differ. Looks only at the days the vendor's file covers,
   * and only at employees who belong to that system.
   */
  private async compare(views: EmployeeView[], from: string, to: string) {
    const cover = await this.pool.query(`SELECT source_id, to_char(min(day), 'YYYY-MM-DD') a, to_char(max(day), 'YYYY-MM-DD') b FROM vendor_day GROUP BY source_id`);
    const r = await this.pool.query(
      `SELECT e.employee_id, e.source_id, s.name source, to_char(v.day, 'YYYY-MM-DD') "day", to_char(v.first_in, 'YYYY-MM-DD HH24:MI:SS') "in", to_char(v.last_out, 'YYYY-MM-DD HH24:MI:SS') "out", v.status
         FROM enrolment e JOIN source s ON s.id = e.source_id LEFT JOIN vendor_day v ON v.source_id = e.source_id AND v.enrolled = e.enrolled AND v.day BETWEEN $2 AND $3
        WHERE e.state = 'linked' AND e.employee_id = ANY($1) AND e.source_id = ANY($4)`,
      [views.map((v) => v.employee.id), from, to, cover.rows.map((c) => c.source_id)]);
    const days = new Map(r.rows.filter((x) => x.day).map((x) => [`${x.employee_id}|${x.day}`, x]));
    const system = new Map(r.rows.map((x) => [x.employee_id, x]));
    const range = new Map(cover.rows.map((c) => [c.source_id, c]));
    const minute = (t: string | null) => t?.slice(0, 16) ?? null;
    const rows = [];
    let compared = 0;
    for (const v of views) {
      const s = system.get(v.employee.id), c = s && range.get(s.source_id);
      if (!c) continue;
      for (const d of v.days) {
        if (d.date < c.a || d.date > c.b) continue;
        const x = days.get(`${v.employee.id}|${d.date}`);
        const mine = [minute(d.firstIn), minute(d.lastOut)], theirs = [minute(x?.in ?? null), minute(x?.out ?? null)];
        if (!mine[0] && !mine[1] && !theirs[0] && !theirs[1]) continue;
        compared++;
        // one punch: some versions repeat it as the out time
        const same = mine[0] === theirs[0] && (mine[1] === theirs[1] || (!mine[1] && theirs[1] === theirs[0]) || (!theirs[1] && mine[1] === mine[0]));
        if (same) continue;
        const difference = !theirs[0] && !theirs[1] ? "vendor_empty" : !mine[0] && !mine[1] ? "tims_empty" : "times_differ";
        rows.push({ code: v.employee.code, name: v.employee.name, department: v.employee.department, date: d.date, source: s.source, firstIn: d.firstIn, lastOut: d.lastOut,
          vendorIn: x?.in ?? null, vendorOut: x?.out ?? null, vendorStatus: x?.status ?? null, difference });
      }
    }
    return { rows, compared };
  }
}

const nextMonth = (m: string) => (m.endsWith("-12") ? `${Number(m.slice(0, 4)) + 1}-01` : `${m.slice(0, 5)}${String(Number(m.slice(5)) + 1).padStart(2, "0")}`);

/** Totals for one person or a whole department. Attendance is days present out of the days worked, missed or taken as leave. */
function measures(list: EmployeeView[]) {
  const m = { people: list.length, presentDays: 0, absentDays: 0, leaveDays: 0, paidDays: 0, lateDays: 0, lateMinutes: 0, earlyMinutes: 0, payableMinutes: 0, otMinutes: 0, toCheck: 0 };
  let came = 0;
  for (const v of list) {
    const t = totals(v);
    m.presentDays += t.presentDays; m.absentDays += t.absentDays; m.leaveDays += t.leaveDays; m.paidDays += t.paidDays; m.lateDays += t.lateDays;
    m.lateMinutes += t.lateMinutes; m.earlyMinutes += t.earlyMinutes; m.payableMinutes += t.payableMinutes; m.otMinutes += t.otMinutes; m.toCheck += t.exceptions + t.waiting;
    came += v.days.filter((d) => d.payableMinutes > 0).length;
  }
  const due = m.presentDays + m.absentDays + m.leaveDays;
  return { ...m, attendance: due ? Math.round((m.presentDays / due) * 1000) / 10 : null, averageMinutes: came ? Math.round(m.payableMinutes / came) : 0 };
}

import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import type { Pool } from "pg";
import { z } from "zod";
import { DEFAULT_TENANT_ID } from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { Needs } from "../auth/guard";
import { TimesheetService } from "./timesheet.service";
import { totals } from "./timesheet.controller";

export const REPORTS = ["daily", "weekly", "muster", "late_early", "overtime", "missing", "employee"] as const;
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
    const q = parse(z.object({ from: Day, to: Day, employeeId: z.uuid().optional() }).refine((r) => r.from <= r.to, { path: ["to"], message: "before from" }), query);
    const span = Math.round((Date.parse(`${q.to}T00:00:00Z`) - Date.parse(`${q.from}T00:00:00Z`)) / 86_400_000) + 1;
    if (span > (kind === "daily" ? 1 : 62)) throw new AppError("validation_failed", 400, [{ field: "to", problem: "range_too_long" }]);
    if (kind === "employee" && !q.employeeId) throw new AppError("validation_failed", 400, [{ field: "employeeId", problem: "required" }]);
    const { views } = await this.ts.compute(q.from, q.to, q.employeeId ? [q.employeeId] : undefined);
    const shifts = new Map((await this.pool.query("SELECT id, name FROM shift WHERE tenant_id = $1", [DEFAULT_TENANT_ID])).rows.map((s) => [s.id, s.name]));
    const company = (await this.pool.query("SELECT name FROM company WHERE tenant_id = $1 LIMIT 1", [DEFAULT_TENANT_ID])).rows[0]?.name ?? "";
    const who = (v: (typeof views)[number]) => ({ code: v.employee.code, name: v.employee.name, department: v.employee.department });
    const shiftNames = (ids: string[]) => ids.map((i) => shifts.get(i) ?? "").filter(Boolean).join(" + ");
    const head = { kind, from: q.from, to: q.to, company, generatedAt: new Date().toISOString() };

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
    }
  }
}

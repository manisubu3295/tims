/** Salary inputs and results. Money and quantities travel as decimal text ("612.50"), never as floating-point numbers. */
import type { DayResult, WeekResult } from "../timesheet/types";

export type SalaryType = "monthly" | "daily" | "hourly" | "piece";
export const SALARY_TYPES: readonly SalaryType[] = ["monthly", "daily", "hourly", "piece"];
export type PayFrequency = "weekly" | "biweekly" | "semi_monthly" | "monthly" | "custom";

/** Monthly items in a run shorter than a month: every run, shared across the month's runs, or only its first or last run. */
export type Timing = "every_run" | "split" | "first_run" | "last_run";
export type Rounding = "paise" | "rupee" | "rupee_up" | "rupee_down";
export type ComponentType = "earning" | "deduction" | "info"; // info: shown (such as an employer's share), not part of pay

export interface Component {
  code: string;            // the name formulas use
  name: string;
  type: ComponentType;
  formula: string;
  /** the number the formula calls `value`; can be overridden for one employee */
  value: string | null;
  rounding: Rounding;
  timing: Timing;
  showOnPayslip: boolean;
}

export interface Structure {
  id: string;
  name: string;
  components: Component[]; // in order: a formula may use only the ones before it
  /** what a monthly salary is divided by to get a day's pay */
  dayBasis: "period" | "fixed" | "working";
  fixedDays: string;       // dayBasis fixed, such as "26"
  hoursPerDay: string;
  paidWeeklyOff: boolean;
  paidHoliday: boolean;
  otRates: { normal: string; off: string; holiday: string }; // multiples of the hourly rate
}

/** What one employee is paid from a date on. */
export interface SalaryTerms {
  effectiveFrom: string;
  type: SalaryType;
  amount: string;                  // per month, day or hour; ignored for piece work
  structure: Structure;
  values: Record<string, string>;  // component code -> this employee's `value`
  fields: Record<string, string>;  // custom fields, usable in formulas
}

export interface SalaryInput {
  employeeId: string;
  from: string;
  to: string;
  frequency: PayFrequency;
  /** this run's place among the runs paid in the same calendar month */
  run: { index: number; count: number };
  terms: SalaryTerms[];
  days: DayResult[];               // the approved timesheet
  weeks: WeekResult[];
  /** days another approved run already paid (an employee who changed pay group) */
  paidElsewhere: string[];
  weeklyOt: { needsApproval: boolean; approved: boolean };
  /** working days per calendar month "YYYY-MM", and for the period as "period"; used by dayBasis working */
  workingDays: Record<string, number>;
  pieceAmount: string | null;      // null: HR has not entered it
}

export interface OneOff { id: string; type: "earning" | "deduction"; name: string; amount: string; reason: string }
export interface AdvanceDue { id: string; name: string; perRun: string; balance: string; skipped: boolean }

export interface Working { from: string; to: string; formula: string; values: Record<string, string>; result: string }
export interface PayLine {
  kind: "component" | "one_off" | "advance" | "adjustment";
  code: string;                    // component code, or the id of the one-off or advance, or the original date
  name: string;
  type: ComponentType;
  amount: string;                  // never negative for one-offs, advances and adjustments; the type says which way
  show: boolean;
  working: Working[];
  note?: string | null;
  reducedFrom?: string;            // the full amount, when the deduction was cut so that pay stops at zero
}

export const SALARY_ISSUES = [
  "no_salary", "days_without_salary", "formula_error", "negative_pay", "pay_stopped_at_zero", "piece_missing", "salary_change_check",
  "ot_unapproved", "weekly_ot_unapproved", "weekly_ot_split_week", "waiting_days", "adjustment_without_payslip", "days_not_paid",
] as const;
export type SalaryIssueCode = (typeof SALARY_ISSUES)[number];
/** These stop approval; the others are shown for HR to check. */
export const BLOCKING_SALARY: readonly SalaryIssueCode[] = ["formula_error", "negative_pay", "piece_missing"];
export interface SalaryIssue { code: SalaryIssueCode; detail?: Record<string, string> }

export interface PayslipResult {
  lines: PayLine[];
  gross: string;
  deductions: string;
  net: string;
  facts: Record<string, string>;   // whole-period attendance figures shown on the payslip
  issues: SalaryIssue[];
}

/** A locked day or week that later punches changed. */
export interface LateChange { originalDay: string; day?: DayResult; week?: WeekResult }

/** Timesheet rules and results. All times are wall-clock ("YYYY-MM-DD HH:MM:SS"), never converted between zones. */

export type Pairing = "first_last" | "alternate" | "direction";
export const PAIRINGS: readonly Pairing[] = ["first_last", "alternate", "direction"];

export interface BreakRule {
  id: string;
  name: string;
  /** fixed: a clock window (13:00 to 13:30); allowance: so many minutes at any time */
  kind: "fixed" | "allowance";
  start?: string | null;   // "HH:MM", fixed only
  end?: string | null;     // "HH:MM", fixed only
  minutes?: number | null; // allowance only
  paid: boolean;
  /** measured: from the gaps between punches (needs alternate or direction pairing); auto: deducted after `afterMinutes` of work */
  mode: "measured" | "auto";
  afterMinutes?: number | null;
  graceMinutes: number;
  /** what to do with time beyond the allowance (after grace) */
  extra: "ignore" | "deduct" | "exception";
}

export interface Shift {
  id: string;
  name: string;
  start: string;              // "HH:MM"
  end: string;                // "HH:MM"
  crossesMidnight: boolean;
  graceLateMinutes: number;
  graceEarlyMinutes: number;
  fullDayMinutes: number;     // payable minutes for a full day
  halfDayMinutes: number;     // payable minutes for a half day
  earlyWindowMinutes: number; // how early before start a punch still belongs to the shift
  lateWindowMinutes: number;  // how late after end a punch still belongs to the shift
  breaks: BreakRule[];
}

export interface OvertimeRules {
  minMinutes: number;
  roundingMinutes: number;        // round down to this unit; 1 = no rounding
  basis: "daily" | "weekly";
  weeklyThresholdMinutes: number; // weekly basis only
  requireApproval: boolean;
  /** Overtime beyond a limit is never cut: a day over it goes to HR and needs approval; a week over it is shown before the period is approved. */
  maxDailyMinutes?: number | null;
  maxWeeklyMinutes?: number | null;
}

export interface Rules {
  repeatGapMinutes: number;
  dayChangeTime: string;          // "HH:MM": staff with no shift; a punch before it belongs to the previous day
  missingPunch: "exception" | "half_day" | "absent";
  weekStart: number;              // 1 = Monday ... 7 = Sunday
  weeklyOffDays: number[];        // 0 = Sunday ... 6 = Saturday
  offDayWork: "overtime" | "extra_day";
  holidayWork: "overtime" | "extra_day";
  overtime: OvertimeRules;
  longDayMinutes: number;         // a span longer than this goes to exceptions (two shifts? a forgotten punch?)
  noShiftFullDayMinutes: number;
  noShiftHalfDayMinutes: number;
}

export const DEFAULT_RULES: Rules = {
  repeatGapMinutes: 2,
  dayChangeTime: "04:00",
  missingPunch: "exception",
  weekStart: 1,
  weeklyOffDays: [0],
  offDayWork: "overtime",
  holidayWork: "overtime",
  overtime: { minMinutes: 30, roundingMinutes: 30, basis: "daily", weeklyThresholdMinutes: 48 * 60, requireApproval: true, maxDailyMinutes: null, maxWeeklyMinutes: null },
  longDayMinutes: 16 * 60,
  noShiftFullDayMinutes: 8 * 60,
  noShiftHalfDayMinutes: 4 * 60,
};

export type DayPlan =
  | { kind: "fixed"; shifts: Shift[] }        // one shift, or two for an assigned double shift
  | { kind: "auto"; candidates: Shift[] }     // nearest first punch chooses
  | { kind: "none" };                         // no shift: the day runs from the day-change time

export interface LeaveDay { typeId: string; name: string; paid: boolean; half: boolean }

/** What HR decided for one day. Every override carries a reason, kept by the caller. */
export interface DayOverride {
  status?: "present" | "half_day" | "absent";
  shiftId?: string;          // resolved by the caller into the plan
  otApprovedMinutes?: number;
  acceptExceptions?: boolean; // "accept as calculated" for warnings that do not block a result
}

export interface DayInput {
  date: string;
  plan: DayPlan;
  rules: Rules;
  holiday?: { name: string } | null;
  leave?: LeaveDay | null;
  /** latest wall-clock time up to which this employee's machines are known complete; null = nothing read yet */
  completeUntil: string | null;
  override?: DayOverride | null;
}

export interface PunchIn {
  id: string;                 // raw punch id, or "c:<correction id>" for a punch HR added
  at: string;
  machineId: string | null;
  direction: "in" | "out" | null;
  pairing: Pairing;
  added?: boolean;
}

export interface EmployeeInput {
  employeeId: string;
  joinedOn: string | null;
  leftOn: string | null;
  days: DayInput[];           // the dates to report, in order, whole weeks for weekly overtime
  /** the days just before and after, with their own shifts; without them the first and last day's plan is assumed */
  before?: DayInput;
  after?: DayInput;
  punches: PunchIn[];         // including at least one day before the first date and after the last
}

export type DayStatus =
  | "present" | "half_day" | "absent" | "exception" | "waiting"
  | "weekly_off" | "holiday" | "leave" | "not_employed";

export const EXCEPTION_CODES = [
  "missing_punch", "direction_mismatch", "mixed_pairing", "break_needs_alternate", "long_break",
  "long_day", "punch_outside_shift", "leave_with_punches", "punch_after_leaving", "auto_shift_tie", "ot_over_limit",
] as const;
export type ExceptionCode = (typeof EXCEPTION_CODES)[number];
/** Exceptions that leave no usable result: HR must add a punch or set the day. */
export const BLOCKING: readonly ExceptionCode[] = ["missing_punch", "direction_mismatch", "mixed_pairing", "break_needs_alternate", "leave_with_punches"];

export interface DayException { code: ExceptionCode; detail?: Record<string, string | number> }

export interface DayResult {
  date: string;
  status: DayStatus;
  /** attendance value: present 1, half day 0.5; an assigned double shift counts each shift */
  dayValue: number;
  leaveValue: number;           // 1 or 0.5 when on leave
  leavePaid: boolean | null;
  shiftIds: string[];
  firstIn: string | null;
  lastOut: string | null;
  punches: string[];            // the times used, after repeats were removed
  repeatsIgnored: number;
  workedMinutes: number;        // time between paired punches
  breakMinutes: number;         // break taken (measured) or deducted (automatic)
  payableMinutes: number;
  lateMinutes: number;
  earlyMinutes: number;
  otMinutes: number;            // calculated
  otApprovedMinutes: number | null;
  otKind: "normal" | "off" | "holiday" | null;
  holiday: string | null;
  weeklyOff: boolean;
  exceptions: DayException[];
  overridden: boolean;
}

export interface WeekResult { from: string; to: string; payableMinutes: number; otMinutes: number }

export interface EmployeeResult { employeeId: string; days: DayResult[]; weeks: WeekResult[] }

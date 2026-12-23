/** The only way the interface talks to TIMS: the versioned HTTP API. No business rules live here. */
export const API = "/api/v1";

export class ApiError extends Error {
  constructor(public readonly code: string, public readonly status: number, public readonly details?: unknown) {
    super(code);
  }
  /** Field-level problems from a validation error, keyed by field path. */
  fieldProblems(): Record<string, string> {
    const out: Record<string, string> = {};
    if (Array.isArray(this.details)) {
      for (const d of this.details as { field?: string; problem?: string }[]) if (d.field) out[d.field] = d.problem ?? "invalid";
    }
    return out;
  }
}

type Listener = (e: ApiError) => void;
const signedOutListeners = new Set<Listener>();
export function onSignedOut(l: Listener) { signedOutListeners.add(l); return () => signedOutListeners.delete(l); }

export async function api<T = unknown>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API + path, {
      method,
      credentials: "same-origin",
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-tims-request": "1" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new ApiError("network", 0, String(e));
  }
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; details?: unknown } } | null)?.error;
    const e = new ApiError(err?.code ?? "unexpected", res.status, err?.details ?? text.slice(0, 500));
    if (res.status === 401 && path !== "/auth/login" && path !== "/auth/recover") signedOutListeners.forEach((l) => l(e));
    throw e;
  }
  return data as T;
}

export interface Me {
  id: string; username: string; displayName: string; role: "admin" | "hr" | "supervisor" | "viewer";
  salaryAccess: boolean; language: "en" | "ta"; mustChangePassword: boolean; permissions: string[];
}
export interface UserRow {
  id: string; username: string; displayName: string; role: "admin" | "hr" | "supervisor" | "viewer"; salaryAccess: boolean;
  language: "en" | "ta"; mustChangePassword: boolean; disabledAt: string | null; lockedUntil: string | null;
  lastLoginAt: string | null; createdAt: string;
}
export interface AuditRow { id: number; at: string; username: string | null; action: string; entity: string | null; detail: Record<string, unknown> }

/** File endings for a file picker. Phones and tablets grey out endings they do not know, such as .mdb,
 *  so there every file can be chosen; the server checks what is really inside. */
export function pickerTypes(endings: string, touch = window.matchMedia("(pointer: coarse)").matches): string | undefined {
  return touch ? undefined : endings;
}

/** Upload a file as a raw body, with progress. fetch() cannot report upload progress, so this uses XHR. */
export function uploadFile<T>(path: string, file: File, onProgress: (fraction: number) => void): Promise<T> {
  return sendBody<T>(path, file, file.name, (sent) => onProgress(file.size ? sent / file.size : 1));
}

export const PART_BYTES = 8 * 1024 * 1024;

/** An attendance file. A large one goes in parts, because a connection in front of TIMS may refuse one large request. */
export async function uploadAttendance<T>(sourceId: string, file: File, onProgress: (fraction: number) => void): Promise<T> {
  if (file.size <= PART_BYTES) return uploadFile<T>(`/uploads?sourceId=${sourceId}`, file, onProgress);
  const { id } = await api<{ id: string }>("POST", "/uploads/parts");
  for (let at = 0; at < file.size; at += PART_BYTES) {
    for (let attempt = 1; ; attempt++) {
      try { await sendBody(`/uploads/parts/${id}?offset=${at}`, file.slice(at, at + PART_BYTES), file.name, (sent) => onProgress((at + sent) / file.size)); break; }
      catch (e) {
        const passing = e instanceof ApiError && (e.code === "network" || e.code === "upload_interrupted" || e.status >= 502);
        if (!passing || attempt === 3) throw e;
        await new Promise((r) => setTimeout(r, attempt * 1000));
      }
    }
  }
  return sendBody<T>(`/uploads/parts/${id}/finish?size=${file.size}&sourceId=${sourceId}`, null, file.name, () => {});
}

function sendBody<T>(path: string, body: Blob | null, name: string, onSent: (bytes: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("POST", API + path);
    if (body) x.setRequestHeader("content-type", "application/octet-stream");
    x.setRequestHeader("x-tims-request", "1");
    x.setRequestHeader("x-file-name", encodeURIComponent(name));
    x.upload.onprogress = (e) => { onSent(e.loaded); };
    x.onerror = () => reject(new ApiError("network", 0, "upload failed"));
    x.onload = () => {
      let data: unknown = null;
      try { data = x.responseText ? JSON.parse(x.responseText) : null; } catch { /* non-JSON */ }
      if (x.status >= 200 && x.status < 300) return resolve(data as T);
      const err = (data as { error?: { code?: string; details?: unknown } } | null)?.error;
      // a refusal without a TIMS code comes from something in front of TIMS, such as a tunnel or proxy
      const e = new ApiError(err?.code ?? (x.status === 413 ? "connection_too_small" : "unexpected"), x.status, err?.details);
      if (x.status === 401) signedOutListeners.forEach((l) => l(e));
      reject(e);
    };
    x.send(body);
  });
}

/* ---------- Phase 2: punches ---------- */

export interface Mapping {
  hasHeader: boolean; enrolled: number; datetime: number | null; date: number | null; time: number | null;
  code: number | null; name: number | null; machine: number | null; direction: number | null; dateOrder: "DMY" | "MDY" | "YMD";
}
export interface Container { name: string; rows: number }
export type Inspect =
  | { format: "access"; profile: "essl" | "zkteco"; tables: Container[];
      summary: { punches: number; rowsRead: number; rejectedCount: number; people: number; first: string | null; last: string | null;
                 machines: { key: string; name: string | null; serial: string | null; punches: number }[] } }
  | { format: "text" | "excel" | "access"; profile: null; containers: Container[]; container: string | null; columns: string[];
      hasHeader: boolean; sample: string[][]; suggested: Mapping; remembered: boolean; encoding?: string };
export interface InspectResponse { upload: { id: string; fileName?: string; size?: number }; inspect: Inspect | null; problem?: { code: string; details?: unknown } }
export interface SourceRow { id: string; name: string; no: number; machines: number; unlinked: number; lastImport: string | null }
export interface MachineRow {
  id: string; name: string; serial: string | null; site: string | null; status: "included" | "ignored"; sourceId: string; sourceName: string;
  punches: number; lastPunch: string | null; vendorKeys: string[] | null; pairing: "first_last" | "alternate" | "direction"; completeUntil: string | null; reviewed: boolean;
}
export type MachineChoice = { machineId: string } | { newName: string } | { ignore: true };
export interface Preview {
  source: { id: string; name: string };
  file: { name: string; first: string | null; last: string | null; rowsRead: number; punches: number; rejectedCount: number;
          rejected: { row: number; reason: string; value?: string }[]; profile: string | null; format: string };
  range: { from: string; to: string } | null;
  coverage: { none: boolean; startsBefore: boolean; endsAfter: boolean };
  machines: { key: string; name: string | null; serial: string | null; punches: number; first: string | null; last: string | null;
    resolution: { kind: "serial" | "linked" | "chosen" | "new" | "needed"; machineId?: string; machineName?: string; ignored?: boolean; otherSource?: string | null } }[];
  needsMachineChoice: boolean;
  counts: { inRange: number; new: number; alreadyStored: number; outside: number; duplicates: number; ignored: number; employees: number };
  matching: { linked: number; create: number; suggested: number; unmatched: number; ambiguous: number };
  resignedPunching: { enrolled: string; code: string | null; name: string | null; leftOn: string | null; lastPunch: string }[];
  sample: { at: string; enrolled: string; inFile: boolean; code: string | null; name: string | null; machine: string | null; direction: string | null }[];
}
export interface ImportResult {
  importId: string; seconds: number; employeesCreated: number; resignedPunching: number; first: string | null; last: string | null;
  counts: { inRange: number; added: number; alreadyStored: number; ignored: number; outside: number; duplicates: number; rejected: number };
  enrolments: Record<string, number>;
}
export interface ImportRow {
  id: string; fileName: string | null; format: string | null; profile: string | null; sourceName: string; byName: string | null;
  rangeFrom: string | null; rangeTo: string | null; rowsRead: number; rowsRejected: number; inRange: number; added: number;
  alreadyStored: number; employeesCreated: number; firstPunch: string | null; lastPunch: string | null; finishedAt: string;
}
export interface EmployeeRow {
  id: string; code: string; name: string; status: "active" | "left"; department: string | null; joinedOn: string | null; leftOn: string | null;
  nameMissing: boolean; numbers: { sourceId: string; source: string; enrolled: string }[]; lastPunch: string | null; site: string | null; payGroupId: string | null;
}
export interface EnrolmentRow {
  sourceId: string; sourceName: string; enrolled: string; state: "suggested" | "unmatched" | "ambiguous";
  suggestedId: string | null; suggestedCode: string | null; suggestedName: string | null;
  people: { code: string | null; name: string | null; status: string | null }[]; punches: number; lastPunch: string | null;
}
export interface PunchRow { id: string; at: string; enrolled: string; direction: string | null; machineId: string; machine: string; employeeId: string | null; code: string | null; name: string | null }
export interface Summary {
  punches: number; machines: number; employees: number; openNumbers: number; missingNames: number; lastPunch: string | null;
  lastImport: { at: string; added: number; source: string; fileName: string | null; lastPunch: string | null } | null;
}

/* ---------- Phase 3: timesheets ---------- */

export type DayStatus = "present" | "half_day" | "absent" | "exception" | "waiting" | "weekly_off" | "holiday" | "leave" | "not_employed";
export interface DayException { code: string; detail?: Record<string, unknown> }
export interface Day {
  date: string; status: DayStatus; dayValue: number; leaveValue: number; leavePaid: boolean | null; shiftIds: string[];
  firstIn: string | null; lastOut: string | null; punches: string[]; repeatsIgnored: number; workedMinutes: number; breakMinutes: number;
  payableMinutes: number; lateMinutes: number; earlyMinutes: number; otMinutes: number; otKind: "normal" | "off" | "holiday" | null;
  otApprovedMinutes: number | null; holiday: string | null; weeklyOff: boolean; exceptions: DayException[]; overridden: boolean; locked: boolean;
}
export interface Week { from: string; to: string; payableMinutes: number; otMinutes: number }
export interface Totals {
  paidDays: number; presentDays: number; absentDays: number; leaveDays: number; payableMinutes: number; otMinutes: number; otApprovedMinutes: number;
  lateMinutes: number; earlyMinutes: number; lateDays: number; exceptions: number; waiting: number; weeklyOffs: number; holidays: number;
}
export interface Who { id: string; code: string; name: string; department: string | null; site: string | null; payGroupId: string }
export interface TimesheetRow { employee: Who; days: Day[]; weeks: Week[]; totals: Totals }
export interface TimesheetPage { from: string; to: string; total: number; page: number; pageSize: number; counts: Record<string, number>; employees: TimesheetRow[] }
export interface Correction {
  id: string; day: string; kind: "add_punch" | "ignore_punch" | "set_status" | "set_shift" | "approve_ot" | "accept";
  punchAt: string | null; direction: "in" | "out" | null; rawPunchId: string | null; status: string | null; shiftId: string | null;
  otMinutes: number | null; reason: string; byName: string; createdAt: string; revokedAt: string | null; revokedByName: string | null;
}
export interface Adjustment { id: string; originalDay: string; delta: Record<string, number | string>; createdAt: string; carriedFrom: string | null; carriedTo: string | null }
export interface EmployeeTimesheet {
  employee: Who | null; days: Day[]; weeks: Week[]; totals: Totals | null;
  punches: { id: string; at: string; machine: string; direction: string | null; ignored: boolean }[];
  corrections: Correction[]; adjustments: Adjustment[]; leave: { id: string; day: string; type: string; paid: boolean; half: boolean; reason: string | null }[];
}
export interface ExceptionItem { employee: Who; date: string; status: DayStatus; exceptions: DayException[]; punches: string[]; shiftIds: string[]; blocking: boolean }
export interface LowPunch { machineId: string; machine: string; day: string; punches: number; usual: number }

export interface BreakRule {
  id?: string; name: string; kind: "fixed" | "allowance"; start?: string | null; end?: string | null; minutes?: number | null; paid: boolean;
  mode: "measured" | "auto"; afterMinutes?: number | null; graceMinutes: number; extra: "ignore" | "deduct" | "exception";
}
export interface Shift {
  id: string; name: string; start: string; end: string; crossesMidnight: boolean; graceLateMinutes: number; graceEarlyMinutes: number;
  fullDayMinutes: number; halfDayMinutes: number; earlyWindowMinutes: number; lateWindowMinutes: number; breaks: BreakRule[]; active: boolean;
}
export interface Assignment {
  id: string; scope: "company" | "site" | "department" | "employee"; scopeValue: string; kind: "fixed" | "double" | "rotation" | "auto";
  shiftIds: string[]; rotationStart: string | null; effectiveFrom: string; effectiveTo: string | null; employeeLabel: string | null;
}
export interface Rules {
  repeatGapMinutes: number; dayChangeTime: string; missingPunch: "exception" | "half_day" | "absent"; weekStart: number; weeklyOffDays: number[];
  offDayWork: "overtime" | "extra_day"; holidayWork: "overtime" | "extra_day"; longDayMinutes: number; noShiftFullDayMinutes: number; noShiftHalfDayMinutes: number;
  overtime: { minMinutes: number; roundingMinutes: number; basis: "daily" | "weekly"; weeklyThresholdMinutes: number; requireApproval: boolean; maxDailyMinutes: number | null; maxWeeklyMinutes: number | null };
}
export type Scope = "company" | "site" | "department" | "employee";
export interface RuleHistory { id: string; scope: Scope; scopeValue: string; effectiveFrom: string; employeeLabel: string | null;
  rules: Partial<Omit<Rules, "overtime">> & { overtime?: Partial<Rules["overtime"]> } }
export interface SuggestedShift { start: string; end: string; crossesMidnight: boolean; days: number; people: number; share: number; exists: boolean }
export interface LeaveType { id: string; name: string; paid: boolean; halfAllowed: boolean; yearlyDays: number | null; active: boolean;
  accrual: "yearly" | "monthly"; carryMax: number | null; balanceFrom: number | null }
export interface LeaveBalance { typeId: string; name: string; yearlyDays: number | null; carried: number; credited: number; adjusted: number; taken: number; left: number | null }
export interface LeaveChange { id: string; type: string; days: number; reason: string; byName: string; createdAt: string }
export interface Holiday { id: string; day: string; name: string; site: string | null }
export type Frequency = "weekly" | "biweekly" | "semi_monthly" | "monthly" | "custom";
export interface PayGroup { id: string; name: string; frequency: Frequency; weekStart: number; monthStart: number; isDefault: boolean;
  anchor: string | null; payDayOffset: number; customPeriods: { from: string; to: string }[] }

/* ---------- Phase 4: salary. Money is always decimal text, never a JavaScript number. ---------- */

export interface SalaryPeriod { lockId: string; from: string; to: string; payDay: string; runId: string | null; status: "draft" | "approved" | null; net: string; employees: number; paid: number }
export interface SalaryRun { id: string; payGroup: string; from: string; to: string; payDay: string; status: "draft" | "approved"; weeklyOtApproved: boolean }
export interface RunTotals { employees: number; gross: string; deductions: string; net: string; blocked: number; warned: number; paid: number }
export interface RunDetail { run: SalaryRun; totals: RunTotals; history: { at: string; byName: string; reason: string }[]; weeklyOtPeople: number }
export interface Working { from: string; to: string; formula: string; values: Record<string, string>; result: string }
export interface PayLine { kind: "component" | "one_off" | "advance" | "adjustment"; code: string; name: string; type: "earning" | "deduction" | "info"; amount: string; show: boolean; working: Working[]; note?: string | null; reducedFrom?: string }
export interface SalaryIssue { code: string; detail?: Record<string, string> }
export interface Payslip { id: string; employeeId: string; code: string; name: string; department: string | null; gross: string; deductions: string; net: string; blocking: number; warnings: number;
  paidOn: string | null; paidMethod: string | null; result: { lines: PayLine[]; facts: Record<string, string>; issues: SalaryIssue[] } }
export interface PayslipPage { total: number; page: number; pageSize: number; payslips: Payslip[] }
export interface Register { company: string; address: string; run: SalaryRun; totals: RunTotals; payslips: Payslip[] }
export interface SalaryComponent { id: string; code: string; name: string; type: string; preset: string; presetOf: string | null; formula: string; value: string | null; rounding: string; timing: string; showOnPayslip: boolean; active: boolean; sample: boolean }
export interface SalaryStructure { id: string; name: string; dayBasis: string; fixedDays: string; hoursPerDay: string; paidWeeklyOff: boolean; paidHoliday: boolean; otRateNormal: string; otRateOff: string; otRateHoliday: string; active: boolean; employees: number; componentIds: string[] }
export interface SalarySetup { components: SalaryComponent[]; structures: SalaryStructure[]; fields: { id: string; code: string; name: string }[]; variables: { time: string[]; fixed: string[] } }
export interface PeriodRow { from: string; to: string; lock: { id: string; lockedAt: string; byName: string; overrideReason: string | null } | null }
export interface PeriodCheck {
  from: string; to: string; employees: number; exceptions: number; waitingDays: number; otToApprove: number; locked: boolean; lockId: string | null;
  waitingMachines: { id: string; name: string; completeUntil: string | null }[];
  overWeekly: { code: string; name: string; from: string; otMinutes: number; limit: number }[];
}
export interface ChecklistItem { item: string; confirmed: boolean; updatedAt?: string; byName?: string | null }

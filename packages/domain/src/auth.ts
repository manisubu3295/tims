/** Roles and permissions. Checked in the API; the interface only hides what the API would refuse. */
export const ROLES = ["admin", "hr", "supervisor", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  "attendance.view",
  "attendance.edit",
  "attendance.plan",      // the shift roster and leave balances
  "attendance.approve",
  "reports.view",
  "machines.view",
  "machines.manage",
  "punches.import",
  "employees.manage",
  "salary.view",
  "salary.run",
  "settings.manage",
  "users.manage",
  "audit.view",
  "backup.manage",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const BASE: Record<Role, readonly Permission[]> = {
  admin: PERMISSIONS,
  // HR uploads attendance files and matches employees (the manual path must work without an Admin)
  hr: ["attendance.view", "attendance.edit", "attendance.plan", "attendance.approve", "reports.view", "machines.view", "punches.import", "employees.manage"],
  // a small app: reports, correcting a day, and uploading a file
  supervisor: ["attendance.view", "attendance.edit", "reports.view", "machines.view", "punches.import"],
  viewer: ["attendance.view", "reports.view", "machines.view"],
};

/** Salary access is a separate switch per user. It is never available to Supervisor or Viewer. */
export function permissionsFor(role: Role, salaryAccess: boolean): Set<Permission> {
  const p = new Set<Permission>(BASE[role]);
  if (role === "hr" && salaryAccess) { p.add("salary.view"); p.add("salary.run"); }
  if (role === "admin") { p.add("salary.view"); p.add("salary.run"); }
  return p;
}

export function salaryAccessAllowed(role: Role): boolean {
  return role === "admin" || role === "hr";
}

/** Password rules: long enough to resist guessing, no composition rules (they push people to weak patterns). */
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
export type PasswordProblem = "too_short" | "too_long" | "same_as_username" | "too_simple";
export function checkPassword(password: string, username: string): PasswordProblem | null {
  if (password.length < PASSWORD_MIN) return "too_short";
  if (password.length > PASSWORD_MAX) return "too_long";
  if (password.trim().toLowerCase() === username.trim().toLowerCase()) return "same_as_username";
  if (new Set(password).size < 4) return "too_simple";
  return null;
}

/** Username: lower-case letters, digits, dot, dash, underscore; 3-32 chars. */
export function normaliseUsername(u: string): string | null {
  const v = u.trim().toLowerCase();
  return /^[a-z0-9._-]{3,32}$/.test(v) ? v : null;
}

/** Lockout after repeated failures. */
export const LOCKOUT = { maxFailures: 5, lockMinutes: 15 } as const;
export function lockedUntilAfterFailure(failures: number, now: Date): Date | null {
  return failures >= LOCKOUT.maxFailures ? new Date(now.getTime() + LOCKOUT.lockMinutes * 60_000) : null;
}

/** Idle sessions expire. Absolute limit stops a session living forever on a shared office PC. */
export const SESSION = { idleMinutes: 30, absoluteHours: 12 } as const;
export function sessionExpired(createdAt: Date, lastSeenAt: Date, now: Date): boolean {
  return now.getTime() - lastSeenAt.getTime() > SESSION.idleMinutes * 60_000 ||
         now.getTime() - createdAt.getTime() > SESSION.absoluteHours * 3_600_000;
}

/** Recovery code format: 5 groups of 5 from an unambiguous alphabet (no 0/O, 1/I/L). */
export const RECOVERY_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export function formatRecoveryCode(randomBytes: Uint8Array): string {
  if (randomBytes.length < 25) throw new Error("need 25 random bytes");
  let s = "";
  for (let i = 0; i < 25; i++) {
    s += RECOVERY_ALPHABET[randomBytes[i]! % RECOVERY_ALPHABET.length];
    if (i % 5 === 4 && i < 24) s += "-";
  }
  return s;
}
export function normaliseRecoveryCode(input: string): string {
  const raw = input.toUpperCase().replace(/[^0-9A-Z]/g, "");
  return raw.replace(/(.{5})(?=.)/g, "$1-");
}

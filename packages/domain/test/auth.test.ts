import { describe, it, expect } from "vitest";
import {
  permissionsFor, salaryAccessAllowed, checkPassword, normaliseUsername, lockedUntilAfterFailure,
  sessionExpired, formatRecoveryCode, normaliseRecoveryCode, RECOVERY_ALPHABET, canImport,
} from "../src";

describe("permissions", () => {
  it("admin has everything including salary", () => {
    const p = permissionsFor("admin", false);
    expect(p.has("users.manage")).toBe(true);
    expect(p.has("salary.run")).toBe(true);
  });
  it("hr has attendance and reports but not users or settings", () => {
    const p = permissionsFor("hr", false);
    expect(p.has("attendance.approve")).toBe(true);
    expect(p.has("reports.view")).toBe(true);
    expect(p.has("users.manage")).toBe(false);
    expect(p.has("settings.manage")).toBe(false);
    expect(p.has("salary.view")).toBe(false);
    expect(p.has("punches.import")).toBe(true);
    expect(p.has("employees.manage")).toBe(true);
    expect(p.has("machines.manage")).toBe(false);
  });
  it("hr gets salary only when switched on", () => {
    expect(permissionsFor("hr", true).has("salary.run")).toBe(true);
  });
  it("supervisor has reports, corrections and upload only, never salary", () => {
    expect([...permissionsFor("supervisor", true)].sort()).toEqual(["attendance.edit", "attendance.view", "machines.view", "punches.import", "reports.view"]);
    expect(salaryAccessAllowed("supervisor")).toBe(false);
  });
  it("viewer is read only and never gets salary, even if the switch is on", () => {
    const p = permissionsFor("viewer", true);
    expect(p.has("salary.view")).toBe(false);
    expect(p.has("attendance.edit")).toBe(false);
    expect(p.has("attendance.view")).toBe(true);
    expect(p.has("punches.import")).toBe(false);
    expect(p.has("employees.manage")).toBe(false);
    expect(salaryAccessAllowed("viewer")).toBe(false);
  });
});

describe("passwords and usernames", () => {
  it("rejects short, same-as-username and trivial passwords", () => {
    expect(checkPassword("short", "hr1")).toBe("too_short");
    expect(checkPassword("priya.hr01", "Priya.HR01")).toBe("same_as_username");
    expect(checkPassword("aaaaaaaaaaaa", "x")).toBe("too_simple");
    expect(checkPassword("x".repeat(129), "u")).toBe("too_long");
    expect(checkPassword("monsoon-ledger-42", "priya")).toBeNull();
  });
  it("normalises usernames", () => {
    expect(normaliseUsername("  Priya.HR ")).toBe("priya.hr");
    expect(normaliseUsername("ab")).toBeNull();
    expect(normaliseUsername("bad name")).toBeNull();
  });
});

describe("lockout and sessions", () => {
  const now = new Date("2026-12-22T10:00:00Z");
  it("locks on the fifth failure for 15 minutes", () => {
    expect(lockedUntilAfterFailure(4, now)).toBeNull();
    expect(lockedUntilAfterFailure(5, now)?.toISOString()).toBe("2026-12-22T10:15:00.000Z");
  });
  it("expires idle sessions after 30 minutes and any session after 12 hours", () => {
    const created = new Date("2026-12-22T09:00:00Z");
    expect(sessionExpired(created, new Date("2026-12-22T09:31:00Z"), now)).toBe(false);
    expect(sessionExpired(created, new Date("2026-12-22T09:29:00Z"), now)).toBe(true);
    expect(sessionExpired(new Date("2026-12-21T21:59:00Z"), now, now)).toBe(true);
  });
});

describe("recovery code", () => {
  it("formats 25 characters in 5 groups from the unambiguous alphabet", () => {
    const code = formatRecoveryCode(new Uint8Array(25).map((_, i) => i * 7));
    expect(code).toMatch(/^([2-9A-HJ-NP-Z]{5}-){4}[2-9A-HJ-NP-Z]{5}$/);
    for (const ch of code.replace(/-/g, "")) expect(RECOVERY_ALPHABET).toContain(ch);
  });
  it("accepts input typed with spaces or lower case", () => {
    expect(normaliseRecoveryCode("abcde fghjk mnpqr stuvw xyz23")).toBe("ABCDE-FGHJK-MNPQR-STUVW-XYZ23");
  });
});

describe("licence placeholder", () => {
  it("always allows import until phase 9", () => expect(canImport().allowed).toBe(true));
});

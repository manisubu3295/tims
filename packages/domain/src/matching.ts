/**
 * Matching an enrolled number in one source to an employee.
 * Rules (docs/SPEC.md): match only when exactly one record fits; enrolled numbers belong to a source and are
 * never joined across sources automatically; HR links the rest.
 */

export interface Candidate {
  code: string | null;
  name: string | null;
  status: "active" | "left" | null;
  department: string | null;
  joinedOn: string | null;
  leftOn: string | null;
}

export interface ExistingEmployee { id: string; originSourceId: string | null }

export type MatchDecision =
  | { state: "linked"; employeeId: string }
  | { state: "create"; code: string; candidate: Candidate | null }
  | { state: "suggested"; employeeId: string }
  | { state: "unmatched" }
  | { state: "ambiguous"; count: number };

/**
 * @param candidates  the source's person records with this enrolled number
 * @param byCode      look up an existing employee by code (case-insensitive)
 * @param generatedCode code to use when the source gives none (unique per source, e.g. "S2-5")
 */
export function decideMatch(sourceId: string, candidates: Candidate[], byCode: (code: string) => ExistingEmployee | undefined,
                            generatedCode: string): MatchDecision {
  if (candidates.length > 1) return { state: "ambiguous", count: candidates.length };
  if (candidates.length === 0) return { state: "unmatched" };
  const c = candidates[0]!;
  const code = c.code?.trim();
  if (code) {
    const e = byCode(code);
    if (!e) return { state: "create", code, candidate: c };
    // Same code from this same source's own list: the same person.
    if (e.originSourceId === sourceId) return { state: "linked", employeeId: e.id };
    // Same code, but the employee came from another source or was added by hand: HR confirms.
    return { state: "suggested", employeeId: e.id };
  }
  // No code in the source: create with a code that cannot collide with another source.
  const g = byCode(generatedCode);
  if (g && g.originSourceId === sourceId) return { state: "linked", employeeId: g.id };
  if (g) return { state: "suggested", employeeId: g.id };
  return { state: "create", code: generatedCode, candidate: c };
}

export function generatedCode(sourceNo: number, enrolled: string): string {
  return `S${sourceNo}-${enrolled}`;
}

/** A name is missing when it is empty or is only the employee's code or enrolled number (common in eSSL files). */
export function isMissingName(name: string | null | undefined, code: string, enrolled?: string): boolean {
  const n = (name ?? "").trim().toLowerCase();
  return n === "" || n === code.trim().toLowerCase() || (enrolled !== undefined && n === enrolled.trim().toLowerCase());
}

/** A resigned employee is still punching when a punch falls after the leaving date, or there is no leaving date. */
export function punchesAfterLeaving(status: "active" | "left" | null, leftOn: string | null, lastPunchDay: string | null): boolean {
  if (status !== "left" || !lastPunchDay) return false;
  return !leftOn || lastPunchDay > leftOn;
}

/**
 * The single place the licence will be enforced (phase 9).
 * Until then it always allows imports. Viewing, exporting and backup never call this.
 */
export function canImport(): { allowed: true } | { allowed: false; reason: string } {
  return { allowed: true };
}

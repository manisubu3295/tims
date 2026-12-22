/** A machine's in/out mark, as vendors write it, to "in", "out" or unknown. Unknown never guesses. */
const IN = new Set(["in", "i", "0", "checkin", "check in", "check-in", "c/in", "entry", "breakin", "break in", "otin", "ot in"]);
const OUT = new Set(["out", "o", "1", "checkout", "check out", "check-out", "c/out", "exit", "breakout", "break out", "otout", "ot out"]);
export function directionOf(raw: string | null | undefined): "in" | "out" | null {
  if (raw === null || raw === undefined) return null;
  const v = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (IN.has(v)) return "in";
  if (OUT.has(v)) return "out";
  return null;
}

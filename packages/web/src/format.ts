/** Display helpers. Punch times are machine wall-clock strings and are never shifted by a time zone. */

/** "2026-11-05 08:12:44" → "5 Nov 2026, 8:12 am" in the user's language (no time-zone conversion). */
export function wallClock(s: string | null | undefined, locale: string, withSeconds = false): string {
  if (!s) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (!m) return s;
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)));
  return d.toLocaleString(locale, {
    timeZone: "UTC", day: "numeric", month: "short", year: "numeric",
    ...(m[4] ? { hour: "numeric", minute: "2-digit", ...(withSeconds ? { second: "2-digit" } : {}) } : {}),
  });
}

/** A calendar day "2026-11-05" → "5 Nov 2026". */
export function day(s: string | null | undefined, locale: string): string {
  return s ? wallClock(s.slice(0, 10), locale) : "";
}

/** An instant (server timestamptz) in the PC's own time. */
export function instant(s: string | null | undefined, locale: string): string {
  return s ? new Date(s).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) : "";
}

export function num(n: number, locale: string): string { return n.toLocaleString(locale); }

export function today(): string { return new Date().toLocaleDateString("sv-SE"); }

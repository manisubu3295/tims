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

/** Decimal text as rupees with Indian grouping. The browser formats the text itself, so no paisa is lost to floating point. */
export function money(s: string | null | undefined, locale: string): string {
  if (s === null || s === undefined || s === "") return "";
  return new Intl.NumberFormat(locale, { style: "currency", currency: "INR", minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(s as unknown as number);
}

export function today(): string { return new Date().toLocaleDateString("sv-SE"); }

/** Minutes as "8:05" for tables (hours:minutes, as attendance registers write it). */
export function hhmm(min: number | null | undefined): string {
  if (!min) return "0:00";
  const sign = min < 0 ? "-" : "", m = Math.abs(min);
  return `${sign}${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}

/** The time of a punch, "08:55"; with the day when it falls on another calendar day than `onDay`. */
export function clock(s: string | null | undefined, locale: string, onDay?: string): string {
  if (!s) return "";
  const t = s.slice(11, 16);
  return onDay && s.slice(0, 10) !== onDay ? `${t} (${wallClock(s.slice(0, 10), locale).replace(/,? \d{4}$/, "")})` : t;
}

/** "Mon, 2 Nov" */
export function weekday(d: string, locale: string, long = false): string {
  const x = new Date(`${d}T00:00:00Z`);
  return x.toLocaleDateString(locale, { timeZone: "UTC", weekday: long ? "long" : "short", day: "numeric", month: "short" });
}

export function addDays(d: string, n: number): string {
  const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10);
}
/** Monday of the week holding `d`. */
export function monday(d: string): string { const dow = new Date(`${d}T00:00:00Z`).getUTCDay(); return addDays(d, -((dow + 6) % 7)); }
export function monthStart(d: string): string { return `${d.slice(0, 7)}-01`; }
export function monthEnd(d: string): string { const x = new Date(`${d.slice(0, 7)}-01T00:00:00Z`); x.setUTCMonth(x.getUTCMonth() + 1); x.setUTCDate(0); return x.toISOString().slice(0, 10); }
export function monthName(d: string, locale: string): string { return new Date(`${d.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString(locale, { timeZone: "UTC", month: "long", year: "numeric" }); }

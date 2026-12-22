/** Date ranges for "Read now", "Upload file" and reports. Days are calendar dates "YYYY-MM-DD", inclusive. */

export const RANGE_PRESETS = ["all", "today", "this_week", "last_week", "this_month", "last_month", "pay_period", "custom"] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];
export interface DayRange { from: string; to: string }

const p2 = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) => `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
const parse = (s: string) => new Date(`${s}T00:00:00Z`);
const addDays = (s: string, n: number) => { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return day(d); };

export function isDay(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return day(parse(s)) === s;
}

/**
 * @param today     the PC's local date, "YYYY-MM-DD"
 * @param weekStart 1 = Monday (default) ... 7 = Sunday
 * @returns null for "all" (everything in the file); custom ranges are checked by the caller with isDay, and the pay period comes from periodFor
 */
export function presetRange(preset: Exclude<RangePreset, "custom" | "pay_period">, today: string, weekStart = 1): DayRange | null {
  const t = parse(today);
  const dow = t.getUTCDay() === 0 ? 7 : t.getUTCDay();
  const weekFrom = addDays(today, -((dow - weekStart + 7) % 7));
  switch (preset) {
    case "all": return null;
    case "today": return { from: today, to: today };
    case "this_week": return { from: weekFrom, to: addDays(weekFrom, 6) };
    case "last_week": { const f = addDays(weekFrom, -7); return { from: f, to: addDays(f, 6) }; }
    case "this_month": {
      const f = `${today.slice(0, 7)}-01`;
      const n = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0));
      return { from: f, to: day(n) };
    }
    case "last_month": {
      const end = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 0));
      return { from: `${day(end).slice(0, 7)}-01`, to: day(end) };
    }
  }
}

export interface Coverage {
  /** the source has nothing at all inside the range */
  none: boolean;
  /** the range starts before the first punch in the source */
  startsBefore: boolean;
  /** the range ends after the last punch in the source */
  endsAfter: boolean;
}

/** Say clearly when a source does not cover the whole range (spec: "Dates to fetch"). */
export function coverage(range: DayRange | null, firstDay: string | null, lastDay: string | null): Coverage {
  if (!firstDay || !lastDay) return { none: true, startsBefore: false, endsAfter: false };
  if (!range) return { none: false, startsBefore: false, endsAfter: false };
  const none = range.to < firstDay || range.from > lastDay;
  return { none, startsBefore: !none && range.from < firstDay, endsAfter: !none && range.to > lastDay };
}

export function inRange(punchAt: string, range: DayRange | null): boolean {
  if (!range) return true;
  const d = punchAt.slice(0, 10);
  return d >= range.from && d <= range.to;
}

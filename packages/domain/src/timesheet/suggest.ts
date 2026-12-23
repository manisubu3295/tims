// Likely shift times, read from punches. Only a suggestion: the Admin must accept each one.

export interface SeenPunch { who: string; minute: number }     // wall-clock minutes since 1970, no zones
export interface SuggestedShift { start: string; end: string; crossesMidnight: boolean; days: number; people: number; share: number }

const SESSION = 14 * 60, SHORTEST = 4 * 60, LONGEST = 14 * 60, STEP = 30;
const p2 = (n: number) => String(n).padStart(2, "0");
const clock = (m: number) => `${p2(Math.floor((m % 1440) / 60))}:${p2(m % 60)}`;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
/** a - b on a 24-hour clock, from -720 to 719 */
const turn = (a: number, b: number) => ((((a - b) % 1440) + 1440 + 720) % 1440) - 720;

/** One stretch of work per person: from a punch to the last one within 14 hours. A single punch says nothing. */
export function workStretches(punches: SeenPunch[]): { who: string; in: number; out: number }[] {
  const out: { who: string; in: number; out: number }[] = [];
  const sorted = [...punches].sort((a, b) => (a.who < b.who ? -1 : a.who > b.who ? 1 : a.minute - b.minute));
  let cur: { who: string; in: number; out: number } | null = null;
  for (const p of sorted) {
    if (cur && cur.who === p.who && p.minute - cur.in <= SESSION) { cur.out = p.minute; continue; }
    if (cur) out.push(cur);
    cur = { who: p.who, in: p.minute, out: p.minute };
  }
  if (cur) out.push(cur);
  return out.filter((s) => s.out - s.in >= SHORTEST && s.out - s.in <= LONGEST);
}

/** The commonest start and end times together, to the half hour. Rare times (under 5% of days, or under 10 days) are left out. */
export function suggestShifts(punches: SeenPunch[], most = 6): SuggestedShift[] {
  const all = workStretches(punches);
  const total = all.length, found: SuggestedShift[] = [];
  let left = all.map((s) => ({ who: s.who, start: s.in % 1440, end: s.out % 1440, length: s.out - s.in }));
  while (left.length && found.length < most) {
    const seen = new Map<string, { s: number; e: number; n: number }>();
    for (const x of left) {
      const s = (Math.round(x.start / STEP) * STEP) % 1440, e = (Math.round(x.end / STEP) * STEP) % 1440, k = `${s}|${e}`;
      const c = seen.get(k); if (c) c.n++; else seen.set(k, { s, e, n: 1 });
    }
    const cells = [...seen.values()];
    let best = cells[0]!, weight = 0;
    for (const c of cells) {
      const w = cells.reduce((a, d) => a + (Math.abs(turn(d.s, c.s)) <= STEP && Math.abs(turn(d.e, c.e)) <= STEP ? d.n : 0), 0) + c.n;   // its own cell counts twice, so a tie goes to the commonest
      if (w > weight) { weight = w; best = c; }
    }
    const near = (x: (typeof left)[number]) => Math.abs(turn(x.start, best.s)) <= 60 && Math.abs(turn(x.end, best.e)) <= 60;
    const mine = left.filter(near);
    if (mine.length < 10 || mine.length < total * 0.05) break;
    const at = (key: "start" | "end", mid: number) => (((Math.round((mid + median(mine.map((x) => turn(x[key], mid)))) / STEP) * STEP) % 1440) + 1440) % 1440;
    const start = at("start", best.s), end = at("end", best.e);
    found.push({ start: clock(start), end: clock(end), crossesMidnight: end <= start, days: mine.length, people: new Set(mine.map((x) => x.who)).size, share: mine.length / total });
    left = left.filter((x) => !near(x));
  }
  return found;
}

import { describe, expect, it } from "vitest";
import { DEFAULT_RULES, calculate, suggestShifts, workStretches, type DayOverride, type Rules, type SeenPunch } from "../src";

const DAY = 1440;
/** `people` working `days` days, a few minutes early in and late out, each day a little different */
function team(name: string, people: number, days: number, start: number, length: number): SeenPunch[] {
  const out: SeenPunch[] = [];
  for (let p = 0; p < people; p++) for (let d = 0; d < days; d++) out.push(
    { who: `${name}${p}`, minute: d * DAY + start - ((p * 3 + d) % 12) }, { who: `${name}${p}`, minute: d * DAY + start + length + ((p + d * 5) % 14) });
  return out;
}

describe("suggested shift times", () => {
  it("finds a day, an evening and a night shift, commonest first", () => {
    const s = suggestShifts([...team("d", 20, 20, 9 * 60, 540), ...team("e", 8, 20, 14 * 60, 480), ...team("n", 5, 20, 22 * 60, 480)]);
    expect(s.map((x) => [x.start, x.end, x.crossesMidnight, x.people])).toEqual([["09:00", "18:00", false, 20], ["14:00", "22:00", false, 8], ["22:00", "06:00", true, 5]]);
    expect(s[0]!.days).toBe(400);
  });
  it("shifts around midnight do not fall apart", () => {
    expect(suggestShifts(team("m", 6, 20, 24 * 60, 480)).map((x) => [x.start, x.end, x.crossesMidnight])).toEqual([["00:00", "08:00", false]]);
  });
  it("lunch punches and repeats do not matter; one forgotten punch does not join two days", () => {
    const day = (d: number, ...m: number[]) => m.map((x) => ({ who: "a", minute: d * DAY + x }));
    expect(workStretches([...day(0, 540, 541, 780, 810, 1080), ...day(1, 1080), ...day(2, 540, 1080)])).toEqual([{ who: "a", in: 540, out: 1080 }, { who: "a", in: 2 * DAY + 540, out: 2 * DAY + 1080 }]);
  });
  it("too little data suggests nothing", () => {
    expect(suggestShifts([])).toEqual([]);
    expect(suggestShifts(team("a", 1, 9, 540, 540))).toEqual([]);
  });
});

describe("daily overtime limit", () => {
  // no shift, a full day is 8 h: 08:00 to 20:00 is 12 h, so 4 h overtime
  const day = (overtime: Partial<Rules["overtime"]>, override: DayOverride | null = null) => calculate({
    employeeId: "e", joinedOn: null, leftOn: null, punches: ["08:00:00", "20:00:00"].map((t, i) => ({ id: String(i), at: `2026-11-03 ${t}`, machineId: "m", direction: null, pairing: "first_last" as const })),
    days: [{ date: "2026-11-03", plan: { kind: "none" }, rules: { ...DEFAULT_RULES, overtime: { ...DEFAULT_RULES.overtime, ...overtime } }, completeUntil: "2026-12-01 00:00:00", override }],
  }).days[0]!;
  it("over the limit: nothing is cut, HR is told, and it needs approval even when approval is off", () => {
    const d = day({ requireApproval: false, maxDailyMinutes: 180 });
    expect([d.status, d.otMinutes, d.otApprovedMinutes, d.exceptions]).toEqual(["present", 240, null, [{ code: "ot_over_limit", detail: { minutes: 240, limit: 180 } }]]);
  });
  it("at the limit, or with no limit, nothing changes", () => {
    for (const maxDailyMinutes of [240, null, undefined]) { const d = day({ requireApproval: false, maxDailyMinutes }); expect([d.otApprovedMinutes, d.exceptions]).toEqual([240, []]); }
  });
  it("HR's decision settles it", () => {
    const a = day({ requireApproval: false, maxDailyMinutes: 180 }, { otApprovedMinutes: 180 }), b = day({ requireApproval: false, maxDailyMinutes: 180 }, { acceptExceptions: true });
    expect([a.otApprovedMinutes, a.exceptions]).toEqual([180, []]);
    expect([b.otApprovedMinutes, b.exceptions]).toEqual([240, []]);
    expect(day({ requireApproval: true, maxDailyMinutes: 180 }, { acceptExceptions: true }).otApprovedMinutes).toBeNull();
  });
});

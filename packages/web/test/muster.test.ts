import { describe, expect, it } from "vitest";
import { dayParts, marksFor } from "../src/components/Muster";

const sum = (p: { n: number }[]) => p.reduce((s, x) => s + x.n, 0);
describe("the roll call", () => {
  it("late people are counted once, half days are present, and everyone has a mark", () => {
    const p = dayParts({ present: 20, half_day: 2, late: 3, absent: 4, leave: 1, exception: 2, weekly_off: 5, holiday: 0, waiting: 1 });
    expect(Object.fromEntries(p.map((x) => [x.kind, x.n]))).toEqual({ present: 19, late: 3, problem: 2, leave: 1, absent: 4, off: 5, waiting: 1 });
    expect(sum(marksFor(p))).toBe(35);
  });
  it("a large company is drawn in proportion and one absent person still shows", () => {
    const m = marksFor(dayParts({ present: 1200, late: 60, absent: 1 }));
    expect(sum(m)).toBe(160);
    expect(m.find((x) => x.kind === "absent")!.n).toBe(1);
    expect(m.find((x) => x.kind === "present")!.n).toBeGreaterThan(140);
  });
  it("nobody means no marks", () => { expect(marksFor(dayParts({}))).toEqual([]); });
});

import { describe, it, expect } from "vitest";
import { FormulaError, Num, checkFormulas, evaluate, namesIn, parseFormula } from "../src";

const run = (f: string, v: Record<string, string> = {}) => evaluate(parseFormula(f), new Map(Object.entries(v).map(([k, x]) => [k, Num.of(x)]))).toString();
const err = (f: string, v: Record<string, string> = {}) => { try { run(f, v); } catch (e) { if (e instanceof FormulaError) return e.code; throw e; } return null; };

describe("exact numbers", () => {
  it("0.1 + 0.2 is 0.3, and a third times three is one", () => {
    expect(run("0.1 + 0.2")).toBe("0.3");
    expect(run("1 / 3 * 3")).toBe("1");
  });
  it("rounds half away from zero, up and down, at any place", () => {
    expect(Num.of("2.5").round().fixed(0)).toBe("3");
    expect(Num.of("-2.5").round().fixed(0)).toBe("-3");
    expect(Num.of("1.005").fixed(2)).toBe("1.01");
    expect(Num.of("-1.2").round(0, "up").fixed(0)).toBe("-1");
    expect(Num.of("-1.2").round(0, "down").fixed(0)).toBe("-2");
    expect(Num.of("1250").round(-2).fixed(0)).toBe("1300");
    expect(Num.of("-0.001").fixed(2)).toBe("0.00");
    expect(Num.of("100").toString()).toBe("100");
    expect(Num.ZERO.toString()).toBe("0");
  });
  it("refuses a floating-point number", () => { expect(() => Num.of(0.1)).toThrow(); });
});

describe("formulas", () => {
  it("the spec's examples", () => {
    expect(run("ROUND(daily_rate * paid_days, 0)", { daily_rate: "612.50", paid_days: "5.5" })).toBe("3369"); // 3368.75
    expect(run("ROUND(basic / month_days * paid_days, 0)", { basic: "15000", month_days: "30", paid_days: "28" })).toBe("14000");
  });
  it("order of operations, brackets, minus, names in any case", () => {
    expect(run("2 + 3 * 4 - 10 / 4")).toBe("11.5");
    expect(run("-(2 + 3) * -2")).toBe("10");
    expect(run("10 - 3 - 2")).toBe("5");
    expect(run("PAID_DAYS * 2", { paid_days: "3" })).toBe("6");
  });
  it("IF runs only the chosen side; MIN and MAX", () => {
    expect(run("IF(x > 0, 100 / x, 0)", { x: "0" })).toBe("0");
    expect(run("IF(x <> 1, 5, 6)", { x: "1" })).toBe("6");
    expect(run("MIN(basic, 15000) * 12 / 100", { basic: "18000" })).toBe("1800");
    expect(run("MAX(1, 7, 3)")).toBe("7");
  });
  it("refuses anything else, with a code", () => {
    expect(err("")).toBe("empty");
    expect(err("2 +")).toBe("unexpected_end");
    expect(err("2 3")).toBe("unexpected_token");
    expect(err("1.2.3")).toBe("unexpected_character");
    expect(err("12abc")).toBe("unexpected_character");
    expect(err("a.constructor")).toBe("unexpected_character");
    expect(err("constructor(1)")).toBe("unknown_function");
    expect(err("toString")).toBe("missing_value");
    expect(err("IF(1, 2, 3)")).toBe("expected_condition");
    expect(err("(1 > 2) + 1")).toBe("expected_number");
    expect(err("ROUND(1, x)", { x: "1" })).toBe("bad_round_places");
    expect(err("MIN()")).toBe("wrong_argument_count");
    expect(err("5 / (x - 1)", { x: "1" })).toBe("division_by_zero");
    expect(err("(".repeat(60) + "1" + ")".repeat(60))).toBe("too_complex");
    expect(err("-".repeat(300) + "1")).toBe("too_complex");
  });
  it("lists names once", () => { expect(namesIn(parseFormula("a + b * a")).map((x) => x.name)).toEqual(["a", "b"]); });
});

describe("checking a set of components", () => {
  it("unknown names, later components and circles", () => {
    expect(checkFormulas([{ code: "basic", formula: "salary" }, { code: "hra", formula: "basic * 0.4" }], ["salary"])).toEqual([]);
    expect(checkFormulas([{ code: "basic", formula: "salry" }], ["salary"])).toMatchObject([{ error: "unknown_name", name: "salry" }]);
    expect(checkFormulas([{ code: "hra", formula: "basic" }, { code: "basic", formula: "1" }], [])).toMatchObject([{ code: "hra", error: "later_component" }]);
    const circle = checkFormulas([{ code: "a", formula: "c" }, { code: "b", formula: "a" }, { code: "c", formula: "b" }], []);
    expect(circle.map((p) => p.error)).toEqual(["circular", "circular", "circular"]);
    expect(checkFormulas([{ code: "a", formula: "a + 1" }], [])).toMatchObject([{ error: "circular" }]);
  });
});

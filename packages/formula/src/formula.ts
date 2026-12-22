// Salary formulas: a small parser and evaluator. No eval, Function or vm. Only numbers, brackets, + - * /,
// comparisons, IF, MIN, MAX, ROUND and names the caller supplies.
import { DivisionByZero, Num } from "./num";

export type FormulaErrorCode =
  | "empty" | "too_long" | "too_complex" | "unexpected_character" | "unexpected_end" | "unexpected_token" | "unknown_function"
  | "wrong_argument_count" | "unknown_name" | "expected_number" | "expected_condition" | "bad_round_places"
  | "division_by_zero" | "circular" | "later_component" | "missing_value";

export class FormulaError extends Error {
  constructor(readonly code: FormulaErrorCode, readonly at: number | null = null, readonly token: string | null = null) { super(code); }
}

type Cmp = "<" | "<=" | ">" | ">=" | "=" | "<>";
type Fn = "IF" | "MIN" | "MAX" | "ROUND";
export type Ast =
  | { k: "num"; v: Num; at: number }
  | { k: "name"; name: string; at: number }
  | { k: "neg"; a: Ast; at: number }
  | { k: "bin"; op: "+" | "-" | "*" | "/"; a: Ast; b: Ast; at: number }
  | { k: "cmp"; op: Cmp; a: Ast; b: Ast; at: number }
  | { k: "call"; fn: Fn; args: Ast[]; at: number };
const ARGS: Record<Fn, [number, number]> = { IF: [3, 3], MIN: [1, 20], MAX: [1, 20], ROUND: [1, 2] };
export const FUNCTIONS = Object.keys(ARGS) as Fn[];
export const NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

interface Tok { t: "num" | "name" | "op" | "end"; s: string; at: number }

function tokens(src: string): Tok[] {
  const out: Tok[] = [];
  const re = /\s+|(\d{1,15}(?:\.\d{1,8})?|\.\d{1,8})|([A-Za-z_][A-Za-z0-9_]*)|(<=|>=|<>|!=|==|[-+*/(),<>=])/y;
  let i = 0;
  while (i < src.length) {
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new FormulaError("unexpected_character", i, src[i]!);
    const end = re.lastIndex;
    if (m[1]) {
      // "1.2.3", "12abc" and numbers with too many digits must not be split into two tokens
      if (/[\w.]/.test(src[end] ?? "")) throw new FormulaError("unexpected_character", end, src[end]!);
      out.push({ t: "num", s: m[1], at: i });
    } else if (m[2]) out.push({ t: "name", s: m[2], at: i });
    else if (m[3]) out.push({ t: "op", s: m[3] === "!=" ? "<>" : m[3] === "==" ? "=" : m[3], at: i });
    i = end;
  }
  out.push({ t: "end", s: "", at: src.length });
  return out;
}

export function parseFormula(src: string): Ast {
  if (!src.trim()) throw new FormulaError("empty", 0);
  if (src.length > 1000) throw new FormulaError("too_long", 1000);
  const ts = tokens(src);
  if (ts.length > 400) throw new FormulaError("too_complex", ts[400]!.at);
  let i = 0, depth = 0;
  const peek = () => ts[i]!;
  const is = (s: string) => peek().t === "op" && peek().s === s;
  const fail = (): never => { throw new FormulaError(peek().t === "end" ? "unexpected_end" : "unexpected_token", peek().at, peek().s || null); };
  const need = (s: string) => { if (!is(s)) fail(); i++; };
  const nest = <T>(f: () => T): T => { if (++depth > 40) throw new FormulaError("too_complex", peek().at); const r = f(); depth--; return r; };

  const expr = (): Ast => nest(() => {
    const a = additive();
    if (peek().t === "op" && ["<", "<=", ">", ">=", "=", "<>"].includes(peek().s)) {
      const o = ts[i++]!;
      return { k: "cmp", op: o.s as Cmp, a, b: additive(), at: o.at };
    }
    return a;
  });
  const additive = (): Ast => {
    let a = term();
    while (is("+") || is("-")) { const o = ts[i++]!; a = { k: "bin", op: o.s as "+", a, b: term(), at: o.at }; }
    return a;
  };
  const term = (): Ast => {
    let a = unary();
    while (is("*") || is("/")) { const o = ts[i++]!; a = { k: "bin", op: o.s as "*", a, b: unary(), at: o.at }; }
    return a;
  };
  const unary = (): Ast => {
    if (is("-")) { const o = ts[i++]!; return nest<Ast>(() => ({ k: "neg", a: unary(), at: o.at })); }
    return atom();
  };
  const atom = (): Ast => {
    const t = peek();
    if (t.t === "num") { i++; return { k: "num", v: Num.of(t.s.startsWith(".") ? `0${t.s}` : t.s), at: t.at }; }
    if (t.t === "name") {
      i++;
      if (!is("(")) return { k: "name", name: t.s.toLowerCase(), at: t.at };
      const fn = t.s.toUpperCase() as Fn;
      if (!Object.hasOwn(ARGS, fn)) throw new FormulaError("unknown_function", t.at, t.s);
      i++;
      const args: Ast[] = [];
      if (!is(")")) { args.push(expr()); while (is(",")) { i++; args.push(expr()); } }
      need(")");
      const [lo, hi] = ARGS[fn];
      if (args.length < lo || args.length > hi) throw new FormulaError("wrong_argument_count", t.at, fn);
      return { k: "call", fn, args, at: t.at };
    }
    if (is("(")) { i++; const a = expr(); need(")"); return a; }
    return fail();
  };

  const ast = expr();
  if (peek().t !== "end") fail();
  mustBeNumber(ast);
  return ast;
}

/** A comparison may only be the first part of IF; everything else must be a number. */
function mustBeNumber(a: Ast): void {
  switch (a.k) {
    case "num": case "name": return;
    case "neg": return mustBeNumber(a.a);
    case "bin": mustBeNumber(a.a); mustBeNumber(a.b); return;
    case "cmp": throw new FormulaError("expected_number", a.at);
    case "call":
      if (a.fn === "IF") {
        const c = a.args[0]!;
        if (c.k !== "cmp") throw new FormulaError("expected_condition", c.at);
        mustBeNumber(c.a); mustBeNumber(c.b); mustBeNumber(a.args[1]!); mustBeNumber(a.args[2]!);
      } else a.args.forEach(mustBeNumber);
      if (a.fn === "ROUND" && a.args[1]) {
        const p = a.args[1], v = p.k === "neg" && p.a.k === "num" ? p.a.v.neg() : p.k === "num" ? p.v : null;
        if (!v || v.d !== 1n || v.n < -6n || v.n > 6n) throw new FormulaError("bad_round_places", p.at);
      }
  }
}

export function namesIn(ast: Ast): { name: string; at: number }[] {
  const out: { name: string; at: number }[] = [];
  const walk = (a: Ast): void => {
    if (a.k === "name") { if (!out.some((x) => x.name === a.name)) out.push({ name: a.name, at: a.at }); }
    else if (a.k === "neg") walk(a.a);
    else if (a.k === "bin" || a.k === "cmp") { walk(a.a); walk(a.b); }
    else if (a.k === "call") a.args.forEach(walk);
  };
  walk(ast);
  return out;
}

export function evaluate(ast: Ast, vars: ReadonlyMap<string, Num>): Num {
  switch (ast.k) {
    case "num": return ast.v;
    case "name": {
      const v = vars.get(ast.name);
      if (!v) throw new FormulaError("missing_value", ast.at, ast.name);
      return v;
    }
    case "neg": return evaluate(ast.a, vars).neg();
    case "bin": {
      const a = evaluate(ast.a, vars), b = evaluate(ast.b, vars);
      if (ast.op === "+") return a.add(b);
      if (ast.op === "-") return a.sub(b);
      if (ast.op === "*") return a.mul(b);
      try { return a.div(b); } catch (e) { if (e instanceof DivisionByZero) throw new FormulaError("division_by_zero", ast.at); throw e; }
    }
    case "cmp": throw new FormulaError("expected_number", ast.at);
    case "call": {
      if (ast.fn === "IF") {
        const c = ast.args[0] as Extract<Ast, { k: "cmp" }>;
        const x = evaluate(c.a, vars).cmp(evaluate(c.b, vars));
        const yes = { "<": x < 0, "<=": x <= 0, ">": x > 0, ">=": x >= 0, "=": x === 0, "<>": x !== 0 }[c.op];
        return evaluate(ast.args[yes ? 1 : 2]!, vars);              // only the chosen side runs
      }
      const v = ast.args.map((a) => evaluate(a, vars));
      if (ast.fn === "ROUND") return v[0]!.round(v[1] ? Number(v[1].n) : 0);
      return v.reduce((a, b) => ((ast.fn === "MIN" ? b.cmp(a) < 0 : b.cmp(a) > 0) ? b : a));
    }
  }
}

export interface FormulaItem { code: string; formula: string }
export interface FormulaProblem { code: string; error: FormulaErrorCode; at: number | null; name: string | null }

/** Check an ordered list of components: each may use the variables and the components before it, nothing else. */
export function checkFormulas(items: FormulaItem[], variables: Iterable<string>): FormulaProblem[] {
  const known = new Set(variables), index = new Map(items.map((x, i) => [x.code, i]));
  const uses = new Map<string, { name: string; at: number }[]>(), out: FormulaProblem[] = [];
  for (const it of items) {
    try { uses.set(it.code, namesIn(parseFormula(it.formula))); }
    catch (e) { if (!(e instanceof FormulaError)) throw e; out.push({ code: it.code, error: e.code, at: e.at, name: e.token }); }
  }
  const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (uses.get(from) ?? []).some((u) => index.has(u.name) && reaches(u.name, target, seen));
  };
  items.forEach((it, i) => {
    for (const u of uses.get(it.code) ?? []) {
      const j = index.get(u.name);
      if (j === undefined) { if (!known.has(u.name)) out.push({ code: it.code, error: "unknown_name", at: u.at, name: u.name }); continue; }
      if (reaches(u.name, it.code)) out.push({ code: it.code, error: "circular", at: u.at, name: u.name });
      else if (j > i) out.push({ code: it.code, error: "later_component", at: u.at, name: u.name });
    }
  });
  return out;
}

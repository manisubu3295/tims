import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import en from "../src/i18n/en.json";
import ta from "../src/i18n/ta.json";
import guideEn from "../src/i18n/guide.en.json";
import guideTa from "../src/i18n/guide.ta.json";
import { translate } from "../src/i18n/i18n";

// paths are arrays: some keys (audit actions like "login.success") contain dots themselves
const paths = (o: unknown, p: string[] = []): string[][] =>
  Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => (typeof v === "string" ? [[...p, k]] : paths(v, [...p, k])));
const keys = (o: unknown) => paths(o).map((p) => p.join("\u0000"));
const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const get = (o: unknown, k: string) => k.split("\u0000").reduce<any>((a, p) => a?.[p], o);

describe("language files", () => {
  it("Tamil has exactly the same keys as English", () => {
    expect(keys(ta).sort()).toEqual(keys(en).sort());
  });
  it("finds wording whose own name contains dots", () => {
    expect(translate("en", "audit.actions.login.success")).toBe("Signed in");
    for (const p of paths(en)) expect(translate("en", p.join(".")), p.join(".")).toBe(get(en, p.join("\u0000")));
  });
  it("placeholders match in every string", () => {
    for (const k of keys(en)) expect(vars(get(ta, k)), k).toEqual(vars(get(en, k)));
  });
  it("no Tamil string is left in English", () => {
    // a string may match only when it has no words once placeholders are removed (symbols such as ½, or "{name}, {when}")
    const same = keys(en).filter((k) => get(en, k) === get(ta, k) && /\p{L}/u.test(get(en, k).replace(/\{\w+\}/g, "")));
    expect(same).toEqual([]);
  });
  it("every t('...') key used in the code exists", () => {
    const src = join(__dirname, "..", "src");
    const files: string[] = [];
    const walk = (d: string) => readdirSync(d).forEach((f) => { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(f) && files.push(p); });
    walk(src);
    const all = new Set(paths(en).map((p) => p.join(".")));
    const missing: string[] = [];
    for (const f of files) for (const m of readFileSync(f, "utf8").matchAll(/\bt\(\s*"([a-zA-Z0-9_.]+)"/g)) if (!all.has(m[1]!)) missing.push(`${m[1]} in ${f}`);
    expect(missing).toEqual([]);
  });
  it("covers every API error code and audit action the API can send", () => {
    const api = join(__dirname, "..", "..", "api", "src");
    const codes = new Set<string>();
    const actions = new Set<string>();
    const walk = (d: string) => readdirSync(d).forEach((f) => {
      const p = join(d, f);
      if (statSync(p).isDirectory()) return walk(p);
      const s = readFileSync(p, "utf8");
      for (const m of s.matchAll(/new AppError\(\s*"([a-z_]+)"/g)) codes.add(m[1]!);
      for (const m of s.matchAll(/\|\s*"([a-z_]+\.[a-z_]+)"/g)) actions.add(m[1]!);
    });
    walk(api);
    const errs = Object.keys((en as any).errors);
    expect([...codes].filter((c) => !errs.includes(c))).toEqual([]);
    expect([...actions].filter((a) => !(a in (en as any).audit.actions))).toEqual([]);
  });

  it("the guide is the same in both languages, and names only buttons and pages that exist", () => {
    const all = new Set(paths(en).map((p) => p.join(".")));
    const shape = (g: any[]) => g.map((s) => [s.id, s.needs, !!s.intro, s.steps?.length, s.notes?.length]);
    const names = (s: unknown) => [...JSON.stringify(s).matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]!);
    expect(shape(guideTa)).toEqual(shape(guideEn));
    expect(names(guideEn).filter((k) => !all.has(k))).toEqual([]);
    guideEn.forEach((s, i) => expect(names(guideTa[i]).sort(), s.id).toEqual(names(s).sort()));
  });

  it("covers every file-reader error and every reason a line can be rejected", () => {
    const types = readFileSync(join(__dirname, "..", "..", "connectors", "src", "types.ts"), "utf8");
    const union = (name: string) => {
      const m = new RegExp(`export type ${name} =([^;]+);`).exec(types);
      return m ? [...m[1]!.matchAll(/"([a-z_]+)"/g)].map((x) => x[1]!) : [];
    };
    const errorCodes = union("ConnectorErrorCode"), reasons = union("RejectReason");
    expect(errorCodes.length).toBeGreaterThan(10);
    expect(reasons.length).toBeGreaterThan(5);
    expect(errorCodes.filter((c) => !((en as any).errors[c]))).toEqual([]);
    expect(reasons.filter((r) => !((en as any).reject[r]))).toEqual([]);
  });

  it("uses the singular wording when the count is 1, in both languages", () => {
    expect(translate("en", "upload.doneAdded", { n: "1" })).toBe("1 new punch is in TIMS.");
    expect(translate("en", "upload.doneAdded", { n: "2" })).toBe("2 new punches are in TIMS.");
    expect(translate("en", "upload.doneAdded", { n: "1,000" })).toBe("1,000 new punches are in TIMS.");
    expect(translate("ta", "upload.doneAdded", { n: "1" })).toBe("1 புதிய பதிவு TIMS-இல் சேர்ந்தது.");
    // every singular form belongs to a real key that counts with {n}
    for (const k of keys(en).filter((k) => k.endsWith("_one"))) {
      const base = get(en, k.slice(0, -4));
      expect(typeof base, k).toBe("string");
      expect(base, k).toContain("{n}");
    }
  });
});

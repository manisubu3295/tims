import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import en from "./en.json";
import ta from "./ta.json";

export type Lang = "en" | "ta";
export const LANGUAGES: { code: Lang; name: string }[] = [
  { code: "en", name: "English" },
  { code: "ta", name: "தமிழ்" },
];
const BUNDLES: Record<Lang, unknown> = { en, ta };
const STORAGE_KEY = "tims.lang";

function lookup(bundle: unknown, key: string): string | undefined {
  let cur: unknown = bundle;
  const parts = key.split(".");
  for (let i = 0; i < parts.length; i++) {
    if (!cur || typeof cur !== "object") return undefined;
    const here = cur as Record<string, unknown>;
    // some names contain dots themselves, such as the audit action "login.success"
    const rest = here[parts.slice(i).join(".")];
    if (typeof rest === "string") return rest;
    if (!(parts[i]! in here)) return undefined;
    cur = here[parts[i]!];
  }
  return typeof cur === "string" ? cur : undefined;
}

/** Translate with {placeholders}. Falls back to English, then to the key itself (visible, never blank).
 *  When {n} is exactly 1 and a "<key>_one" string exists, that singular wording is used ("1 punch", not "1 punches"). */
export function translate(lang: Lang, key: string, vars?: Record<string, string | number>): string {
  const one = vars && String(vars.n) === "1" ? lookup(BUNDLES[lang], `${key}_one`) ?? lookup(BUNDLES.en, `${key}_one`) : undefined;
  const s = one ?? lookup(BUNDLES[lang], key) ?? lookup(BUNDLES.en, key) ?? key;
  return vars ? s.replace(/\{(\w+)\}/g, (_, k: string) => (k in vars ? String(vars[k]) : `{${k}}`)) : s;
}

/** Indian date and time formats for both languages. */
export const LOCALE: Record<Lang, string> = { en: "en-IN", ta: "ta-IN" };

export function hasKey(key: string): boolean { return lookup(BUNDLES.en, key) !== undefined; }

type T = (key: string, vars?: Record<string, string | number>) => string;
const Ctx = createContext<{ lang: Lang; setLang: (l: Lang) => void; t: T } | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => (localStorage.getItem(STORAGE_KEY) === "ta" ? "ta" : "en"));
  const setLang = useCallback((l: Lang) => { localStorage.setItem(STORAGE_KEY, l); setLangState(l); }, []);
  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  const value = useMemo(() => ({ lang, setLang, t: ((k, v) => translate(lang, k, v)) as T }), [lang, setLang]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useI18n outside I18nProvider");
  return c;
}

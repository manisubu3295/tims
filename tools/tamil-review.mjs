// A sheet for a Tamil reader:          node tools/tamil-review.mjs export tamil-review.csv
// Their corrections back into TIMS:    node tools/tamil-review.mjs apply  tamil-review.csv
// Open it in Excel, type only in the last column, save as "CSV UTF-8". Placeholders such as {n} and [[...]] must stay as they are.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "web", "src", "i18n"), [mode, file] = process.argv.slice(2);
if (!["export", "apply"].includes(mode) || !file) { console.error("usage: tamil-review.mjs export|apply <file.csv>"); process.exit(2); }
const load = (n) => JSON.parse(readFileSync(join(dir, n), "utf8")), SETS = [["", "en.json", "ta.json"], ["guide", "guide.en.json", "guide.ta.json"]];
const SEP = "/";                                                 // some keys contain dots
const flat = (o, p = []) => Object.entries(o).flatMap(([k, v]) => (typeof v === "string" ? [[[...p, k], v]] : flat(v, [...p, k])));
const at = (o, p) => p.reduce((a, k) => a?.[k], o);
const marks = (s) => [...s.matchAll(/\{\w+\}|\[\[[\w.]+\]\]/g)].map((m) => m[0]).sort().join();
const cell = (s) => `"${s.replace(/"/g, '""')}"`;

if (mode === "export") {
  const rows = [["Where", "English", "Tamil now", "Better Tamil (leave empty if it is good)"]];
  for (const [name, e, t] of SETS) { const ta = load(t); for (const [p, en] of flat(load(e))) if (p.at(-1) !== "id" && p.at(-1) !== "needs") rows.push([[name || "app", ...p].join(SEP), en, at(ta, p), ""]); }
  writeFileSync(file, "\ufeff" + rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n");
  console.log(`${rows.length - 1} texts in ${file}`);
} else {
  const text = readFileSync(file, "utf8").replace(/^\ufeff/, ""), rows = [[""]]; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], r = rows.at(-1);
    if (q) { if (c !== '"') r[r.length - 1] += c; else if (text[i + 1] === '"') { r[r.length - 1] += '"'; i++; } else q = false; }
    else if (c === '"') q = true; else if (c === ",") r.push(""); else if (c === "\n") rows.push([""]); else if (c !== "\r") r[r.length - 1] += c;
  }
  let done = 0; const bad = [], sets = Object.fromEntries(SETS.map(([n, , t]) => [n || "app", { file: t, data: load(t) }]));
  for (const [where, , , better] of rows.slice(1)) {
    if (!better?.trim()) continue;
    const [set, ...p] = where.split(SEP), old = at(sets[set]?.data, p);
    if (typeof old !== "string") bad.push(`${where}: no such text`);
    else if (marks(old) !== marks(better)) bad.push(`${where}: placeholders differ (${marks(old) || "none"})`);
    else { at(sets[set].data, p.slice(0, -1))[p.at(-1)] = better.trim(); done++; }
  }
  if (bad.length) { console.error(`nothing changed; fix these first:\n${bad.join("\n")}`); process.exit(1); }
  for (const s of Object.values(sets)) writeFileSync(join(dir, s.file), JSON.stringify(s.data, null, 2) + "\n");
  console.log(`${done} texts corrected. Run the web tests next.`);
}

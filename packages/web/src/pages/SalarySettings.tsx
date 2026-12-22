import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, api, type SalaryComponent, type SalarySetup, type SalaryStructure, type Working } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { money } from "../format";

const PRESETS = ["fixed", "percent", "per_day", "per_hour", "overtime", "piece", "formula"] as const;
interface Problem { code: string; error: string; at: number | null; name: string | null }
interface Tried { formula: string; problems: Problem[]; amount: string | null; working: Working[]; issues?: { detail?: Record<string, string> }[]; sample: { realTimesheet: boolean; realSalary: boolean } | null }

/** Salary setup: components (what is paid or taken) and structures (which components a group of people gets). */
export function SalarySettings() {
  const { t } = useI18n();
  const { can } = useAuth(), edit = can("settings.manage");
  const [d, setD] = useState<SalarySetup | null>(null), [error, setError] = useState<unknown>(null);
  const [comp, setComp] = useState<SalaryComponent | "new" | null>(null), [st, setSt] = useState<SalaryStructure | "new" | null>(null);
  const load = useCallback(() => api<SalarySetup>("GET", "/salary/setup").then(setD).catch(setError), []);
  useEffect(() => { void load(); }, [load]);
  const saved = () => { setComp(null); setSt(null); void load(); };
  if (!d) return error ? <ErrorNotice error={error} /> : <p className="muted" role="status">{t("app.loading")}</p>;
  const name = (id: string) => d.components.find((c) => c.id === id)?.name ?? "";
  return (
    <div>
      <div className="page-head"><div><h2>{t("paySetup.structures")}</h2><p className="muted small">{t("paySetup.structuresHelp")}</p></div>{edit && <button className="btn" onClick={() => setSt("new")}>{t("paySetup.addStructure")}</button>}</div>
      <ul className="history">{d.structures.map((s) => <li key={s.id}><span><strong>{s.name}</strong> {!s.active && <span className="tag">{t("paySetup.off")}</span>}</span><span className="sub">{s.componentIds.map(name).join(", ")}. {t("paySetup.usedBy", { n: s.employees })}</span>
        {edit && <button className="btn link small" onClick={() => setSt(s)}>{t("users.edit")}</button>}</li>)}</ul>
      <div className="section page-head"><div><h2>{t("paySetup.components")}</h2><p className="muted small">{t("paySetup.componentsHelp")}</p></div>{edit && <button className="btn quiet" onClick={() => setComp("new")}>{t("paySetup.addComponent")}</button>}</div>
      <ul className="history">{d.components.map((c) => <li key={c.id}><span><strong>{c.name}</strong> <span className="muted small">{t(`salary.type_${c.type}`)}</span> {!c.active && <span className="tag">{t("paySetup.off")}</span>} {c.sample && <span className="tag warn">{t("paySetup.sample")}</span>}</span>
        <span className="sub"><code>{c.code} = {c.formula}</code>{c.value !== null ? ` (value = ${c.value})` : ""}</span>{edit && <button className="btn link small" onClick={() => setComp(c)}>{t("users.edit")}</button>}</li>)}</ul>
      <Fields d={d} edit={edit} onSaved={load} />
      <Dialog open={!!comp} onClose={() => setComp(null)} title={comp === "new" ? t("paySetup.addComponent") : comp?.name ?? ""}>{comp && <ComponentForm d={d} c={comp === "new" ? null : comp} onSaved={saved} />}</Dialog>
      <Dialog open={!!st} onClose={() => setSt(null)} title={st === "new" ? t("paySetup.addStructure") : st?.name ?? ""}>{st && <StructureForm d={d} s={st === "new" ? null : st} onSaved={saved} />}</Dialog>
    </div>
  );
}

/** Formula problems in plain words; anything else as the usual error. */
function Problems({ error }: { error: unknown }) {
  const { t } = useI18n();
  if (error instanceof ApiError && error.code === "formula_invalid" && Array.isArray(error.details)) return <ProblemList list={error.details as Problem[]} lead={t("errors.formula_invalid")} />;
  return <ErrorNotice error={error} />;
}
function ProblemList({ list, lead }: { list: Problem[]; lead?: string }) {
  const { t } = useI18n();
  return <div className="notice error" role="alert">{lead && <p>{lead}</p>}<ul className="plain">{list.map((p, i) => <li key={i}>{p.code && p.code !== "new_component" ? `${p.code}: ` : ""}{t(`formula.${p.error}`, { name: p.name ?? "" })}</li>)}</ul></div>;
}

function ComponentForm({ d, c, onSaved }: { d: SalarySetup; c: SalaryComponent | null; onSaved: () => void }) {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const [f, setF] = useState({ code: c?.code ?? "", name: c?.name ?? "", type: c?.type ?? "earning", preset: c?.preset ?? "fixed", presetOf: c?.presetOf ?? "salary", formula: c?.preset === "formula" ? c.formula : "", value: c?.value ?? "",
    rounding: c?.rounding ?? "rupee", timing: c?.timing ?? "every_run", showOnPayslip: c?.showOnPayslip ?? true, active: c?.active ?? true });
  const [error, setError] = useState<unknown>(null), [tried, setTried] = useState<Tried | null>(null), [busy, setBusy] = useState(false);
  const takesValue = ["fixed", "percent", "per_day", "per_hour", "formula"].includes(f.preset), mustValue = f.preset === "fixed" || f.preset === "percent";
  const body = () => ({ name: f.name.trim() || "?", type: f.type, preset: f.preset, presetOf: f.preset === "percent" ? f.presetOf : null, formula: f.formula, value: takesValue && f.value !== "" ? f.value : null, rounding: f.rounding, timing: f.timing, showOnPayslip: f.showOnPayslip, active: f.active });
  // the code follows the name until it is typed; Tamil names need a code typed in English letters
  const suggested = f.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+|_+$/g, "").slice(0, 40);
  const code = c?.code ?? (f.code || suggested);
  async function tryIt() { setBusy(true); setError(null); try { setTried(await api<Tried>("POST", "/salary/try", { ...(code ? { code } : {}), component: body() })); } catch (x) { setTried(null); setError(x); } finally { setBusy(false); } }
  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try { await (c ? api("PATCH", `/salary/components/${c.id}`, body()) : api("POST", "/salary/components", { ...body(), code })); onSaved(); } catch (x) { setError(x); } finally { setBusy(false); }
  }
  const select = (id: string, label: string, value: string, options: readonly string[], text: (o: string) => string, on: (v: string) => void) => <div className="field"><label htmlFor={id}>{label}</label><select id={id} value={value} onChange={(e) => on(e.target.value)}>{options.map((o) => <option key={o} value={o}>{text(o)}</option>)}</select></div>;
  return (
    <form className="form" onSubmit={save}>
      {c?.sample && <Notice>{t("paySetup.sampleNote")}</Notice>}
      <Field label={t("salary.lineName")} required maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      <div className="row2">{select("ct", t("salary.lineType"), f.type, ["earning", "deduction", "info"], (o) => t(`salary.type_${o}`), (type) => setF({ ...f, type }))}
        {select("cp", t("paySetup.how"), f.preset, PRESETS, (o) => t(`paySetup.preset_${o}`), (preset) => { setTried(null); setF({ ...f, preset }); })}</div>
      {f.preset === "percent" && select("cpo", t("paySetup.percentOf"), f.presetOf, ["salary", ...d.components.filter((x) => x.code !== code).map((x) => x.code)], (o) => (o === "salary" ? t("paySetup.salaryItself") : d.components.find((x) => x.code === o)?.name ?? o), (presetOf) => setF({ ...f, presetOf }))}
      {f.preset === "formula" && <div className="field"><label htmlFor="cf">{t("paySetup.formula")}</label><span className="hint">{t("paySetup.formulaHint")}</span><textarea id="cf" rows={3} maxLength={1000} required spellCheck={false} value={f.formula} onChange={(e) => { setTried(null); setF({ ...f, formula: e.target.value }); }} />
        <details className="more"><summary>{t("paySetup.words")}</summary><p className="small working"><code>{[...d.variables.time, ...d.variables.fixed, ...d.fields.map((x) => x.code), ...d.components.filter((x) => x.code !== code).map((x) => x.code)].join(", ")}</code></p></details></div>}
      {takesValue && <Field label={f.preset === "percent" ? t("paySetup.percent") : f.preset === "fixed" ? t("salary.amount") : t("paySetup.value")} hint={mustValue ? undefined : t(`paySetup.valueHint_${f.preset}`)} required={mustValue} inputMode="decimal" pattern="\d{1,10}(\.\d{1,4})?" value={f.value} onChange={(e) => { setTried(null); setF({ ...f, value: e.target.value }); }} />}
      <details className="more"><summary>{t("paySetup.more")}</summary><div className="form" style={{ marginTop: "var(--s3)" }}>
        {!c && <Field label={t("paySetup.code")} hint={t("paySetup.codeHint")} pattern="[a-z][a-z0-9_]{0,39}" value={f.code} placeholder={suggested} onChange={(e) => setF({ ...f, code: e.target.value })} />}
        {select("cr", t("paySetup.rounding"), f.rounding, ["paise", "rupee", "rupee_up", "rupee_down"], (o) => t(`paySetup.rounding_${o}`), (rounding) => setF({ ...f, rounding }))}
        {select("cm", t("paySetup.timing"), f.timing, ["every_run", "split", "first_run", "last_run"], (o) => t(`paySetup.timing_${o}`), (timing) => setF({ ...f, timing }))}
        <label className="check"><input type="checkbox" checked={f.showOnPayslip} onChange={(e) => setF({ ...f, showOnPayslip: e.target.checked })} /><span>{t("paySetup.show")}</span></label></div></details>
      <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /><span>{t("paySetup.active")}</span></label>
      {!c && !code && f.name && <p className="muted small">{t("paySetup.needCode")}</p>}
      {tried && (tried.problems.length ? <ProblemList list={tried.problems} /> : tried.issues?.length ? <ProblemList list={tried.issues.map((i) => ({ code, error: i.detail?.error ?? "", at: null, name: i.detail?.name ?? null }))} />
        : <Notice kind="success"><p>{t("paySetup.result", { amount: money(tried.amount, loc) })}</p><p className="small working"><code>{tried.formula}</code><br />{tried.working.flatMap((w) => Object.entries(w.values)).map(([a, b]) => `${a} = ${b}`).join(", ")}</p><p className="small">{t("paySetup.sampleUsed")}</p></Notice>)}
      <Problems error={error} />
      <div className="actions"><button className="btn" disabled={busy || !code}>{t("common.save")}</button><button type="button" className="btn quiet" disabled={busy} onClick={tryIt}>{t("paySetup.try")}</button></div>
    </form>
  );
}

function StructureForm({ d, s, onSaved }: { d: SalarySetup; s: SalaryStructure | null; onSaved: () => void }) {
  const { t } = useI18n();
  const [f, setF] = useState({ name: s?.name ?? "", componentIds: s?.componentIds.filter((id) => d.components.find((c) => c.id === id)?.active) ?? [], dayBasis: s?.dayBasis ?? "period", fixedDays: s?.fixedDays ?? "26", hoursPerDay: s?.hoursPerDay ?? "8", paidWeeklyOff: s?.paidWeeklyOff ?? false, paidHoliday: s?.paidHoliday ?? false,
    otRateNormal: s?.otRateNormal ?? "2", otRateOff: s?.otRateOff ?? "2", otRateHoliday: s?.otRateHoliday ?? "2", active: s?.active ?? true });
  const [error, setError] = useState<unknown>(null), [busy, setBusy] = useState(false);
  const free = d.components.filter((c) => c.active && !f.componentIds.includes(c.id));
  const move = (i: number, by: number) => { const l = [...f.componentIds], [x] = l.splice(i, 1); l.splice(i + by, 0, x!); setF({ ...f, componentIds: l }); };
  const dec = (k: "fixedDays" | "hoursPerDay" | "otRateNormal" | "otRateOff" | "otRateHoliday", label: string) => <Field label={label} required inputMode="decimal" pattern="\d{1,2}(\.\d{1,2})?" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} />;
  return (
    <form className="form" onSubmit={async (e) => { e.preventDefault(); setBusy(true); setError(null); try { await api(s ? "PATCH" : "POST", `/salary/structures${s ? `/${s.id}` : ""}`, { ...f, name: f.name.trim() }); onSaved(); } catch (x) { setError(x); } finally { setBusy(false); } }}>
      <Field label={t("groups.name")} required maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      <div><h2>{t("paySetup.inOrder")}</h2><p className="muted small">{t("paySetup.inOrderHelp")}</p>
        <ul className="history">{f.componentIds.map((id, i) => { const n = d.components.find((c) => c.id === id)?.name ?? ""; return <li key={id}><span>{i + 1}. {n}</span><span className="actions">
          <button type="button" className="btn link small" disabled={i === 0} aria-label={`${t("paySetup.up")}: ${n}`} onClick={() => move(i, -1)}>{t("paySetup.up")}</button><button type="button" className="btn link small" disabled={i === f.componentIds.length - 1} aria-label={`${t("paySetup.down")}: ${n}`} onClick={() => move(i, 1)}>{t("paySetup.down")}</button>
          <button type="button" className="btn link small" aria-label={`${t("salary.remove")}: ${n}`} onClick={() => setF({ ...f, componentIds: f.componentIds.filter((x) => x !== id) })}>{t("salary.remove")}</button></span></li>; })}</ul>
        {free.length > 0 && <div className="field"><label htmlFor="ac">{t("paySetup.addTo")}</label><select id="ac" value="" onChange={(e) => e.target.value && setF({ ...f, componentIds: [...f.componentIds, e.target.value] })}><option value="">{t("paySetup.choose")}</option>{free.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>}</div>
      <label className="check"><input type="checkbox" checked={f.paidWeeklyOff} onChange={(e) => setF({ ...f, paidWeeklyOff: e.target.checked })} /><span>{t("paySetup.paidOff")}</span></label>
      <label className="check"><input type="checkbox" checked={f.paidHoliday} onChange={(e) => setF({ ...f, paidHoliday: e.target.checked })} /><span>{t("paySetup.paidHoliday")}</span></label>
      <div className="row2"><div className="field"><label htmlFor="db">{t("paySetup.dayBasis")}</label><select id="db" value={f.dayBasis} onChange={(e) => setF({ ...f, dayBasis: e.target.value })}>{["period", "fixed", "working"].map((x) => <option key={x} value={x}>{t(`paySetup.basis_${x}`)}</option>)}</select></div>
        {f.dayBasis === "fixed" ? dec("fixedDays", t("paySetup.fixedDays")) : dec("hoursPerDay", t("paySetup.hours"))}</div>
      {f.dayBasis === "fixed" && dec("hoursPerDay", t("paySetup.hours"))}
      <fieldset className="radio-list"><legend>{t("paySetup.otRates")}</legend><p className="muted small">{t("paySetup.otRatesHelp")}</p><div className="row2">{dec("otRateNormal", t("paySetup.otNormal"))}{dec("otRateOff", t("paySetup.otOff"))}</div>{dec("otRateHoliday", t("paySetup.otHoliday"))}</fieldset>
      <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /><span>{t("paySetup.active")}</span></label>
      <Problems error={error} />
      <div className="actions"><button className="btn" disabled={busy || !f.componentIds.length}>{t("common.save")}</button></div>
    </form>
  );
}

function Fields({ d, edit, onSaved }: { d: SalarySetup; edit: boolean; onSaved: () => void }) {
  const { t } = useI18n();
  const [f, setF] = useState({ name: "", code: "" }), [error, setError] = useState<unknown>(null);
  return (
    <details className="more section"><summary>{t("paySetup.fields")}</summary><p className="muted small" style={{ marginTop: "var(--s3)" }}>{t("paySetup.fieldsHelp")}</p>
      <ul className="history">{d.fields.map((x) => <li key={x.id}><span>{x.name}</span><span className="sub"><code>{x.code}</code></span></li>)}</ul>
      {edit && <form className="form" style={{ marginTop: "var(--s4)" }} onSubmit={async (e) => { e.preventDefault(); setError(null); try { await api("POST", "/salary/fields", { name: f.name.trim(), code: f.code }); setF({ name: "", code: "" }); onSaved(); } catch (x) { setError(x); } }}>
        <Field label={t("salary.lineName")} required maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /><Field label={t("paySetup.code")} hint={t("paySetup.codeHint")} required pattern="[a-z][a-z0-9_]{0,39}" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
        <ErrorNotice error={error} /><div className="actions"><button className="btn quiet">{t("paySetup.addField")}</button></div></form>}</details>
  );
}

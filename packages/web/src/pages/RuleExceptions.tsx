import { useEffect, useState, type FormEvent } from "react";
import { api, type EmployeeRow, type RuleHistory, type Rules, type Scope } from "../api";
import { Dialog, ErrorNotice, Field } from "../components/ui";
import { addDays, day, hhmm, today } from "../format";
import { LOCALE, useI18n } from "../i18n/i18n";

const DOW = [1, 2, 3, 4, 5, 6, 0];
const dowName = (d: number, loc: string) => new Date(Date.UTC(2026, 10, 1 + d)).toLocaleDateString(loc, { timeZone: "UTC", weekday: "long" }); // 1 Nov 2026 is a Sunday

export interface Who { scope: Scope; value: string; employee: EmployeeRow | null }
export const whoReady = (w: Who) => w.scope === "company" || (w.scope === "employee" ? !!w.employee : !!w.value.trim());
export const whoValue = (w: Who) => (w.scope === "company" ? "" : w.scope === "employee" ? w.employee!.id : w.value.trim());

/** Everyone, a department, a site or one person. Departments and sites already in use are offered while typing. */
export function WhoFields({ who, setWho, scopes }: { who: Who; setWho: (w: Who) => void; scopes: readonly Scope[] }) {
  const { t } = useI18n();
  const { scope, value, employee } = who;
  const [found, setFound] = useState<EmployeeRow[]>([]);
  const [groups, setGroups] = useState<{ departments: string[]; sites: string[] }>({ departments: [], sites: [] });
  useEffect(() => { api<typeof groups>("GET", "/settings/people-groups").then(setGroups).catch(() => {}); }, []);
  useEffect(() => {
    if (scope !== "employee" || !value.trim() || employee) return;
    const h = setTimeout(() => { api<{ employees: EmployeeRow[] }>("GET", `/employees?q=${encodeURIComponent(value.trim())}&pageSize=8`).then((r) => setFound(r.employees)).catch(() => {}); }, 200);
    return () => clearTimeout(h);
  }, [scope, value, employee]);
  return (
    <>
      <fieldset className="radio-list"><legend>{t("assign.who")}</legend>
        {scopes.map((s) => (
          <label className="radio" key={s}><input type="radio" name="scope" checked={scope === s} onChange={() => setWho({ scope: s, value: "", employee: null })} /><span>{t(`assign.who_${s}`)}</span></label>
        ))}
      </fieldset>
      {(scope === "department" || scope === "site") && <>
        <Field label={t(`assign.who_${scope}`)} value={value} maxLength={80} list="who-names" onChange={(e) => setWho({ ...who, value: e.target.value })} hint={t("assign.nameHint")} />
        <datalist id="who-names">{groups[scope === "site" ? "sites" : "departments"].map((x) => <option key={x} value={x} />)}</datalist>
      </>}
      {scope === "employee" && (employee
        ? <p>{employee.name || employee.code} <span className="muted">{employee.code}</span> <button type="button" className="btn link" onClick={() => setWho({ ...who, employee: null, value: "" })}>{t("assign.change")}</button></p>
        : <>
            <Field label={t("employees.search")} value={value} onChange={(e) => setWho({ ...who, value: e.target.value })} />
            {found.length > 0 && <ul className="pick-list">{found.map((x) => <li key={x.id}><button type="button" className="pick" onClick={() => setWho({ ...who, employee: x })}>{x.name || x.code}<span className="sub">{x.code}</span></button></li>)}</ul>}
          </>)}
    </>
  );
}

type Patch = Partial<Omit<Rules, "overtime">> & { overtime?: Partial<Rules["overtime"]> };
const empty = (r: Patch) => Object.keys(r).filter((k) => k !== "overtime").length === 0 && Object.keys(r.overtime ?? {}).length === 0;

/** Rules that differ for a site, a department or one person. The most specific one wins. */
export function RuleExceptions({ history, edit, onSaved }: { history: RuleHistory[]; edit: boolean; onSaved: (message: string) => void }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [adding, setAdding] = useState(false);
  const by = new Map<string, RuleHistory[]>();
  for (const h of history) if (h.scope !== "company") by.set(`${h.scope}|${h.scopeValue}`, [...(by.get(`${h.scope}|${h.scopeValue}`) ?? []), h]);   // newest first
  const now = today();
  const rows = [...by.values()].flatMap((l) => l.map((h, i) => ({ h, until: i ? addDays(l[i - 1]!.effectiveFrom, -1) : null }))).filter((x) => !empty(x.h.rules) && (!x.until || x.until >= now));
  const text = (r: Patch) => [
    r.weeklyOffDays && t("exceptions.offDays", { days: r.weeklyOffDays.length ? r.weeklyOffDays.map((d) => dowName(d, loc)).join(", ") : t("exceptions.noOff") }),
    r.missingPunch && `${t("rules.missingPunch")}: ${t(`rules.missing_${r.missingPunch}`)}`,
    r.offDayWork && `${t("rules.offDayWork")}: ${t(`rules.work_${r.offDayWork}`)}`, r.holidayWork && `${t("rules.holidayWork")}: ${t(`rules.work_${r.holidayWork}`)}`,
    r.overtime?.requireApproval !== undefined && t(r.overtime.requireApproval ? "exceptions.otAsk" : "exceptions.otNoAsk"),
    r.overtime?.minMinutes !== undefined && `${t("rules.otMin")}: ${hhmm(r.overtime.minMinutes)}`, r.overtime?.roundingMinutes !== undefined && `${t("rules.otRounding")}: ${r.overtime.roundingMinutes}`,
    r.overtime?.maxDailyMinutes !== undefined && `${t("rules.otMaxDay")}: ${r.overtime.maxDailyMinutes ? hhmm(r.overtime.maxDailyMinutes) : t("exceptions.noLimit")}`,
    r.overtime?.maxWeeklyMinutes !== undefined && `${t("rules.otMaxWeek")}: ${r.overtime.maxWeeklyMinutes ? hhmm(r.overtime.maxWeeklyMinutes) : t("exceptions.noLimit")}`,
  ].filter(Boolean) as string[];
  return (
    <div className="section">
      <div className="page-head" style={{ marginBottom: "var(--s4)" }}>
        <div><h2>{t("exceptions.title")}</h2><p className="muted small" style={{ maxWidth: "62ch" }}>{t("exceptions.help")}</p></div>
        {edit && <button className="btn quiet" onClick={() => setAdding(true)}>{t("exceptions.add")}</button>}
      </div>
      {rows.length === 0 ? <p className="muted">{t("exceptions.none")}</p> : (
        <ul className="history">{rows.map(({ h, until }) => (
          <li key={h.id}>
            <strong>{h.scope === "employee" ? h.employeeLabel ?? h.scopeValue : t(`assign.scope_${h.scope}`, { name: h.scopeValue })}</strong>
            {text(h.rules).map((x) => <span className="sub" key={x} style={{ color: "inherit" }}>{x}</span>)}
            <span className="sub">{until ? t("assign.fromTo", { from: day(h.effectiveFrom, loc), to: day(until, loc) }) : t("assign.from", { from: day(h.effectiveFrom, loc) })}</span>
            {edit && !until && <Stop h={h} onSaved={onSaved} />}
          </li>
        ))}</ul>
      )}
      {adding && <AddException onClose={() => setAdding(false)} onSaved={(m) => { setAdding(false); onSaved(m); }} />}
    </div>
  );
}

function Stop({ h, onSaved }: { h: RuleHistory; onSaved: (message: string) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState(today() > h.effectiveFrom ? today() : h.effectiveFrom);
  const [error, setError] = useState<unknown>(null);
  if (!open) return <button className="btn link small" onClick={() => setOpen(true)}>{t("exceptions.stop")}</button>;
  return (
    <form className="inline-form" onSubmit={async (e) => {
      e.preventDefault();
      try { await api("PUT", "/settings/rules", { scope: h.scope, scopeValue: h.scopeValue, effectiveFrom: from, rules: {}, replace: true }); onSaved(t("exceptions.stopped")); } catch (x) { setError(x); }
    }}>
      <label className="small" htmlFor={`stop-${h.id}`}>{t("exceptions.stopFrom")}</label>
      <input id={`stop-${h.id}`} className="cell-input" type="date" min={h.effectiveFrom} required value={from} onChange={(e) => setFrom(e.target.value)} />
      <button className="btn quiet" type="submit">{t("exceptions.stopConfirm")}</button>
      <button className="btn link" type="button" onClick={() => setOpen(false)}>{t("common.cancel")}</button>
      <ErrorNotice error={error} />
    </form>
  );
}

function AddException({ onClose, onSaved }: { onClose: () => void; onSaved: (message: string) => void }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [who, setWho] = useState<Who>({ scope: "department", value: "", employee: null });
  const [from, setFrom] = useState(today());
  const [f, setF] = useState<Record<string, string>>({});
  const [ownOff, setOwnOff] = useState(false);
  const [off, setOff] = useState<number[]>([0]);
  const [error, setError] = useState<unknown>(null);
  const n = (k: string) => (f[k]?.trim() ? Number(f[k]) : undefined);
  const limit = (k: string) => { const v = n(k); return v === undefined ? undefined : v === 0 ? null : Math.round(v * 60); };       // hours; 0 = no limit
  const clean = <O extends object>(o: O) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ""));
  const overtime = clean({ requireApproval: f.approval ? f.approval === "yes" : undefined, minMinutes: n("min"), roundingMinutes: n("round"), maxDailyMinutes: limit("maxDay"), maxWeeklyMinutes: limit("maxWeek") });
  const rules = clean({ weeklyOffDays: ownOff ? off : undefined, missingPunch: f.missing, offDayWork: f.offWork, holidayWork: f.holWork, overtime: Object.keys(overtime).length ? overtime : undefined });
  async function save(e: FormEvent) {
    e.preventDefault(); setError(null);
    try { await api("PUT", "/settings/rules", { scope: who.scope, scopeValue: whoValue(who), effectiveFrom: from, rules, replace: true }); onSaved(t("exceptions.saved", { from: day(from, loc) })); } catch (x) { setError(x); }
  }
  const select = (k: string, label: string, options: [string, string][]) => (
    <div className="field"><label htmlFor={`ex-${k}`}>{label}</label>
      <select id={`ex-${k}`} value={f[k] ?? ""} onChange={(e) => setF({ ...f, [k]: e.target.value })}><option value="">{t("exceptions.same")}</option>{options.map(([v, x]) => <option key={v} value={v}>{x}</option>)}</select></div>
  );
  const number = (k: string, label: string, max: number, step: number, hint?: string) => <Field label={label} hint={hint} type="number" min={0} max={max} step={step} value={f[k] ?? ""} onChange={(e) => setF({ ...f, [k]: e.target.value })} />;
  return (
    <Dialog open onClose={onClose} title={t("exceptions.add")}>
      <form className="form" onSubmit={save}>
        <WhoFields who={who} setWho={setWho} scopes={["department", "site", "employee"]} />
        <p className="muted small">{t("exceptions.leaveEmpty")}</p>
        <label className="check"><input type="checkbox" checked={ownOff} onChange={(e) => setOwnOff(e.target.checked)} /><span>{t("exceptions.ownOff")}</span></label>
        {ownOff && <div className="day-checks">{DOW.map((d) => <label className="check" key={d}><input type="checkbox" checked={off.includes(d)} onChange={(e) => setOff(e.target.checked ? [...off, d] : off.filter((x) => x !== d))} /><span>{dowName(d, loc)}</span></label>)}</div>}
        {select("missing", t("rules.missingPunch"), (["exception", "half_day", "absent"] as const).map((x) => [x, t(`rules.missing_${x}`)]))}
        {select("offWork", t("rules.offDayWork"), (["overtime", "extra_day"] as const).map((x) => [x, t(`rules.work_${x}`)]))}
        {select("holWork", t("rules.holidayWork"), (["overtime", "extra_day"] as const).map((x) => [x, t(`rules.work_${x}`)]))}
        {select("approval", t("rules.overtime"), [["yes", t("exceptions.otAsk")], ["no", t("exceptions.otNoAsk")]])}
        <div className="row2">{number("min", t("rules.otMin"), 600, 1, t("shifts.minutesHint"))}{number("round", t("rules.otRounding"), 120, 1, t("shifts.minutesHint"))}</div>
        <div className="row2">{number("maxDay", t("rules.otMaxDay"), 24, 0.25, t("exceptions.limitHint"))}{number("maxWeek", t("rules.otMaxWeek"), 168, 0.25, t("exceptions.limitHint"))}</div>
        <Field label={t("rules.applyFrom")} hint={t("rules.applyFromHint")} type="date" required value={from} onChange={(e) => setFrom(e.target.value)} />
        <ErrorNotice error={error} />
        <div className="actions"><button className="btn" type="submit" disabled={!whoReady(who) || !Object.keys(rules).length}>{t("common.save")}</button><button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button></div>
      </form>
    </Dialog>
  );
}

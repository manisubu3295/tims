import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { api, type SalarySetup } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { day, money, monthStart, num, today } from "../format";
import { SalaryTabs } from "./Salary";

interface Person { id: string; code: string; name: string; department: string | null; type: string | null; amount: string | null; structureId: string | null; effectiveFrom: string | null }
interface PeoplePage { total: number; page: number; pageSize: number; missing: number; employees: Person[] }
interface Detail {
  salaries: { id: string; effectiveFrom: string; type: string; amount: string; structureId: string; values: Record<string, string>; fields: Record<string, string> }[];
  advances: { id: string; name: string; amount: string; givenOn: string; perRun: string; balance: string }[];
}
const DEC = "\\d{1,10}(\\.\\d{1,2})?";

/** What each employee is paid. Tick several people to give them the same salary at once. */
export function People() {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const { can } = useAuth(), edit = can("salary.run");
  const [setup, setSetup] = useState<SalarySetup | null>(null), [d, setD] = useState<PeoplePage | null>(null);
  const [q, setQ] = useState(""), [show, setShow] = useState("all"), [page, setPage] = useState(1);
  const [picked, setPicked] = useState<Map<string, Person>>(new Map()), [open, setOpen] = useState<Person[] | null>(null);
  const [error, setError] = useState<unknown>(null), [done, setDone] = useState<string | null>(null);
  const load = useCallback(() => api<PeoplePage>("GET", `/salary/employees?${new URLSearchParams({ q, show, page: String(page) })}`).then(setD).catch(setError), [q, show, page]);
  useEffect(() => { const h = setTimeout(load, q ? 200 : 0); return () => clearTimeout(h); }, [load, q]);
  useEffect(() => { api<SalarySetup>("GET", "/salary/setup").then(setSetup).catch(setError); }, []);
  const toggle = (p: Person) => setPicked((m) => { const n = new Map(m); if (!n.delete(p.id)) n.set(p.id, p); return n; });
  return (
    <section>
      <SalaryTabs />
      <h1 className="lead">{!d ? t("app.loading") : d.missing ? t("people.leadMissing", { n: num(d.missing, loc) }) : t("people.leadOk")}</h1>
      <p className="lead-help">{t("people.help")} {can("settings.manage") && <Link to="/settings/salary">{t("people.goSetup")}</Link>}</p>
      <ErrorNotice error={error} />{done && <Notice kind="success">{done}</Notice>}
      <div className="filters">
        <Field label={t("salary.find")} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
        <div className="field"><label htmlFor="pshow">{t("salary.show")}</label><select id="pshow" value={show} onChange={(e) => { setShow(e.target.value); setPage(1); }}>
          <option value="all">{t("salary.show_all")}</option><option value="missing">{t("people.showMissing")}</option></select></div>
        {edit && picked.size > 0 && <button className="btn" onClick={() => setOpen([...picked.values()])}>{t("people.setFor", { n: num(picked.size, loc) })}</button>}
      </div>
      {d && (d.employees.length ? <div className="table-wrap section"><table>
        <thead><tr>{edit && <th><span className="visually-hidden">{t("people.pick")}</span></th>}<th>{t("att.employee")}</th><th>{t("people.type")}</th><th className="num">{t("salary.amount")}</th><th>{t("people.structure")}</th><th>{t("people.since")}</th></tr></thead>
        <tbody>{d.employees.map((p) => <tr key={p.id}>
          {edit && <td><input type="checkbox" aria-label={t("people.pickOne", { name: p.name || p.code })} checked={picked.has(p.id)} onChange={() => toggle(p)} /></td>}
          <td><button className="btn link" onClick={() => setOpen([p])}>{p.name || p.code}</button> <span className="muted small">{p.code}</span></td>
          <td>{p.type ? t(`people.type_${p.type}`) : <span className="tag warn">{t("people.none")}</span>}</td><td className="num">{p.amount && p.type !== "piece" ? money(p.amount, loc) : ""}</td>
          <td>{setup?.structures.find((s) => s.id === p.structureId)?.name ?? ""}</td><td>{day(p.effectiveFrom, loc)}</td></tr>)}</tbody></table></div>
        : <p className="muted section">{t("salary.noneFound")}</p>)}
      {d && d.total > d.pageSize && <div className="actions" style={{ marginTop: "var(--s4)" }}>
        <button className="btn quiet" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t("salary.prev")}</button><span className="muted small">{t("salary.pageOf", { page: num(page, loc), pages: num(Math.ceil(d.total / d.pageSize), loc) })}</span>
        <button className="btn quiet" disabled={page * d.pageSize >= d.total} onClick={() => setPage(page + 1)}>{t("salary.next")}</button></div>}
      <Dialog open={!!open} onClose={() => setOpen(null)} title={open?.length === 1 ? `${open[0]!.name || open[0]!.code} (${open[0]!.code})` : t("people.setFor", { n: num(open?.length ?? 0, loc) })}>
        {open && setup && <PersonForm people={open} setup={setup} edit={edit} onSaved={() => { setDone(t("people.saved", { n: num(open.length, loc) })); setOpen(null); setPicked(new Map()); void load(); }} />}
      </Dialog>
    </section>
  );
}

function PersonForm({ people, setup, edit, onSaved }: { people: Person[]; setup: SalarySetup; edit: boolean; onSaved: () => void }) {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const one = people.length === 1 ? people[0]! : null;
  const active = setup.structures.filter((s) => s.active);
  const [detail, setDetail] = useState<Detail | null>(null), [error, setError] = useState<unknown>(null), [busy, setBusy] = useState(false);
  const [f, setF] = useState({ effectiveFrom: monthStart(today()), type: one?.type ?? "daily", amount: one?.amount ?? "", structureId: one?.structureId ?? active[0]?.id ?? "", values: {} as Record<string, string>, fields: {} as Record<string, string> });
  const load = useCallback(async () => { if (!one) return; const r = await api<Detail>("GET", `/salary/employees/${one.id}`); setDetail(r); const s = r.salaries[0]; if (s) setF({ ...s, effectiveFrom: monthStart(today()) }); }, [one?.id]);
  useEffect(() => { load().catch(setError); }, [load]);
  const st = setup.structures.find((s) => s.id === f.structureId);
  const own = (st?.componentIds ?? []).map((id) => setup.components.find((c) => c.id === id)!).filter((c) => c && c.value !== null);
  const keep = (m: Record<string, string>, ok: (k: string) => boolean) => Object.fromEntries(Object.entries(m).filter(([k, v]) => v.trim() !== "" && ok(k)));
  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      await api("POST", "/salary/employees", { employeeIds: people.map((p) => p.id), salary: { effectiveFrom: f.effectiveFrom, type: f.type, amount: f.type === "piece" ? "0" : f.amount, structureId: f.structureId,
        values: keep(f.values, (k) => own.some((c) => c.code === k)), fields: keep(f.fields, () => true) } });
      onSaved();
    } catch (x) { setError(x); } finally { setBusy(false); }
  }
  return (
    <>
      {edit && <form className="form" onSubmit={save}>
        <div className="row2"><div className="field"><label htmlFor="pt">{t("people.type")}</label><select id="pt" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>{["daily", "monthly", "hourly", "piece"].map((x) => <option key={x} value={x}>{t(`people.type_${x}`)}</option>)}</select></div>
          {f.type !== "piece" && <Field label={t(`people.amount_${f.type}`)} inputMode="decimal" pattern={DEC} required value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />}</div>
        <div className="row2"><div className="field"><label htmlFor="ps">{t("people.structure")}</label><select id="ps" value={f.structureId} onChange={(e) => setF({ ...f, structureId: e.target.value })}>{active.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>
          <Field label={t("people.from")} type="date" required value={f.effectiveFrom} onChange={(e) => setF({ ...f, effectiveFrom: e.target.value })} /></div>
        {(own.length > 0 || setup.fields.length > 0) && <details className="more"><summary>{t("people.own")}</summary><div className="form" style={{ marginTop: "var(--s3)" }}><p className="muted small">{t("people.ownHelp")}</p>
          {own.map((c) => <Field key={c.id} label={c.name} placeholder={c.value ?? ""} inputMode="decimal" pattern={DEC} value={f.values[c.code] ?? ""} onChange={(e) => setF({ ...f, values: { ...f.values, [c.code]: e.target.value } })} />)}
          {setup.fields.map((c) => <Field key={c.id} label={c.name} placeholder="0" inputMode="decimal" pattern={DEC} value={f.fields[c.code] ?? ""} onChange={(e) => setF({ ...f, fields: { ...f.fields, [c.code]: e.target.value } })} />)}</div></details>}
        <ErrorNotice error={error} />
        <div className="actions"><button className="btn" disabled={busy || !f.structureId}>{t("common.save")}</button></div>
      </form>}
      {!edit && <ErrorNotice error={error} />}
      {one && detail && <>
        {detail.salaries.length > 0 && <div><h2>{t("people.history")}</h2><ul className="history">{detail.salaries.map((s) => <li key={s.id}><span>{t(`people.type_${s.type}`)}{s.type === "piece" ? "" : `, ${money(s.amount, loc)}`}</span><span className="sub">{t("people.fromDay", { day: day(s.effectiveFrom, loc) })}</span></li>)}</ul></div>}
        <Advances id={one.id} list={detail.advances} edit={edit} onChange={() => void load().catch(setError)} />
      </>}
    </>
  );
}

function Advances({ id, list, edit, onChange }: { id: string; list: Detail["advances"]; edit: boolean; onChange: () => void }) {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const blank = { name: "", amount: "", perRun: "", givenOn: today() };
  const [f, setF] = useState(blank), [error, setError] = useState<unknown>(null);
  return (
    <div><h2>{t("people.advances")}</h2>
      {list.length ? <ul className="history">{list.map((a) => <li key={a.id}><span>{a.name}: {money(a.amount, loc)}</span><span className="sub">{t("people.advanceSay", { day: day(a.givenOn, loc), per: money(a.perRun, loc), left: money(a.balance, loc) })}</span></li>)}</ul> : <p className="muted small">{t("people.noAdvances")}</p>}
      {edit && <details className="more"><summary>{t("people.addAdvance")}</summary><form className="form" onSubmit={async (e) => { e.preventDefault(); setError(null); try { await api("POST", "/salary/advances", { ...f, name: f.name.trim(), employeeId: id }); setF(blank); onChange(); } catch (x) { setError(x); } }}>
        <Field label={t("salary.lineName")} required maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <div className="row2"><Field label={t("salary.amount")} required inputMode="decimal" pattern={DEC} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /><Field label={t("people.perRun")} required inputMode="decimal" pattern={DEC} value={f.perRun} onChange={(e) => setF({ ...f, perRun: e.target.value })} /></div>
        <Field label={t("people.givenOn")} type="date" required value={f.givenOn} onChange={(e) => setF({ ...f, givenOn: e.target.value })} />
        <ErrorNotice error={error} /><div className="actions"><button className="btn quiet">{t("people.addAdvance")}</button></div></form></details>}
    </div>
  );
}

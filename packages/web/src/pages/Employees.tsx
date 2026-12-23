import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, NavLink, Navigate, Route, Routes } from "react-router";
import { api, type EmployeeRow, type EnrolmentRow, type PayGroup } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { GroupFilters, Pick, Pill, SearchBox, useFilters } from "../components/kit";
import { day, num, wallClock } from "../format";
import { EmployeeImport, downloadEmployees } from "./EmployeeImport";
import { Pager } from "./Punches";

interface Counts { all: number; missingNames: number }

export function Employees() {
  const { t } = useI18n();
  return (
    <div>
      <nav className="tabs" aria-label={t("settings.employees")}>
        <NavLink to="/settings/employees" end>{t("employees.all")}</NavLink>
        <NavLink to="/settings/employees/numbers">{t("employees.numbers")}</NavLink>
        <NavLink to="/settings/employees/names">{t("employees.missingNames")}</NavLink>
        <NavLink to="/settings/employees/leavers">{t("employees.leavers")}</NavLink>
      </nav>
      <Routes>
        <Route index element={<AllEmployees />} />
        <Route path="numbers" element={<Numbers />} />
        <Route path="names" element={<MissingNames />} />
        <Route path="leavers" element={<Leavers />} />
        <Route path="*" element={<Navigate to="/settings/employees" replace />} />
      </Routes>
    </div>
  );
}

function useEmployees(view: string, q: string, page: number, pageSize = 50, department = "", site = "", status = "") {
  const [data, setData] = useState<{ employees: EmployeeRow[]; total: number; counts: Counts } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(async () => {
    const qs = new URLSearchParams({ view, page: String(page), pageSize: String(pageSize) });
    for (const [k, v] of Object.entries({ q, department, site, status })) if (v) qs.set(k, v);
    try { setData(await api("GET", `/employees?${qs}`)); setError(null); } catch (e) { setError(e); }
  }, [view, q, page, pageSize, department, site, status]);
  useEffect(() => { void load(); }, [load]);
  return { data, error, load };
}

/* ---------------- All ---------------- */

function AllEmployees() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const { get, set } = useFilters();
  const q = get("q"), page = Number(get("page") || 1), department = get("department"), site = get("site"), status = get("status");
  const { data, error, load } = useEmployees("all", q, page, 50, department, site, status);
  const [editing, setEditing] = useState<EmployeeRow | "new" | null>(null);
  const [importing, setImporting] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);
  if (!data) return <ErrorNotice error={error} />;
  return (
    <div>
      <div className="page-head">
        <p className="muted">{data.counts.all === 0 ? t("employees.emptyHelp") : t("employees.intro", { n: num(data.counts.all, loc) })}</p>
        {can("employees.manage") && (
          <div className="actions">
            <button className="btn quiet" onClick={() => { setMessage(null); setEditing("new"); }}>{t("employees.add")}</button>
            <button className="btn quiet" onClick={() => { setMessage(null); setImporting(true); }}>{t("employees.import")}</button>
            {data.counts.all > 0 && <button className="btn quiet" onClick={() => { setProblem(null); downloadEmployees(t).catch(setProblem); }}>{t("employees.download")}</button>}
          </div>
        )}
      </div>
      {message && <Notice kind="success">{message}</Notice>}
      <div className="toolbar">
        <SearchBox label={t("employees.search")} value={q} onChange={(v) => set({ q: v })} />
        <GroupFilters department={department} site={site} onChange={set} />
        <Pick label={t("employees.status")} value={status} onChange={(v) => set({ status: v })}><option value="">{t("employees.anyStatus")}</option><option value="active">{t("employees.active")}</option><option value="left">{t("employees.left")}</option></Pick>
        {(q || department || site || status) && <span className="muted small">{t("employees.found", { n: num(data.total, loc) })}</span>}
      </div>
      <ErrorNotice error={error ?? problem} />
      {data.employees.length === 0 && data.counts.all > 0 && <p className="muted">{t("employees.noneFound")}</p>}
      {data.employees.length > 0 && (
        <div className="table-wrap" style={{ marginTop: "var(--s4)" }}>
          <table className="responsive">
            <thead><tr><th>{t("employees.employee")}</th><th>{t("employees.department")}</th><th>{t("employees.numbersCol")}</th><th>{t("employees.lastPunch")}</th><th>{t("employees.status")}</th>{can("employees.manage") && <th><span className="visually-hidden">{t("users.edit")}</span></th>}</tr></thead>
            <tbody>
              {data.employees.map((e) => (
                <tr key={e.id} data-disabled={e.status === "left"}>
                  <td><Link to={`/people/${e.id}`}>{e.nameMissing ? t("employees.noName") : e.name}</Link><span className="sub">{e.code}</span></td>
                  <td data-label={t("employees.department")}>{e.department}{e.site && <span className="sub">{e.site}</span>}</td>
                  <td data-label={t("employees.numbersCol")}>{e.numbers.length ? e.numbers.map((n) => <span key={`${n.sourceId}${n.enrolled}`} className="sub">{n.enrolled}, {n.source}</span>) : <span className="muted">—</span>}</td>
                  <td data-label={t("employees.lastPunch")}>{e.lastPunch ? wallClock(e.lastPunch, loc) : <span className="muted">{t("machines.never")}</span>}</td>
                  <td data-label={t("employees.status")}>{e.status === "left" ? <><Pill tone="off">{t("employees.left")}</Pill>{e.leftOn && <span className="sub">{day(e.leftOn, loc)}</span>}</> : <Pill tone="good">{t("employees.active")}</Pill>}</td>
                  {can("employees.manage") && <td><button className="btn quiet" onClick={() => { setMessage(null); setEditing(e); }} aria-label={`${t("users.edit")}: ${e.code}`}>{t("users.edit")}</button></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Pager page={page} pages={Math.max(1, Math.ceil(data.total / 50))} onPage={(p) => set({ page: String(p) })} />
      {importing && <EmployeeImport onClose={() => setImporting(false)} onDone={(m) => { setImporting(false); setMessage(m); void load(); }} />}
      {editing && <EditEmployee employee={editing === "new" ? null : editing} onClose={() => setEditing(null)}
        onSaved={(m) => { setEditing(null); setMessage(m); void load(); }} />}
    </div>
  );
}

export function EditEmployee({ employee, onClose, onSaved }: { employee: EmployeeRow | null; onClose: () => void; onSaved: (m: string) => void }) {
  const { t } = useI18n();
  const [f, setF] = useState({ code: employee?.code ?? "", name: employee?.nameMissing ? "" : employee?.name ?? "", department: employee?.department ?? "",
    status: employee?.status ?? "active", joinedOn: employee?.joinedOn ?? "", leftOn: employee?.leftOn ?? "", site: employee?.site ?? "", payGroupId: employee?.payGroupId ?? "" });
  const [groups, setGroups] = useState<PayGroup[]>([]);
  useEffect(() => { api<{ payGroups: PayGroup[] }>("GET", "/settings/pay-groups").then((r) => setGroups(r.payGroups)).catch(() => {}); }, []);
  const [error, setError] = useState<unknown>(null);
  const [problems, setProblems] = useState<Record<string, string>>({});
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!f.code.trim()) { setProblems({ code: t("errors.required") }); return; }
    const body = { code: f.code.trim(), name: f.name.trim(), department: f.department.trim() || null, status: f.status, joinedOn: f.joinedOn || null, leftOn: f.leftOn || null,
      site: f.site.trim() || null, ...(groups.length > 1 ? { payGroupId: f.payGroupId || null } : {}) };
    try {
      if (employee) await api("PATCH", `/employees/${employee.id}`, body); else await api("POST", "/employees", body);
      onSaved(t("employees.saved"));
    } catch (err) {
      const p = (err as { fieldProblems?: () => Record<string, string> }).fieldProblems?.() ?? {};
      if (p.code === "taken") setProblems({ code: t("errors.employee_code_taken") }); else setError(err);
    }
  }
  return (
    <Dialog open onClose={onClose} title={employee ? t("employees.editTitle", { code: employee.code }) : t("employees.add")}>
      <form className="form" onSubmit={save} noValidate>
        <Field label={t("employees.code")} value={f.code} maxLength={40} onChange={(e) => setF({ ...f, code: e.target.value })} problem={problems.code} />
        <Field label={t("employees.name")} value={f.name} maxLength={120} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <div className="row2">
          <Field label={t("employees.department")} value={f.department} maxLength={80} onChange={(e) => setF({ ...f, department: e.target.value })} />
          <Field label={t("employees.site")} hint={t("employees.siteHint")} value={f.site} maxLength={80} onChange={(e) => setF({ ...f, site: e.target.value })} />
        </div>
        {groups.length > 1 && (
          <div className="field"><label htmlFor="emp-pg">{t("employees.payGroup")}</label>
            <select id="emp-pg" value={groups.find((g) => g.id === f.payGroupId)?.isDefault ? "" : f.payGroupId} onChange={(e) => setF({ ...f, payGroupId: e.target.value })}>
              <option value="">{t("employees.payGroupDefault", { name: groups.find((g) => g.isDefault)?.name ?? "" })}</option>
              {groups.filter((g) => !g.isDefault).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select></div>
        )}
        <div className="row2">
          <Field label={t("employees.joinedOn")} type="date" value={f.joinedOn} onChange={(e) => setF({ ...f, joinedOn: e.target.value })} />
          <Field label={t("employees.leftOn")} type="date" value={f.leftOn} onChange={(e) => setF({ ...f, leftOn: e.target.value, status: e.target.value ? "left" : f.status })} />
        </div>
        <label className="check">
          <input type="checkbox" checked={f.status === "left"} onChange={(e) => setF({ ...f, status: e.target.checked ? "left" : "active" })} />
          <span>{t("employees.hasLeft")}</span>
        </label>
        {employee && <p className="small muted">{t("employees.editNote")}</p>}
        <ErrorNotice error={error} />
        <div className="actions"><button className="btn" type="submit">{t("common.save")}</button><button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button></div>
      </form>
    </Dialog>
  );
}

/* ---------------- Numbers to match ---------------- */

function Numbers() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const manage = can("employees.manage");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ enrolments: EnrolmentRow[]; total: number; counts: Record<string, number> } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [linking, setLinking] = useState<EnrolmentRow | null>(null);
  const [selected, setSelected] = useState<Record<string, { code: string; name: string }>>({});
  const key = (e: EnrolmentRow) => `${e.sourceId}|${e.enrolled}`;
  const load = useCallback(async () => {
    try { setData(await api("GET", `/enrolments?state=open&page=${page}&pageSize=50`)); setError(null); } catch (e) { setError(e); }
  }, [page]);
  useEffect(() => { void load(); }, [load]);

  async function linkSuggested(e: EnrolmentRow) {
    try { await api("POST", "/enrolments/link", { sourceId: e.sourceId, enrolled: e.enrolled, employeeId: e.suggestedId }); setMessage(t("employees.linked")); void load(); }
    catch (err) { setError(err); }
  }
  async function createSelected() {
    const items = Object.entries(selected).map(([k, v]) => { const [sourceId, enrolled] = k.split("|"); return { sourceId, enrolled, code: v.code.trim(), name: v.name.trim() }; });
    if (items.some((i) => !i.code)) { setError(new Error(t("employees.codeNeeded"))); return; }
    try { const r = await api<{ created: number }>("POST", "/enrolments/create-employees", { items }); setSelected({}); setMessage(t("employees.created", { n: r.created })); void load(); }
    catch (err) { setError(err); }
  }

  if (!data) return <ErrorNotice error={error} />;
  if (data.total === 0) return <div><h2 className="lead small-lead">{t("employees.numbersDone")}</h2><p className="lead-help">{t("employees.numbersDoneHelp")}</p>{message && <Notice kind="success">{message}</Notice>}</div>;
  const nSel = Object.keys(selected).length;
  return (
    <div>
      <p className="muted" style={{ marginBottom: "var(--s4)" }}>{t("employees.numbersIntro", { n: num(data.total, loc) })}</p>
      {message && <Notice kind="success">{message}</Notice>}
      <ErrorNotice error={error} />
      <div className="table-wrap" style={{ marginTop: "var(--s4)" }}>
        <table className="responsive">
          <thead><tr>{manage && <th><span className="visually-hidden">{t("employees.select")}</span></th>}<th>{t("employees.number")}</th><th>{t("employees.why")}</th><th>{t("machines.punches")}</th>{manage && <th><span className="visually-hidden">{t("employees.action")}</span></th>}</tr></thead>
          <tbody>
            {data.enrolments.map((e) => {
              const k = key(e), sel = selected[k];
              const one = e.people.length === 1 ? e.people[0]! : null;
              return (
                <tr key={k}>
                  {manage && <td>{e.state !== "ambiguous" && (
                    <input type="checkbox" aria-label={t("employees.selectNumber", { n: e.enrolled })} checked={!!sel}
                      onChange={(ev) => setSelected((s) => { const n = { ...s }; if (ev.target.checked) n[k] = { code: one?.code ?? e.enrolled, name: one?.name ?? "" }; else delete n[k]; return n; })} />)}</td>}
                  <td><strong>{e.enrolled}</strong><span className="sub">{e.sourceName}</span></td>
                  <td data-label={t("employees.why")}>
                    {e.state === "ambiguous" && <>{t("employees.whyAmbiguous", { n: e.people.length })}<ul className="plain small">{e.people.map((p, i) => <li key={i}>{p.code ?? "—"}, {p.name || t("employees.noName")}{p.status === "left" ? ` (${t("employees.left")})` : ""}</li>)}</ul></>}
                    {e.state === "unmatched" && (one ? (one.name ? t("employees.whyUnmatchedNamed", { name: one.name }) : t("employees.whyUnmatchedCode", { code: one.code ?? "" })) : t("employees.whyUnmatched"))}
                    {e.state === "suggested" && t("employees.whySuggested", { code: e.suggestedCode ?? "", name: e.suggestedName || "" })}
                    {sel && (
                      <div className="row2 inline-edit">
                        <Field label={t("employees.code")} value={sel.code} maxLength={40} onChange={(ev) => setSelected((s) => ({ ...s, [k]: { ...sel, code: ev.target.value } }))} />
                        <Field label={t("employees.name")} value={sel.name} maxLength={120} onChange={(ev) => setSelected((s) => ({ ...s, [k]: { ...sel, name: ev.target.value } }))} />
                      </div>
                    )}
                  </td>
                  <td data-label={t("machines.punches")}>{num(e.punches, loc)}{e.lastPunch && <span className="sub">{day(e.lastPunch, loc)}</span>}</td>
                  {manage && <td><div className="actions">
                    {e.state === "suggested" && <button className="btn quiet" onClick={() => linkSuggested(e)}>{t("employees.linkSuggested")}</button>}
                    <button className="btn quiet" onClick={() => setLinking(e)}>{t("employees.linkTo")}</button>
                  </div></td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Pager page={page} pages={Math.max(1, Math.ceil(data.total / 50))} onPage={setPage} />
      {manage && nSel > 0 && (
        <div className="sticky-bar"><span>{t("employees.selectedN", { n: nSel })}</span><button className="btn" onClick={createSelected}>{t("employees.createSelected", { n: nSel })}</button></div>
      )}
      {linking && <LinkDialog enrolment={linking} onClose={() => setLinking(null)} onLinked={() => { setLinking(null); setMessage(t("employees.linked")); void load(); }} />}
    </div>
  );
}

function LinkDialog({ enrolment, onClose, onLinked }: { enrolment: EnrolmentRow; onClose: () => void; onLinked: () => void }) {
  const { t } = useI18n();
  const [q, setQ] = useState(enrolment.people[0]?.code ?? "");
  const [found, setFound] = useState<EmployeeRow[]>([]);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    const h = setTimeout(() => { api<{ employees: EmployeeRow[] }>("GET", `/employees?view=all&pageSize=20&q=${encodeURIComponent(q)}`).then((r) => setFound(r.employees)).catch(setError); }, 200);
    return () => clearTimeout(h);
  }, [q]);
  async function link(id: string) {
    try { await api("POST", "/enrolments/link", { sourceId: enrolment.sourceId, enrolled: enrolment.enrolled, employeeId: id }); onLinked(); }
    catch (e) { setError(e); }
  }
  return (
    <Dialog open onClose={onClose} title={t("employees.linkTitle", { n: enrolment.enrolled, source: enrolment.sourceName })}>
      <div className="form">
        <Field label={t("employees.search")} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        <ul className="pick-list">
          {found.map((e) => (
            <li key={e.id}><button type="button" className="pick" onClick={() => link(e.id)}>
              <span>{e.nameMissing ? t("employees.noName") : e.name}</span><span className="sub">{e.code}{e.numbers.length ? `, ${e.numbers.map((n) => `${n.enrolled} (${n.source})`).join(", ")}` : ""}</span>
            </button></li>
          ))}
          {found.length === 0 && <li className="muted small">{t("employees.noneFound")}</li>}
        </ul>
        <p className="small muted">{t("employees.linkNote")}</p>
        <ErrorNotice error={error} />
        <div className="actions"><button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button></div>
      </div>
    </Dialog>
  );
}

/* ---------------- Missing names ---------------- */

function MissingNames() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const [page, setPage] = useState(1);
  const { data, error, load } = useEmployees("missing_names", "", page, 100);
  const [names, setNames] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  if (!data) return <ErrorNotice error={error} />;
  if (data.total === 0) return <div><h2 className="lead small-lead">{t("employees.namesDone")}</h2>{message && <Notice kind="success">{message}</Notice>}</div>;
  const items = Object.entries(names).filter(([, v]) => v.trim()).map(([id, name]) => ({ id, name: name.trim() }));
  async function save(e: FormEvent) {
    e.preventDefault();
    try { const r = await api<{ updated: number }>("POST", "/employees/names", { items }); setNames({}); setMessage(t("employees.namesSaved", { n: r.updated })); void load(); }
    catch (err) { setSaveError(err); }
  }
  return (
    <form onSubmit={save}>
      <p className="muted" style={{ marginBottom: "var(--s4)" }}>{t("employees.namesIntro", { n: num(data.total, loc) })}</p>
      {message && <Notice kind="success">{message}</Notice>}
      <div className="table-wrap" style={{ marginTop: "var(--s4)" }}>
        <table className="responsive">
          <thead><tr><th>{t("employees.code")}</th><th>{t("employees.numbersCol")}</th><th>{t("employees.name")}</th></tr></thead>
          <tbody>
            {data.employees.map((e) => (
              <tr key={e.id}>
                <td>{e.code}</td>
                <td data-label={t("employees.numbersCol")}>{e.numbers.map((n) => `${n.enrolled}, ${n.source}`).join(", ") || "—"}</td>
                <td data-label={t("employees.name")}>
                  <input className="cell-input" aria-label={t("employees.nameFor", { code: e.code })} value={names[e.id] ?? ""} maxLength={120} disabled={!can("employees.manage")}
                    onChange={(ev) => setNames((n) => ({ ...n, [e.id]: ev.target.value }))} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager page={page} pages={Math.max(1, Math.ceil(data.total / 100))} onPage={setPage} />
      <ErrorNotice error={saveError} />
      {can("employees.manage") && <div className="actions" style={{ marginTop: "var(--s5)" }}><button className="btn" type="submit" disabled={!items.length}>{t("employees.saveNames", { n: items.length })}</button></div>}
    </form>
  );
}

/* ---------------- Leavers still punching ---------------- */

function Leavers() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { data, error } = useEmployees("left_punching", "", 1, 200);
  if (!data) return <ErrorNotice error={error} />;
  if (data.total === 0) return <p className="muted">{t("employees.leaversNone")}</p>;
  return (
    <div>
      <div className="notice warn" role="status">{t("employees.leaversIntro", { n: data.total })}</div>
      <div className="table-wrap" style={{ marginTop: "var(--s4)" }}>
        <table className="responsive">
          <thead><tr><th>{t("employees.employee")}</th><th>{t("employees.leftOn")}</th><th>{t("employees.lastPunch")}</th></tr></thead>
          <tbody>{data.employees.map((e) => (
            <tr key={e.id}><td>{e.nameMissing ? e.code : e.name}<span className="sub">{e.code}</span></td>
              <td data-label={t("employees.leftOn")}>{e.leftOn ? day(e.leftOn, loc) : t("upload.noLeavingDate")}</td>
              <td data-label={t("employees.lastPunch")}>{wallClock(e.lastPunch, loc)}</td></tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );
}

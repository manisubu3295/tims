import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, type PunchRow } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice, Field } from "../components/ui";
import { num, today, wallClock } from "../format";

const addDays = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

/** Attendance, phase 2: the raw punches as read, every repeat included. Timesheets arrive in phase 3. */
export function Punches() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const [lastPunch, setLastPunch] = useState<string | null | undefined>(undefined);
  const to = params.get("to") ?? (lastPunch ? lastPunch.slice(0, 10) : today());
  const from = params.get("from") ?? addDays(to, -6);
  const q = params.get("q") ?? "";
  const page = Number(params.get("page") ?? 1);
  const [rows, setRows] = useState<PunchRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [search, setSearch] = useState(q);
  const pageSize = 100;

  useEffect(() => { api<{ lastPunch: string | null }>("GET", "/punches/summary").then((s) => setLastPunch(s.lastPunch)).catch(() => setLastPunch(null)); }, []);
  useEffect(() => {
    if (lastPunch === undefined && !params.get("to")) return;
    const qs = new URLSearchParams({ from, to, page: String(page), pageSize: String(pageSize), ...(q ? { q } : {}) });
    api<{ punches: PunchRow[]; total: number }>("GET", `/punches?${qs}`).then((r) => { setRows(r.punches); setTotal(r.total); setError(null); }).catch(setError);
  }, [from, to, q, page, lastPunch, params]);

  const set = (patch: Record<string, string>) => { const n = new URLSearchParams(params); for (const [k, v] of Object.entries(patch)) v ? n.set(k, v) : n.delete(k); if (!("page" in patch)) n.delete("page"); setParams(n); };
  if (lastPunch === null && !params.get("to")) {
    return (
      <section>
        <h1 className="lead">{t("punches.emptyLead")}</h1>
        <p className="lead-help">{t("punches.emptyHelp")}</p>
        {can("punches.import") && <div className="actions" style={{ marginTop: "var(--s5)" }}><Link className="btn" to="/machines/upload">{t("machines.upload")}</Link></div>}
      </section>
    );
  }
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <section>
      <h1 className="lead">{t("punches.lead", { n: num(total, loc) })}</h1>
      <p className="lead-help">{t("punches.help")}</p>
      <form className="filters" onSubmit={(e) => { e.preventDefault(); set({ q: search.trim() }); }}>
        <Field label={t("range.from")} type="date" value={from} max={to} onChange={(e) => e.target.value && set({ from: e.target.value })} />
        <Field label={t("range.to")} type="date" value={to} min={from} onChange={(e) => e.target.value && set({ to: e.target.value })} />
        <Field label={t("punches.search")} hint={t("punches.searchHint")} value={search} onChange={(e) => setSearch(e.target.value)} />
        <div className="actions"><button className="btn quiet" type="submit">{t("punches.find")}</button></div>
      </form>
      <ErrorNotice error={error} />
      {rows && rows.length === 0 && <p className="muted" style={{ marginTop: "var(--s5)" }}>{t("punches.none")}</p>}
      {rows && rows.length > 0 && (
        <>
          <div className="table-wrap" style={{ marginTop: "var(--s5)" }}>
            <table className="responsive">
              <thead><tr><th>{t("punches.time")}</th><th>{t("punches.employee")}</th><th>{t("punches.number")}</th><th>{t("punches.machine")}</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>{wallClock(r.at, loc, true)}</td>
                    <td data-label={t("punches.employee")}>{r.employeeId ? <>{r.name || <span className="muted">{t("employees.noName")}</span>}<span className="sub">{r.code}</span></> : <span className="tag warn">{t("punches.notMatched")}</span>}</td>
                    <td data-label={t("punches.number")}>{r.enrolled}</td>
                    <td data-label={t("punches.machine")}>{r.machine}{r.direction && <span className="sub">{r.direction}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager page={page} pages={pages} onPage={(p) => set({ page: String(p) })} />
        </>
      )}
    </section>
  );
}

export function Pager({ page, pages, onPage }: { page: number; pages: number; onPage: (p: number) => void }) {
  const { t } = useI18n();
  if (pages <= 1) return null;
  return (
    <nav className="actions pager" aria-label={t("common.pages")} style={{ marginTop: "var(--s4)" }}>
      <button className="btn quiet" disabled={page <= 1} onClick={() => onPage(page - 1)}>{t("common.previous")}</button>
      <span className="small muted">{t("common.pageOf", { page, pages })}</span>
      <button className="btn quiet" disabled={page >= pages} onClick={() => onPage(page + 1)}>{t("common.next")}</button>
    </nav>
  );
}

import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useAuth } from "../auth";
import { api, type DayStatus, type EmployeeRow, type Totals } from "../api";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice, Field } from "../components/ui";
import { addDays, clock, day, monday, monthEnd, monthName, monthStart, today, weekday } from "../format";
import { download, fileName, show, toCsv, toXlsx, type Cell, type Column, type Table } from "../export";

export const REPORT_KINDS = ["daily", "weekly", "muster", "late_early", "overtime", "missing", "employee", "compare"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
type T = (k: string, v?: Record<string, string | number>) => string;

interface DayRow { code: string; name: string; department: string | null; date: string; shift: string; status: DayStatus; firstIn: string | null; lastOut: string | null;
  workedMinutes: number; breakMinutes: number; payableMinutes: number; lateMinutes: number; earlyMinutes: number; otMinutes: number; otApprovedMinutes: number | null; exceptions: string[] }
interface GridRow { code: string; name: string; department: string | null; days: { date: string; status: DayStatus; payableMinutes: number; otMinutes: number }[]; totals: Totals }
export interface Report { kind: ReportKind; from: string; to: string; company: string; generatedAt: string; rows: any[]; totals?: Totals | null; compared?: number }

/** Report figures into one table, used by the preview, the CSV, the Excel file and the PDF alike. */
export function buildTable(r: Report, t: T, loc: string): Table {
  const range = r.from === r.to ? weekday(r.from, loc, true) : t("reports.range", { from: day(r.from, loc), to: day(r.to, loc) });
  const base = { title: t(`reports.kind_${r.kind}`), subtitle: `${r.company}. ${range}` };
  const C = (label: string, kind: Column["kind"] = "text"): Column => ({ label: t(label), kind });
  const note = (x: string[]) => x.map((c) => t(`exception.${c}`)).join(" ");
  const who: Column[] = [C("reports.col_code"), C("reports.col_name")];
  switch (r.kind) {
    case "daily": case "employee": {
      const rows = r.rows as DayRow[];
      const lead: Column[] = r.kind === "daily" ? [...who, C("reports.col_department")] : [C("reports.col_date")];
      return { ...base, ...(r.kind === "employee" && rows[0] ? { title: `${base.title}: ${rows[0].name || rows[0].code} (${rows[0].code})` } : {}),
        columns: [...lead, C("att.shift"), C("att.in"), C("att.out"), C("day.worked", "hours"), C("day.break", "hours"), C("att.paidHours", "hours"),
          C("reports.col_lateMin", "number"), C("reports.col_earlyMin", "number"), C("att.ot", "hours"), C("att.status"), C("reports.col_note")],
        rows: rows.map((x) => [...(r.kind === "daily" ? [x.code, x.name, x.department ?? ""] : [weekday(x.date, loc)]), x.shift, clock(x.firstIn, loc, x.date), clock(x.lastOut, loc, x.date),
          x.workedMinutes, x.breakMinutes, x.payableMinutes, x.lateMinutes || null, x.earlyMinutes || null, x.otMinutes, t(`status.${x.status}`), note(x.exceptions)]),
        foot: r.totals ? t("reports.employeeFoot", { present: r.totals.presentDays, absent: r.totals.absentDays, leave: r.totals.leaveDays, paid: r.totals.paidDays,
          hours: show(r.totals.payableMinutes, "hours") || "0:00", ot: show(r.totals.otMinutes, "hours") || "0:00", late: r.totals.lateDays }) : undefined };
    }
    case "weekly": case "muster": {
      const rows = r.rows as GridRow[];
      const dates = rows[0]?.days.map((d) => d.date) ?? [];
      const dayCols = dates.map((d) => ({ label: r.kind === "weekly" ? weekday(d, loc) : String(Number(d.slice(8))), kind: "text" as const }));
      const totals: Column[] = r.kind === "weekly"
        ? [C("att.paidDays", "number"), C("att.paidHours", "hours"), C("att.ot", "hours")]
        : [C("reports.col_present", "number"), C("reports.col_absent", "number"), C("reports.col_leave", "number"), C("reports.col_off", "number"),
           C("reports.col_holidays", "number"), C("att.paidDays", "number"), C("att.ot", "hours"), C("reports.col_lateDays", "number")];
      return { ...base, ...(r.kind === "muster" ? { title: `${base.title}: ${monthName(r.from, loc)}` } : {}),
        columns: [...who, ...dayCols, ...totals],
        rows: rows.map((x) => [x.code, x.name,
          ...x.days.map((d) => r.kind === "weekly" && d.payableMinutes ? `${t(`mark.${d.status}`)} ${show(d.payableMinutes, "hours")}` : t(`mark.${d.status}`)),
          ...(r.kind === "weekly" ? [x.totals.paidDays, x.totals.payableMinutes, x.totals.otMinutes]
            : [x.totals.presentDays, x.totals.absentDays, x.totals.leaveDays, x.totals.weeklyOffs, x.totals.holidays, x.totals.paidDays, x.totals.otMinutes, x.totals.lateDays])]),
        foot: dates.length ? LEGEND_KEYS.map((s) => `${t(`mark.${s}`)} ${t(`status.${s}`)}`).join(";  ") : undefined };
    }
    case "late_early":
      return { ...base, columns: [...who, C("reports.col_date"), C("att.shift"), C("att.in"), C("att.out"), C("reports.col_lateMin", "number"), C("reports.col_earlyMin", "number")],
        rows: r.rows.map((x: DayRow) => [x.code, x.name, weekday(x.date, loc), x.shift, clock(x.firstIn, loc, x.date), clock(x.lastOut, loc, x.date), x.lateMinutes || null, x.earlyMinutes || null]) };
    case "overtime":
      return { ...base, columns: [...who, C("reports.col_date"), C("reports.col_otKind"), C("att.paidHours", "hours"), C("att.ot", "hours"), C("reports.col_approved", "hours")],
        rows: r.rows.map((x: any) => [x.code, x.name, x.basis === "week" ? t("reports.weekOf", { day: day(x.date, loc) }) : weekday(x.date, loc),
          t(`reports.ot_${x.otKind ?? "normal"}`), x.payableMinutes, x.otMinutes, x.otApprovedMinutes === null ? t("reports.notYet") : x.otApprovedMinutes]) };
    case "missing":
      return { ...base, columns: [...who, C("reports.col_date"), C("att.shift"), C("reports.col_punches")],
        rows: r.rows.map((x: any) => [x.code, x.name, weekday(x.date, loc), x.shift, (x.punches as string[]).map((p) => clock(p, loc, x.date)).join(", ")]) };
    case "compare":
      return { ...base, columns: [...who, C("reports.col_date"), C("reports.col_timsIn"), C("reports.col_timsOut"), C("reports.col_vendorIn"), C("reports.col_vendorOut"), C("reports.col_difference")],
        rows: r.rows.map((x: any) => [x.code, x.name, weekday(x.date, loc), clock(x.firstIn, loc, x.date), clock(x.lastOut, loc, x.date), clock(x.vendorIn, loc, x.date), clock(x.vendorOut, loc, x.date), t(`reports.diff_${x.difference}`)]),
        foot: t("reports.compareFoot", { n: r.rows.length, total: r.compared ?? 0 }) };
  }
}
const LEGEND_KEYS: DayStatus[] = ["present", "half_day", "absent", "leave", "weekly_off", "holiday", "exception", "waiting"];

/** Default range for each report. */
function defaultRange(kind: ReportKind, period: { from: string; to: string } | null): { from: string; to: string } {
  const d = today();
  if (kind === "daily") return { from: d, to: d };
  if (kind !== "muster" && period) return { from: period.from, to: period.to };
  if (kind === "weekly") return { from: monday(d), to: addDays(monday(d), 6) };
  const lastMonth = monthStart(addDays(monthStart(d), -1));
  return { from: lastMonth, to: monthEnd(lastMonth) };
}

export function reportQuery(kind: ReportKind, from: string, to: string, employeeId?: string | null) {
  return new URLSearchParams({ from, to, ...(employeeId ? { employeeId } : {}) }).toString() + `&kind=${kind}`;
}

export function Reports() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [params, setParams] = useSearchParams();
  const kind = (REPORT_KINDS as readonly string[]).includes(params.get("kind") ?? "") ? params.get("kind") as ReportKind : "muster";
  // undefined: still asking; null: no pay period today, or this user may not see periods
  const [period, setPeriod] = useState<{ from: string; to: string } | null | undefined>(undefined);
  useEffect(() => { api<{ current: { from: string; to: string } | null }>("GET", "/periods").then((r) => setPeriod(r.current)).catch(() => setPeriod(null)); }, []);
  const dr = defaultRange(kind, period ?? null);
  const from = params.get("from") ?? dr.from;
  const to = kind === "daily" ? from : params.get("to") ?? dr.to;
  const employeeId = params.get("employeeId");
  const [employee, setEmployee] = useState<EmployeeRow | null>(null);
  const { can } = useAuth();
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const set = (p: Record<string, string | null>) => { const n = new URLSearchParams(params); for (const [k, v] of Object.entries(p)) v ? n.set(k, v) : n.delete(k); setParams(n); };

  useEffect(() => {
    setReport(null); setError(null);
    if (period === undefined || (kind === "employee" && !employeeId)) return;
    api<Report>("GET", `/reports/${kind}?${new URLSearchParams({ from, to, ...(employeeId ? { employeeId } : {}) })}`).then(setReport).catch(setError);
  }, [kind, from, to, employeeId, period]);
  const table = useMemo(() => (report ? buildTable(report, t, loc) : null), [report, t, loc]);
  const base = table ? `${table.title} ${from}${to !== from ? ` ${to}` : ""}` : "";

  async function pdf() {
    if (!table) return;
    const path = `/print/report?${reportQuery(kind, from, to, employeeId)}`;
    if (window.timsDesktop) {
      setBusy("pdf"); setError(null);
      try { await window.timsDesktop.savePdf(path, fileName(base, "pdf")); } catch (e) { setError(e); } finally { setBusy(null); }
    } else window.open(path, "_blank", "noopener");
  }

  return (
    <section>
      <h1 className="lead">{t("reports.lead")}</h1>
      <p className="lead-help">{t("reports.help")}</p>
      <div className="report-pick" role="radiogroup" aria-label={t("reports.choose")}>
        {REPORT_KINDS.map((k) => (
          <label key={k} className="radio"><input type="radio" name="kind" checked={kind === k} onChange={() => set({ kind: k, from: null, to: null })} />
            <span>{t(`reports.kind_${k}`)}</span><span className="hint">{t(`reports.about_${k}`)}</span></label>
        ))}
      </div>
      <div className="filters">
        {kind === "daily"
          ? <Field label={t("att.day")} type="date" value={from} max={today()} onChange={(e) => e.target.value && set({ from: e.target.value })} />
          : kind === "muster"
            ? <Field label={t("reports.month")} type="month" value={from.slice(0, 7)} onChange={(e) => e.target.value && set({ from: `${e.target.value}-01`, to: monthEnd(`${e.target.value}-01`) })} />
            : <>
                <Field label={t("range.from")} type="date" value={from} max={to} onChange={(e) => e.target.value && set({ from: e.target.value })} />
                <Field label={t("range.to")} type="date" value={to} min={from} max={addDays(from, 61)} onChange={(e) => e.target.value && set({ to: e.target.value })} />
              </>}
        {kind === "employee" && <EmployeePick value={employee} onPick={(e) => { setEmployee(e); set({ employeeId: e?.id ?? null }); }} />}
      </div>
      {can("salary.view") && <p className="small" style={{ marginTop: "var(--s4)" }}><Link to="/salary">{t("reports.salaryLink")}</Link></p>}
      <ErrorNotice error={error} />
      {kind === "employee" && !employeeId && <p className="muted" style={{ marginTop: "var(--s5)" }}>{t("reports.pickEmployee")}</p>}
      {!report && !error && (kind !== "employee" || employeeId) && <p className="muted" role="status" style={{ marginTop: "var(--s5)" }}>{t("app.loading")}</p>}
      {table && (
        <div className="section">
          <div className="page-head" style={{ marginBottom: "var(--s4)" }}>
            <div><h2>{table.title}</h2><p className="muted small">{table.subtitle}. {t("reports.rows", { n: table.rows.length })}</p></div>
            <div className="actions">
              <button className="btn" disabled={!table.rows.length} onClick={() => download(toXlsx(table), fileName(base, "xlsx"))}>{t("reports.excel")}</button>
              <button className="btn quiet" disabled={!table.rows.length} onClick={() => download(toCsv(table), fileName(base, "csv"))}>{t("reports.csv")}</button>
              <button className="btn quiet" disabled={!table.rows.length || busy === "pdf"} onClick={pdf}>{t("reports.pdf")}</button>
            </div>
          </div>
          {table.rows.length === 0 ? <p className="muted">{kind === "compare" ? t(report?.compared ? "reports.compareSame" : "reports.compareNone", { n: report?.compared ?? 0 }) : t("reports.empty")}</p> : <ReportTable table={table} limit={300} />}
        </div>
      )}
    </section>
  );
}

export function ReportTable({ table, limit }: { table: Table; limit?: number }) {
  const { t } = useI18n();
  const rows = limit ? table.rows.slice(0, limit) : table.rows;
  return (
    <>
      <div className="table-wrap report-table">
        <table>
          <thead><tr>{table.columns.map((c, i) => <th key={i} className={c.kind !== "text" ? "num" : undefined}>{c.label}</th>)}</tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i}>{r.map((v: Cell, j) => <td key={j} className={table.columns[j]?.kind !== "text" ? "num" : undefined}>{show(v, table.columns[j]?.kind ?? "text")}</td>)}</tr>)}</tbody>
        </table>
      </div>
      {limit && table.rows.length > limit && <p className="muted small" style={{ marginTop: "var(--s3)" }}>{t("reports.previewLimit", { n: limit, total: table.rows.length })}</p>}
      {table.foot && <p className="muted small report-foot">{table.foot}</p>}
    </>
  );
}

function EmployeePick({ value, onPick }: { value: EmployeeRow | null; onPick: (e: EmployeeRow | null) => void }) {
  const { t } = useI18n();
  const [q, setQ] = useState("");
  const [found, setFound] = useState<EmployeeRow[]>([]);
  useEffect(() => {
    if (!q.trim() || value) { setFound([]); return; }
    const h = setTimeout(() => { api<{ employees: EmployeeRow[] }>("GET", `/employees?q=${encodeURIComponent(q.trim())}&pageSize=8`).then((r) => setFound(r.employees)).catch(() => {}); }, 200);
    return () => clearTimeout(h);
  }, [q, value]);
  if (value) return <div className="field"><span className="label-like">{t("att.employee")}</span><p>{value.name || value.code} <span className="muted">{value.code}</span> <button className="btn link" onClick={() => { onPick(null); setQ(""); }}>{t("assign.change")}</button></p></div>;
  return (
    <div className="field" style={{ minWidth: 260 }}>
      <Field label={t("att.employee")} value={q} onChange={(e) => setQ(e.target.value)} />
      {found.length > 0 && <ul className="pick-list">{found.map((x) => <li key={x.id}><button type="button" className="pick" onClick={() => onPick(x)}>{x.name || x.code}<span className="sub">{x.code}</span></button></li>)}</ul>}
    </div>
  );
}

/** The print page for a report: no menu, A4, the whole table. The desktop app saves it as PDF; a browser prints it. */
export function PrintReport() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [params] = useSearchParams();
  const kind = params.get("kind") as ReportKind;
  const [table, setTable] = useState<Table | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    const q = new URLSearchParams(params); q.delete("kind");
    api<Report>("GET", `/reports/${kind}?${q}`).then((r) => setTable(buildTable(r, t, loc))).catch(setError);
  }, [params, kind, t, loc]);
  useEffect(() => {
    if (!table) return;
    document.title = table.title;
    document.body.dataset.ready = "1";             // the desktop app waits for this before making the PDF
    if (!window.timsDesktop && !params.has("noprint")) setTimeout(() => window.print(), 300);
  }, [table, params]);
  const wide = (table?.columns.length ?? 0) > 12;
  return (
    <main className={`print-page${wide ? " wide" : ""}`} id="main">
      <style>{`@page { size: A4 ${wide ? "landscape" : "portrait"}; margin: 12mm; }`}</style>
      <ErrorNotice error={error} />
      {table && (
        <>
          <header><h1>{table.title}</h1><p>{table.subtitle}</p></header>
          <ReportTable table={table} />
          <footer>{t("reports.printedOn", { when: new Date().toLocaleString(loc, { dateStyle: "medium", timeStyle: "short" }) })}</footer>
        </>
      )}
    </main>
  );
}

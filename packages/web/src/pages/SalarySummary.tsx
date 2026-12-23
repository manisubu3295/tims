import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, type Register, type SalarySetup } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice, Field, Notice } from "../components/ui";
import { day, monthName, money, num, today } from "../format";
import { download, fileName, toCsv, toXlsx, type Cell, type Table } from "../export";
import { SalaryTabs, sumMoney } from "./Salary";
import { ReportTable } from "./Reports";

type T = (k: string, v?: Record<string, string | number>) => string;
interface Sums { employees: number; gross: string; deductions: string; net: string }
interface Summary { company: string; address: string; runs: (Sums & { id: string; payGroup: string; from: string; to: string; payDay: string; paid: number })[]; months: (Sums & { month: string })[] }

function summaryTable(s: Summary, by: "run" | "month", from: string, to: string, t: T, loc: string): Table {
  const amounts = [t("salary.gross"), t("salary.deductions"), t("salary.net")].map((label) => ({ label, kind: "number" as const }));
  const list: Sums[] = by === "run" ? s.runs : s.months;
  const total = (k: "gross" | "deductions" | "net") => sumMoney(list.map((x) => x[k]));
  const text = (label: string) => ({ label, kind: "text" as const }), n = (label: string) => ({ label, kind: "number" as const });
  const m = (x: string) => monthName(`${x}-01`, loc);
  return {
    title: t("summary.title"), address: s.address || undefined, subtitle: `${s.company}. ${from === to ? m(from) : t("reports.range", { from: m(from), to: m(to) })}`,
    columns: by === "run" ? [text(t("approve.period")), text(t("approve.payGroup")), text(t("salary.payDay")), n(t("summary.people")), ...amounts] : [text(t("summary.month")), n(t("summary.people")), ...amounts],
    rows: [
      ...(by === "run" ? s.runs.map((r): Cell[] => [`${day(r.from, loc)} – ${day(r.to, loc)}`, r.payGroup, day(r.payDay, loc), r.employees, r.gross, r.deductions, r.net])
        : s.months.map((r): Cell[] => [m(r.month), r.employees, r.gross, r.deductions, r.net])),
      ...(list.length ? [[t("salary.total"), ...(by === "run" ? ["", "", null] : [null]), total("gross"), total("deductions"), total("net")] as Cell[]] : [])],
    foot: t(by === "run" ? "summary.footRun" : "summary.footMonth"),
  };
}

function useSummary(from: string, to: string) {
  const [s, setS] = useState<Summary | null>(null), [error, setError] = useState<unknown>(null);
  useEffect(() => { setS(null); setError(null); api<Summary>("GET", `/salary/summary?from=${from}&to=${to}`).then(setS).catch(setError); }, [from, to]);
  return { s, error };
}

/** Payroll summary: approved runs whole, or the same money shared between calendar months. */
export function SalarySummary() {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const [from, setFrom] = useState(today().slice(0, 7)), [to, setTo] = useState(today().slice(0, 7)), [by, setBy] = useState<"run" | "month">("run");
  const { s, error } = useSummary(from, to);
  const [failed, setFailed] = useState<unknown>(null);
  const table = s && summaryTable(s, by, from, to, t, loc), empty = !s?.runs.length;
  const name = `${t("summary.title")} ${from}${to === from ? "" : ` ${to}`}`;
  const pdf = async () => {
    const path = `/print/summary?from=${from}&to=${to}&by=${by}`;
    if (!window.timsDesktop) { window.open(path, "_blank", "noopener"); return; }
    try { setFailed(null); await window.timsDesktop.savePdf(path, fileName(name, "pdf")); } catch (e) { setFailed(e); }
  };
  return (
    <section>
      <SalaryTabs />
      <h1 className="lead">{!s ? t("app.loading") : empty ? t("summary.none") : t("summary.lead", { net: money(sumMoney((by === "run" ? s.runs : s.months).map((x) => x.net)), loc) })}</h1>
      <p className="lead-help">{t("summary.help")}</p>
      <div className="filters">
        <Field label={t("range.from")} type="month" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} />
        <Field label={t("range.to")} type="month" value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} />
        <div className="field"><label htmlFor="by">{t("summary.by")}</label><select id="by" value={by} onChange={(e) => setBy(e.target.value as "run" | "month")}><option value="run">{t("summary.byRun")}</option><option value="month">{t("summary.byMonth")}</option></select></div>
      </div>
      <ErrorNotice error={error ?? failed} />
      {table && !empty && <div className="section"><div className="actions" style={{ marginBottom: "var(--s4)" }}>
        <button className="btn" onClick={() => download(toXlsx(table), fileName(name, "xlsx"))}>{t("reports.excel")}</button>
        <button className="btn quiet" onClick={() => download(toCsv(table), fileName(name, "csv"))}>{t("reports.csv")}</button>
        <button className="btn quiet" onClick={() => void pdf()}>{t("reports.pdf")}</button></div><ReportTable table={table} /></div>}
      {s && by === "run" && !empty && <p className="small section">{t("summary.open")} {s.runs.map((r, i) => <span key={r.id}>{i > 0 && ", "}<Link to={`/salary/run/${r.id}`}>{day(r.from, loc)}</Link></span>)}</p>}
    </section>
  );
}

export function PrintSummary() {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const [p] = useSearchParams(), from = p.get("from") ?? "", to = p.get("to") ?? "";
  const { s, error } = useSummary(from, to);
  useEffect(() => { if (!s) return; document.body.dataset.ready = "1"; if (!window.timsDesktop && !p.has("noprint")) setTimeout(() => window.print(), 300); }, [s, p]);
  const table = s && summaryTable(s, p.get("by") === "month" ? "month" : "run", from, to, t, loc);
  return <main className="print-page" id="main"><style>{"@page { size: A4 portrait; margin: 12mm; }"}</style><ErrorNotice error={error} />
    {table && <><header><h1>{table.title}</h1><p>{table.subtitle}</p>{table.address && <p>{table.address}</p>}</header><ReportTable table={table} /></>}</main>;
}

interface Col { key: string; label: string }
const DEFAULT = ["code", "name", "department", "paid_days", "ot_hours", "gross", "deductions", "net"];

/** The payroll file: HR chooses the columns, their names and their order, and TIMS remembers them. */
export function PayrollFile({ runId }: { runId: string }) {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const { can } = useAuth();
  const [cols, setCols] = useState<Col[] | null>(null), [fixed, setFixed] = useState<string[]>([]), [setup, setSetup] = useState<SalarySetup | null>(null);
  const [error, setError] = useState<unknown>(null), [saved, setSaved] = useState(false), [busy, setBusy] = useState(false);
  useEffect(() => {
    Promise.all([api<{ columns: Col[] | null; available: string[] }>("GET", "/salary/file-layout"), api<SalarySetup>("GET", "/salary/setup")])
      .then(([l, s]) => { setFixed(l.available); setSetup(s); setCols(l.columns ?? DEFAULT.map((key) => ({ key, label: "" }))); }).catch(setError);
  }, []);
  const usual = useMemo(() => (k: string) => (k.startsWith("c:") ? setup?.components.find((c) => c.code === k.slice(2))?.name ?? k.slice(2) : t(`payfile.${k}`)), [setup, t]);
  if (!cols || !setup) return error ? <ErrorNotice error={error} /> : <p className="muted" role="status">{t("app.loading")}</p>;
  const change = (c: Col[]) => { setSaved(false); setCols(c); };
  const move = (i: number, by: number) => { const l = [...cols], [x] = l.splice(i, 1); l.splice(i + by, 0, x!); change(l); };
  const free = [...fixed, ...setup.components.map((c) => `c:${c.code}`)].filter((k) => !cols.some((c) => c.key === k));
  async function file(kind: "xlsx" | "csv") {
    setBusy(true); setError(null);
    try {
      const tb = payrollTable(await api<Register>("GET", `/salary/runs/${runId}/register`), cols!.map((c) => ({ key: c.key, label: c.label.trim() || usual(c.key) })), t, loc);
      download(kind === "xlsx" ? toXlsx(tb.table) : toCsv(tb.table), fileName(`${t("payfile.title")} ${tb.from}`, kind));
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  async function save() {
    setBusy(true); setError(null);
    try { await api("PUT", "/salary/file-layout", { columns: cols!.map((c) => ({ key: c.key, label: c.label.trim() })) }); setSaved(true); } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return (
    <div className="form">
      <p className="muted small">{t("payfile.help")}</p>
      <ul className="history">{cols.map((c, i) => { const u = usual(c.key); return <li key={c.key}>
        <Field label={u} placeholder={u} maxLength={60} value={c.label} onChange={(e) => change(cols.map((x, n) => (n === i ? { ...x, label: e.target.value } : x)))} />
        <span className="actions"><button className="btn link small" disabled={i === 0} aria-label={`${t("paySetup.up")}: ${u}`} onClick={() => move(i, -1)}>{t("paySetup.up")}</button>
          <button className="btn link small" disabled={i === cols.length - 1} aria-label={`${t("paySetup.down")}: ${u}`} onClick={() => move(i, 1)}>{t("paySetup.down")}</button>
          <button className="btn link small" disabled={cols.length === 1} aria-label={`${t("salary.remove")}: ${u}`} onClick={() => change(cols.filter((_, n) => n !== i))}>{t("salary.remove")}</button></span></li>; })}</ul>
      {free.length > 0 && <div className="field"><label htmlFor="pfa">{t("payfile.add")}</label><select id="pfa" value="" onChange={(e) => e.target.value && change([...cols, { key: e.target.value, label: "" }])}><option value="">{t("paySetup.choose")}</option>{free.map((k) => <option key={k} value={k}>{usual(k)}</option>)}</select></div>}
      <ErrorNotice error={error} />{saved && <Notice kind="success">{t("payfile.saved")}</Notice>}
      <div className="actions"><button className="btn" disabled={busy} onClick={() => void file("xlsx")}>{t("reports.excel")}</button><button className="btn quiet" disabled={busy} onClick={() => void file("csv")}>{t("reports.csv")}</button>
        {can("salary.run") && <button className="btn quiet" disabled={busy} onClick={() => void save()}>{t("payfile.save")}</button>}</div>
      <p className="muted small">{t("payfile.count", { n: num(cols.length, loc) })}</p>
    </div>
  );
}

const TEXT = new Set(["code", "name", "department", "from", "to", "pay_day", "paid_on", "paid_method"]);
export function payrollTable(r: Register, cols: Col[], t: T, _loc: string): { table: Table; from: string } {
  const value = (p: Register["payslips"][number], k: string): Cell => {
    const sum = (f: (l: (typeof p.result.lines)[number]) => boolean) => sumMoney(p.result.lines.filter(f).map((l) => l.amount));
    if (k.startsWith("c:")) return sum((l) => l.kind === "component" && l.code === k.slice(2));
    switch (k) {
      case "code": return p.code; case "name": return p.name; case "department": return p.department ?? "";
      case "from": return r.run.from; case "to": return r.run.to; case "pay_day": return r.run.payDay;   // plain dates: other programs read these
      case "paid_days": case "absent_days": case "ot_hours": return p.result.facts[k] ?? "0";
      case "one_off_earning": case "one_off_deduction": return sum((l) => l.kind === "one_off" && l.type === k.slice(8));
      case "late_earning": case "late_deduction": return sum((l) => l.kind === "adjustment" && l.type === k.slice(5));
      case "advance": return sum((l) => l.kind === "advance");
      case "gross": return p.gross; case "deductions": return p.deductions; case "net": return p.net;
      case "paid_on": return p.paidOn ?? ""; case "paid_method": return p.paidMethod ? t(`salary.method_${p.paidMethod}`) : "";
      default: return null;
    }
  };
  return { from: r.run.from, table: { title: t("payfile.title"), address: r.address || undefined, subtitle: `${r.company}. ${r.run.from} – ${r.run.to}`,
    columns: cols.map((c) => ({ label: c.label, kind: TEXT.has(c.key) ? "text" : "number" })), rows: r.payslips.map((p) => cols.map((c) => value(p, c.key))) } };
}

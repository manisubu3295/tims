import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, NavLink, Route, Routes, useNavigate, useParams } from "react-router";
import { api, type PayGroup, type PayLine, type Payslip, type PayslipPage, type Register, type RunDetail, type SalaryIssue, type SalaryPeriod } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { Pill } from "../components/kit";
import { day, instant, money, num, today } from "../format";
import { download, fileName, toCsv, toXlsx, type Column, type Table } from "../export";
import { People } from "./SalaryPeople";
import { PayrollFile, SalarySummary } from "./SalarySummary";

type T = (k: string, v?: Record<string, string | number>) => string;

export function Salary() {
  return <Routes><Route index element={<Runs />} /><Route path="people" element={<People />} /><Route path="summary" element={<SalarySummary />} /><Route path="run/:id" element={<Run />} /></Routes>;
}

export function SalaryTabs() {
  const { t } = useI18n();
  return <nav className="tabs" aria-label={t("nav.salary")}><NavLink to="/salary" end>{t("salary.runs")}</NavLink><NavLink to="/salary/people">{t("salary.people")}</NavLink><NavLink to="/salary/summary">{t("summary.title")}</NavLink></nav>;
}

/** Approved periods, each with its salary run. */
function Runs() {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const { can } = useAuth(), go = useNavigate();
  const [d, setD] = useState<{ payGroups: PayGroup[]; payGroup: PayGroup; unconfirmed: number; periods: SalaryPeriod[] } | null>(null);
  const [error, setError] = useState<unknown>(null), [busy, setBusy] = useState(false);
  const load = useCallback((g?: string) => { api<NonNullable<typeof d>>("GET", `/salary/runs${g ? `?payGroupId=${g}` : ""}`).then(setD).catch(setError); }, []);
  useEffect(() => load(), [load]);
  async function start(lockId: string) {
    setBusy(true); setError(null);
    try { go(`/salary/run/${(await api<{ id: string }>("POST", "/salary/runs", { lockId })).id}`); } catch (e) { setError(e); setBusy(false); }
  }
  const next = d?.periods.filter((p) => !p.runId).at(-1);
  return (
    <section>
      <SalaryTabs />
      <h1 className="lead">{!d ? t("app.loading") : !d.periods.length ? t("salary.leadNone") : next ? t("salary.leadNext", { from: day(next.from, loc), to: day(next.to, loc) }) : t("salary.leadDone")}</h1>
      <p className="lead-help">{t("salary.help")}</p>
      <ErrorNotice error={error} />
      {d && d.unconfirmed > 0 && <div className="section"><Notice>{t("salary.unconfirmed", { n: d.unconfirmed })} <Link to="/settings/checklist">{t("salary.openChecklist")}</Link></Notice></div>}
      {d && d.payGroups.length > 1 && (
        <div className="filters"><div className="field"><label htmlFor="sg">{t("approve.payGroup")}</label>
          <select id="sg" value={d.payGroup.id} onChange={(e) => load(e.target.value)}>{d.payGroups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select></div></div>
      )}
      {d && !d.periods.length && <div className="actions section"><Link className="btn" to="/attendance/approve">{t("salary.goApprove")}</Link></div>}
      {d && d.periods.length > 0 && (
        <div className="table-wrap section"><table>
          <thead><tr><th>{t("approve.period")}</th><th>{t("salary.payDay")}</th><th>{t("salary.state")}</th><th className="num">{t("salary.net")}</th><th /></tr></thead>
          <tbody>{d.periods.map((p) => (
            <tr key={p.lockId}>
              <td>{day(p.from, loc)} – {day(p.to, loc)}</td><td>{day(p.payDay, loc)}</td>
              <td><Pill tone={!p.runId ? "off" : p.status === "draft" ? "waiting" : p.paid === p.employees ? "good" : "present"}>{!p.runId ? t("salary.notStarted") : p.status === "draft" ? t("salary.draft") : p.paid === p.employees ? t("salary.allPaid") : t("salary.approvedPaid", { n: num(p.paid, loc), total: num(p.employees, loc) })}</Pill></td>
              <td className="num">{p.runId ? money(p.net, loc) : ""}</td>
              <td>{p.runId ? <Link to={`/salary/run/${p.runId}`}>{t("salary.open")}</Link>
                : can("salary.run") && <button className={`btn${p === next ? "" : " quiet"}`} disabled={busy} onClick={() => start(p.lockId)}>{t("salary.start")}</button>}</td>
            </tr>))}</tbody>
        </table></div>
      )}
    </section>
  );
}

export function issueText(i: SalaryIssue, t: T, loc: string): string {
  const d = i.detail ?? {};
  return t(`salary.issue_${i.code}`, {
    n: d.days ?? "", component: d.component ?? "", why: d.error ? t(`formula.${d.error}`, { name: d.name ?? "" }) : "", hours: d.hours ?? "",
    from: d.from ? day(d.from, loc) : "", to: d.to ? day(d.to, loc) : "", day: d.day ? day(d.day, loc) : "", amount: d.net || d.amount ? money(d.net ?? d.amount, loc) : "",
  });
}
const lineName = (l: PayLine, t: T, loc: string) => (l.kind === "adjustment" ? t("salary.lateLine", { day: day(l.code, loc) }) : l.name);

function Run() {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const { id = "" } = useParams(), go = useNavigate();
  const { can, state } = useAuth();
  const isAdmin = state.status === "signedIn" && state.me.role === "admin";
  const [d, setD] = useState<RunDetail | null>(null), [list, setList] = useState<PayslipPage | null>(null);
  const [q, setQ] = useState(""), [show, setShow] = useState("all"), [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null), [layout, setLayout] = useState(false);
  const [error, setError] = useState<unknown>(null), [busy, setBusy] = useState(false), [seen, setSeen] = useState(false);
  const [reason, setReason] = useState(""), [method, setMethod] = useState("cash"), [paidOn, setPaidOn] = useState(today()), [done, setDone] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [a, b] = await Promise.all([api<RunDetail>("GET", `/salary/runs/${id}`), api<PayslipPage>("GET", `/salary/runs/${id}/payslips?${new URLSearchParams({ q, show, page: String(page) })}`)]);
    setD(a); setList(b);
  }, [id, q, show, page]);
  useEffect(() => { const h = setTimeout(() => { load().catch(setError); }, q ? 200 : 0); return () => clearTimeout(h); }, [load, q]);

  async function act(path: string, body: unknown, after?: () => void) {
    setBusy(true); setError(null); setDone(null);
    try { await api("POST", `/salary/runs/${id}/${path}`, body); after?.(); return true; }
    catch (e) { setError(e); return false; }
    finally { setBusy(false); await load().catch(() => {}); }
  }
  if (!d || !list) return <section><SalaryTabs />{error ? <ErrorNotice error={error} /> : <p className="muted" role="status">{t("app.loading")}</p>}</section>;
  const { run, totals } = d, draft = run.status === "draft", edit = can("salary.run");
  const slip = list.payslips.find((p) => p.id === open || p.employeeId === open) ?? null;
  const files = async (kind: "xlsx" | "csv") => {
    setError(null);
    try { const tb = registerTable(await api<Register>("GET", `/salary/runs/${id}/register`), t, loc); download(kind === "xlsx" ? toXlsx(tb) : toCsv(tb), fileName(`${tb.title} ${run.from}`, kind)); } catch (e) { setError(e); }
  };
  const print = async (what: "payslips" | "register", employeeId?: string) => {
    const path = `/print/${what}?run=${id}${employeeId ? `&employeeId=${employeeId}` : ""}`;
    if (!window.timsDesktop) { window.open(path, "_blank", "noopener"); return; }
    setBusy(true); setError(null);
    try { await window.timsDesktop.savePdf(path, fileName(`${t(`salary.${what}`)} ${run.from}`, "pdf")); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return (
    <section>
      <p className="small"><Link to="/salary">{t("salary.back")}</Link></p>
      <h1 className="lead">{t(draft ? "salary.leadDraft" : "salary.leadApproved", { net: money(totals.net, loc), n: num(totals.employees, loc) })}</h1>
      <p className="lead-help">{run.payGroup}. {day(run.from, loc)} – {day(run.to, loc)}. {t("salary.payOn", { day: day(run.payDay, loc) })}</p>
      <dl className="facts section">
        <div><dt>{t("salary.gross")}</dt><dd>{money(totals.gross, loc)}</dd></div>
        <div><dt>{t("salary.deductions")}</dt><dd>{money(totals.deductions, loc)}</dd></div>
        <div><dt>{t("salary.net")}</dt><dd>{money(totals.net, loc)}</dd></div>
        {!draft && <div><dt>{t("salary.paidCount")}</dt><dd>{num(totals.paid, loc)} / {num(totals.employees, loc)}</dd></div>}
      </dl>
      <ErrorNotice error={error} />
      {done && <Notice kind="success">{done}</Notice>}

      {draft && edit && (
        <ol className="steps-list section">
          <li data-ok={!totals.blocked || undefined}><strong>{totals.blocked ? t("salary.stepBlocked", { n: num(totals.blocked, loc) }) : t("salary.stepBlockedOk")}</strong>
            {totals.blocked > 0 && <button className="btn link" onClick={() => { setShow("check"); setPage(1); }}>{t("salary.showThem")}</button>}</li>
          <li data-ok={!totals.warned || seen || undefined}><strong>{totals.warned ? t("salary.stepWarned", { n: num(totals.warned, loc) }) : t("salary.stepWarnedOk")}</strong>
            {totals.warned > 0 && <><button className="btn link" onClick={() => { setShow("check"); setPage(1); }}>{t("salary.showThem")}</button>
              <label className="check"><input type="checkbox" checked={seen} onChange={(e) => setSeen(e.target.checked)} /><span>{t("salary.seen")}</span></label></>}</li>
          {d.weeklyOtPeople > 0 && <li data-ok={run.weeklyOtApproved || undefined}><strong>{t("salary.weeklyOt", { n: num(d.weeklyOtPeople, loc) })}</strong>
            <label className="check"><input type="checkbox" disabled={busy} checked={run.weeklyOtApproved} onChange={(e) => void act("weekly-overtime", { approved: e.target.checked })} /><span>{t("salary.weeklyOtPay")}</span></label></li>}
        </ol>
      )}
      {draft && edit && (
        <div className="actions section">
          <button className="btn" disabled={busy || totals.blocked > 0 || (totals.warned > 0 && !seen)} onClick={() => void act("approve", { net: totals.net, acknowledged: seen }, () => setDone(t("salary.approvedNow")))}>{t("salary.approve")}</button>
          <button className="btn quiet" disabled={busy} onClick={() => void act("recalculate", {})}>{t("salary.recalculate")}</button>
        </div>
      )}
      {!draft && (
        <div className="actions section">
          <button className="btn" disabled={busy} onClick={() => void print("payslips")}>{t("salary.payslips")}</button>
          <button className="btn quiet" disabled={busy} onClick={() => void print("register")}>{t("salary.register")}</button>
          <button className="btn quiet" onClick={() => void files("xlsx")}>{t("reports.excel")}</button>
          <button className="btn quiet" onClick={() => void files("csv")}>{t("reports.csv")}</button>
          <button className="btn quiet" onClick={() => setLayout(true)}>{t("payfile.title")}</button>
        </div>
      )}
      {!draft && edit && totals.paid < totals.employees && (
        <div className="section"><h2>{t("salary.markPaid")}</h2><p className="muted small">{t("salary.markPaidHelp")}</p>
          <div className="filters">
            <Field label={t("salary.paidOn")} type="date" value={paidOn} max={today()} onChange={(e) => setPaidOn(e.target.value)} />
            <div className="field"><label htmlFor="pm">{t("salary.method")}</label><select id="pm" value={method} onChange={(e) => setMethod(e.target.value)}>{["cash", "bank", "upi"].map((m) => <option key={m} value={m}>{t(`salary.method_${m}`)}</option>)}</select></div>
            <button className="btn quiet" disabled={busy || !paidOn} onClick={async () => {
              const all = await api<Register>("GET", `/salary/runs/${id}/register`).catch((e) => { setError(e); return null; });
              const ids = all?.payslips.filter((p) => !p.paidOn).map((p) => p.employeeId) ?? [];
              if (ids.length) await act("paid", { employeeIds: ids, payment: { on: paidOn, method } });
            }}>{t("salary.markAll", { n: num(totals.employees - totals.paid, loc) })}</button>
          </div></div>
      )}

      <div className="filters">
        <Field label={t("salary.find")} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
        <div className="field"><label htmlFor="ss">{t("salary.show")}</label><select id="ss" value={show} onChange={(e) => { setShow(e.target.value); setPage(1); }}>
          {["all", "check", "unpaid"].map((s) => <option key={s} value={s}>{t(`salary.show_${s}`)}</option>)}</select></div>
      </div>
      {!list.payslips.length ? <p className="muted section">{t("salary.noneFound")}</p> : (
        <div className="table-wrap section"><table>
          <thead><tr><th>{t("att.employee")}</th><th className="num">{t("salary.gross")}</th><th className="num">{t("salary.deductions")}</th><th className="num">{t("salary.net")}</th><th>{t("salary.state")}</th></tr></thead>
          <tbody>{list.payslips.map((p) => (
            <tr key={p.id}>
              <td><button className="btn link" onClick={() => setOpen(p.employeeId)}>{p.name || p.code}</button> <span className="muted small">{p.code}</span></td>
              <td className="num">{money(p.gross, loc)}</td><td className="num">{money(p.deductions, loc)}</td><td className="num"><strong>{money(p.net, loc)}</strong></td>
              <td>{p.blocking ? <Pill tone="absent">{t("salary.mustFix")}</Pill> : p.paidOn ? <Pill tone="good">{t("salary.paidBy", { day: day(p.paidOn, loc), method: t(`salary.method_${p.paidMethod}`) })}</Pill> : p.warnings && draft ? <Pill tone="late">{t("salary.check")}</Pill> : ""}</td>
            </tr>))}</tbody>
        </table></div>
      )}
      {list.total > list.pageSize && <div className="actions" style={{ marginTop: "var(--s4)" }}>
        <button className="btn quiet" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t("salary.prev")}</button>
        <span className="muted small">{t("salary.pageOf", { page: num(page, loc), pages: num(Math.ceil(list.total / list.pageSize), loc) })}</span>
        <button className="btn quiet" disabled={page * list.pageSize >= list.total} onClick={() => setPage(page + 1)}>{t("salary.next")}</button></div>}

      {d.history.length > 0 && <div className="section"><h2>{t("salary.history")}</h2><ul className="history">{d.history.map((h) => <li key={h.at}><span>{h.reason}</span><span className="sub">{h.byName}, {instant(h.at, loc)}</span></li>)}</ul></div>}
      {edit && (draft || isAdmin) && (
        <details className="more section"><summary>{t(draft ? "salary.discard" : "salary.reopen")}</summary>
          <div className="form" style={{ marginTop: "var(--s3)" }}><p className="muted small">{t(draft ? "salary.discardHelp" : "salary.reopenHelp")}</p>
            {!draft && <Field label={t("day.reason")} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />}
            <div className="actions">{draft
              ? <button className="btn danger" disabled={busy} onClick={async () => { try { await api("POST", `/salary/runs/${id}/discard`, {}); go("/salary"); } catch (e) { setError(e); } }}>{t("salary.discardConfirm")}</button>
              : <button className="btn danger" disabled={busy || !reason.trim()} onClick={() => void act("reopen", { reason: reason.trim() }, () => { setReason(""); setSeen(false); })}>{t("salary.reopenConfirm")}</button>}</div></div></details>
      )}
      <Dialog open={layout} onClose={() => setLayout(false)} title={t("payfile.title")}>{layout && <PayrollFile runId={id} />}</Dialog>
      <Dialog open={!!slip} onClose={() => setOpen(null)} title={slip ? `${slip.name || slip.code} (${slip.code})` : ""}>
        {slip && <Slip p={slip} edit={draft && edit} busy={busy} act={act} error={error} onPrint={draft ? undefined : () => void print("payslips", slip.employeeId)}
          onUnpaid={!draft && edit && slip.paidOn ? () => void act("paid", { employeeIds: [slip.employeeId], payment: null }) : undefined} />}
      </Dialog>
    </section>
  );
}

/** One payslip: every line, and behind each amount the formula and the values it used. */
function Slip({ p, edit, busy, act, error, onPrint, onUnpaid }: { p: Payslip; edit: boolean; busy: boolean; act: (path: string, body: unknown) => Promise<boolean>; error: unknown; onPrint?: () => void; onUnpaid?: () => void }) {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const [f, setF] = useState({ type: "earning", name: "", amount: "", reason: "" }), [skip, setSkip] = useState(""), [piece, setPiece] = useState("");
  const usesPieces = p.result.issues.some((i) => i.code === "piece_missing") || p.result.lines.some((l) => l.working.some((w) => "piece_amount" in w.values));
  const add = async (e: FormEvent) => { e.preventDefault(); if (await act("one-offs", { ...f, name: f.name.trim(), reason: f.reason.trim(), employeeId: p.employeeId })) setF({ type: "earning", name: "", amount: "", reason: "" }); };
  return (
    <>
      <p className="day-say">{t("salary.slipSay", { net: money(p.net, loc), days: p.result.facts.paid_days ?? "0" })}</p>
      {p.result.issues.length > 0 && <Notice><ul className="plain">{p.result.issues.map((i, n) => <li key={n}>{issueText(i, t, loc)}</li>)}</ul></Notice>}
      <ul className="history">{p.result.lines.map((l, n) => (
        <li key={n}>
          <span className="pay-line"><span>{lineName(l, t, loc)}</span><strong>{l.type === "deduction" ? "− " : ""}{money(l.amount, loc)}</strong></span>
          {l.reducedFrom && <span className="sub">{t("salary.reducedFrom", { amount: money(l.reducedFrom, loc) })}</span>}
          {l.type === "info" && <span className="sub">{t("salary.infoLine")}</span>}
          {l.kind === "one_off" && l.note && <span className="sub">{l.note}</span>}
          {l.kind === "advance" && l.note && <span className="sub">{t("salary.advanceLeft", { amount: money(l.note, loc) })}</span>}
          {l.working.length > 0 && <details className="more"><summary>{t("salary.how")}</summary>{l.working.map((w, k) => (
            <p className="small working" key={k}>{l.working.length > 1 && l.kind === "component" && <>{day(w.from, loc)} – {day(w.to, loc)}: </>}<code>{w.formula}</code><br />
              <span className="muted">{Object.entries(w.values).map(([a, b]) => `${l.kind === "adjustment" ? t(`salary.${a}`) : a} = ${b}`).join(", ")}</span><br />= {w.result}</p>))}</details>}
          {edit && l.kind === "one_off" && <button className="btn link small" disabled={busy} onClick={() => void act(`one-offs/${l.code}/remove`, {})}>{t("salary.remove")}</button>}
          {edit && l.kind === "advance" && <form className="inline-form" onSubmit={async (e) => { e.preventDefault(); if (await act("skip-advance", { advanceId: l.code, skip: true, reason: skip.trim() })) setSkip(""); }}>
            <input className="cell-input" aria-label={t("salary.skipReason")} placeholder={t("salary.skipReason")} value={skip} maxLength={300} onChange={(e) => setSkip(e.target.value)} />
            <button className="btn quiet" disabled={busy || !skip.trim()}>{t("salary.skip")}</button></form>}
        </li>))}</ul>
      {edit && usesPieces && <form className="inline-form" onSubmit={async (e) => { e.preventDefault(); if (await act("pieces", { items: [{ employeeId: p.employeeId, amount: piece }] })) setPiece(""); }}>
        <Field label={t("salary.pieceAmount")} inputMode="decimal" pattern="\d{1,10}(\.\d{1,2})?" required value={piece} onChange={(e) => setPiece(e.target.value)} /><button className="btn quiet" disabled={busy}>{t("common.save")}</button></form>}
      {edit && <details className="more"><summary>{t("salary.addLine")}</summary><form className="form" onSubmit={add}>
        <div className="row2"><div className="field"><label htmlFor="ot">{t("salary.lineType")}</label><select id="ot" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}><option value="earning">{t("salary.type_earning")}</option><option value="deduction">{t("salary.type_deduction")}</option></select></div>
          <Field label={t("salary.amount")} inputMode="decimal" pattern="\d{1,10}(\.\d{1,2})?" required value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></div>
        <Field label={t("salary.lineName")} required maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <Field label={t("day.reason")} required maxLength={300} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} />
        <div className="actions"><button className="btn quiet" disabled={busy}>{t("salary.addLine")}</button></div></form></details>}
      <ErrorNotice error={error} />
      {(onPrint || onUnpaid) && <div className="actions">{onPrint && <button className="btn" disabled={busy} onClick={onPrint}>{t("salary.printOne")}</button>}{onUnpaid && <button className="btn quiet" disabled={busy} onClick={onUnpaid}>{t("salary.notPaid")}</button>}</div>}
    </>
  );
}

/** Adds amounts written with two decimals, as whole paise, so nothing passes through floating point. */
export function sumMoney(a: string[]): string {
  let n = 0n;
  for (const x of a) { const [r, p = ""] = x.replace("-", "").split("."); const v = BigInt(r + p.padEnd(2, "0")); n += x.startsWith("-") ? -v : v; }
  const s = (n < 0n ? -n : n).toString().padStart(3, "0");
  return `${n < 0n ? "-" : ""}${s.slice(0, -2)}.${s.slice(-2)}`;
}

/** Wage register as a table: one column per component that anyone in the run has. */
export function registerTable(r: Register, t: T, loc: string, signature = false): Table {
  const cols = new Map<string, { label: string; type: string }>();
  const key = (l: PayLine) => (l.kind === "component" ? l.code : l.kind);
  for (const type of ["earning", "deduction"]) for (const p of r.payslips) for (const l of p.result.lines) if (l.type === type && !cols.has(`${type}:${key(l)}`)) cols.set(`${type}:${key(l)}`, { type, label: l.kind === "component" ? l.name : t(`salary.col_${l.kind}`) });
  const cell = (p: Payslip, k: string) => { const a = p.result.lines.filter((l) => `${l.type}:${key(l)}` === k).map((l) => l.amount); return a.length ? sumMoney(a) : null; };
  const n = (label: string): Column => ({ label, kind: "number" }), x = (label: string): Column => ({ label, kind: "text" });
  const list = [...cols.entries()], e = list.filter(([, c]) => c.type === "earning"), d = list.filter(([, c]) => c.type === "deduction");
  const row = (p: Payslip) => [p.code, p.name, p.result.facts.paid_days ?? "0", p.result.facts.ot_hours ?? "0", ...e.map(([k]) => cell(p, k)), p.gross, ...d.map(([k]) => cell(p, k)), p.deductions, p.net];
  const sumOf = (k: string) => sumMoney(r.payslips.flatMap((p) => cell(p, k) ?? []));
  return {
    title: t("salary.register"), address: r.address || undefined, subtitle: `${r.company}. ${r.run.payGroup}. ${day(r.run.from, loc)} – ${day(r.run.to, loc)}`,
    columns: [x(t("reports.col_code")), x(t("reports.col_name")), n(t("att.paidDays")), n(t("salary.otHours")), ...e.map(([, c]) => n(c.label)), n(t("salary.gross")), ...d.map(([, c]) => n(c.label)), n(t("salary.deductions")), n(t("salary.net")), ...(signature ? [x(t("salary.signature"))] : [])],
    rows: [...r.payslips.map((p) => [...row(p), ...(signature ? [""] : [])]), ["", t("salary.total"), "", "", ...e.map(([k]) => sumOf(k)), r.totals.gross, ...d.map(([k]) => sumOf(k)), r.totals.deductions, r.totals.net, ...(signature ? [""] : [])]],
  };
}

import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { api, type PayLine, type Register } from "../api";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice } from "../components/ui";
import { day, money } from "../format";
import { ReportTable } from "./Reports";
import { registerTable } from "./Salary";

function useRegister() {
  const [params] = useSearchParams();
  const [r, setR] = useState<Register | null>(null), [error, setError] = useState<unknown>(null);
  const employee = params.get("employeeId");
  useEffect(() => { api<Register>("GET", `/salary/runs/${params.get("run")}/register${employee ? `?employeeId=${employee}` : ""}`).then(setR).catch(setError); }, [params, employee]);
  useEffect(() => {
    if (!r) return;
    document.body.dataset.ready = "1";
    if (!window.timsDesktop && !params.has("noprint")) setTimeout(() => window.print(), 300);
  }, [r, params]);
  return { r, error };
}

/** Payslips, two to an A4 page. Never splits one payslip across pages. */
export function PrintPayslips() {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const { r, error } = useRegister();
  const side = (title: string, lines: PayLine[], total: string) => (
    <table><thead><tr><th>{title}</th><th className="num">{t("salary.amount")}</th></tr></thead>
      <tbody>{lines.map((l, i) => <tr key={i}><td>{l.kind === "adjustment" ? t("salary.lateLine", { day: day(l.code, loc) }) : l.name}</td><td className="num">{money(l.amount, loc)}</td></tr>)}</tbody>
      <tfoot><tr><th>{t("salary.total")}</th><th className="num">{money(total, loc)}</th></tr></tfoot></table>
  );
  return (
    <main className="print-page" id="main">
      <style>{"@page { size: A4 portrait; margin: 12mm; }"}</style>
      <ErrorNotice error={error} />
      {r?.payslips.map((p) => {
        const shown = p.result.lines.filter((l) => l.show && (l.type === "info" || !/^0\.00$/.test(l.amount)));
        const hidden = p.result.lines.some((l) => !l.show && l.type !== "info" && l.amount !== "0.00");
        return (
          <article className="payslip" key={p.id}>
            <header><h1>{r.company}</h1>{r.address && <p>{r.address}</p>}<p>{t("salary.payslipFor", { from: day(r.run.from, loc), to: day(r.run.to, loc) })}{r.run.status === "draft" ? ` (${t("salary.draft")})` : ""}</p></header>
            <p><strong>{p.name || p.code}</strong> ({p.code}){p.department ? `, ${p.department}` : ""}</p>
            <p>{t("salary.slipDays", { paid: p.result.facts.paid_days ?? "0", absent: p.result.facts.absent_days ?? "0", ot: p.result.facts.ot_hours ?? "0" })}</p>
            <div className="payslip-sides">{side(t("salary.earnings"), shown.filter((l) => l.type === "earning"), p.gross)}{side(t("salary.deductions"), shown.filter((l) => l.type === "deduction"), p.deductions)}</div>
            {hidden && <p>{t("salary.hiddenLines")}</p>}
            {shown.filter((l) => l.type === "info").map((l, i) => <p key={i}>{l.name}: {money(l.amount, loc)}</p>)}
            <p className="payslip-net">{t("salary.net")}: <strong>{money(p.net, loc)}</strong></p>
            {p.paidOn && <p>{t("salary.paidBy", { day: day(p.paidOn, loc), method: t(`salary.method_${p.paidMethod}`) })}</p>}
            <p className="payslip-sign">{t("salary.signature")}</p>
          </article>
        );
      })}
    </main>
  );
}

/** The wage register, with a signature column for cash wages. */
export function PrintRegister() {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const { r, error } = useRegister();
  const table = r ? registerTable(r, t, loc, true) : null;
  return (
    <main className="print-page wide register-print" id="main">
      <style>{"@page { size: A4 landscape; margin: 10mm; }"}</style>
      <ErrorNotice error={error} />
      {table && <><header><h1>{table.title}</h1><p>{table.subtitle}{r!.run.status === "draft" ? ` (${t("salary.draft")})` : ""}</p>{table.address && <p>{table.address}</p>}</header><ReportTable table={table} /></>}
    </main>
  );
}

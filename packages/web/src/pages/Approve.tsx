import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, type PayGroup, type PeriodCheck, type PeriodRow, type TimesheetPage } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice, Field, Notice } from "../components/ui";
import { day, hhmm, instant, num, today, wallClock } from "../format";

/** Approve and lock a pay period. Exceptions block it; missing machine data blocks it unless the Admin overrides with a reason. */
export function Approve() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can, state } = useAuth();
  const isAdmin = state.status === "signedIn" && state.me.role === "admin";
  const [groups, setGroups] = useState<PayGroup[]>([]);
  const [groupId, setGroupId] = useState<string>("");
  const [periods, setPeriods] = useState<PeriodRow[] | null>(null);
  const [from, setFrom] = useState<string>("");
  const [check, setCheck] = useState<PeriodCheck | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [override, setOverride] = useState("");
  const [busy, setBusy] = useState(false);
  const [reopenReason, setReopenReason] = useState("");

  const loadPeriods = useCallback(async (gid?: string) => {
    const r = await api<{ payGroups: PayGroup[]; payGroup: PayGroup; periods: PeriodRow[] }>("GET", `/periods${gid ? `?payGroupId=${gid}` : ""}`);
    setGroups(r.payGroups); setGroupId(r.payGroup.id); setPeriods(r.periods);
    // the oldest finished period still open, else the current one
    const open = [...r.periods].reverse().find((p) => !p.lock && p.to < today());
    setFrom((f) => (f && r.periods.some((p) => p.from === f) ? f : (open ?? r.periods[0])?.from ?? ""));
  }, []);
  useEffect(() => { loadPeriods().catch(setError); }, [loadPeriods]);
  const loadCheck = useCallback(() => {
    if (!groupId || !from) return;
    setCheck(null);
    api<PeriodCheck>("GET", `/periods/check?payGroupId=${groupId}&from=${from}`).then((c) => { setCheck(c); setError(null); }).catch(setError);
  }, [groupId, from]);
  useEffect(loadCheck, [loadCheck]);

  async function approveOt() {
    if (!check) return;
    setBusy(true); setError(null);
    try {
      const items: { employeeId: string; day: string; otMinutes: number }[] = [];
      for (let page = 1; ; page++) {
        const r = await api<TimesheetPage>("GET", `/timesheet?from=${check.from}&to=${check.to}&status=ot&pageSize=200&page=${page}`);
        for (const e of r.employees) for (const d of e.days) if (d.otMinutes > 0 && d.otApprovedMinutes === null && !d.locked) items.push({ employeeId: e.employee.id, day: d.date, otMinutes: d.otMinutes });
        if (page * r.pageSize >= r.total) break;
      }
      if (items.length) await api("POST", "/corrections/approve-ot", { items, reason: t("approve.otReason") });
      setDone(t("approve.otDone", { n: num(items.length, loc) }));
      loadCheck();
    } catch (x) { setError(x); } finally { setBusy(false); }
  }
  async function lock() {
    if (!check) return;
    setBusy(true); setError(null); setDone(null);
    try {
      const r = await api<{ employees: number; adjustmentsCarried: number }>("POST", "/periods/lock", { payGroupId: groupId, from: check.from, ...(override.trim() ? { overrideReason: override.trim() } : {}) });
      setDone(t("approve.locked", { from: day(check.from, loc), to: day(check.to, loc), n: num(r.employees, loc) })
        + (r.adjustmentsCarried ? ` ${t("approve.carried", { n: num(r.adjustmentsCarried, loc) })}` : ""));
      setOverride("");
      await loadPeriods(groupId); loadCheck();
    } catch (x) { setError(x); } finally { setBusy(false); }
  }
  async function reopen(lockId: string) {
    setBusy(true); setError(null); setDone(null);
    try { await api("POST", `/periods/${lockId}/reopen`, { reason: reopenReason.trim() }); setDone(t("approve.reopened")); setReopenReason(""); await loadPeriods(groupId); loadCheck(); }
    catch (x) { setError(x); } finally { setBusy(false); }
  }

  const waiting = !!check && (check.waitingMachines.length > 0 || check.waitingDays > 0);
  const blocked = !check || check.exceptions > 0 || (waiting && !(isAdmin && override.trim()));
  const period = periods?.find((p) => p.from === from);
  return (
    <div>
      <h1 className="lead">
        {!check ? t("app.loading") : check.locked ? t("approve.leadLocked", { from: day(check.from, loc), to: day(check.to, loc) })
          : blocked && !waiting ? t("approve.leadBlocked", { n: num(check.exceptions, loc) }) : waiting ? t("approve.leadWaiting") : t("approve.leadReady", { from: day(check.from, loc), to: day(check.to, loc) })}
      </h1>
      <p className="lead-help">{t("approve.help")}</p>
      <div className="filters">
        {groups.length > 1 && (
          <div className="field"><label htmlFor="pg">{t("approve.payGroup")}</label>
            <select id="pg" value={groupId} onChange={(e) => { setFrom(""); loadPeriods(e.target.value).catch(setError); }}>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select></div>
        )}
        <div className="field"><label htmlFor="per">{t("approve.period")}</label>
          <select id="per" value={from} onChange={(e) => { setDone(null); setFrom(e.target.value); }}>
            {periods?.map((p) => <option key={p.from} value={p.from}>{t(p.lock ? "approve.periodLocked" : "approve.periodOpen", { from: day(p.from, loc), to: day(p.to, loc) })}</option>)}
          </select></div>
      </div>
      {done && <div style={{ marginTop: "var(--s5)" }}><Notice kind="success">{done}</Notice></div>}
      <ErrorNotice error={error} />

      {check && !check.locked && (
        <ol className="steps-list section">
          <li data-ok={check.exceptions === 0 || undefined}>
            <strong>{check.exceptions ? t("approve.stepExceptions", { n: num(check.exceptions, loc) }) : t("approve.stepExceptionsOk")}</strong>
            {check.exceptions > 0 && <Link to={`/attendance/check?from=${check.from}`}>{t("approve.goFix")}</Link>}
          </li>
          <li data-ok={!waiting || undefined}>
            <strong>{waiting ? t("approve.stepWaiting", { n: num(check.waitingMachines.length, loc) }) : t("approve.stepWaitingOk")}</strong>
            {check.waitingMachines.length > 0 && (
              <ul className="plain small">{check.waitingMachines.map((m) => <li key={m.id}>{m.name}: {m.completeUntil ? t("approve.dataUntil", { when: wallClock(m.completeUntil, loc) }) : t("approve.noData")}</li>)}</ul>
            )}
            {waiting && <span className="muted small">{t("approve.waitingHelp")}</span>}
          </li>
          <li data-ok={check.otToApprove === 0 || undefined}>
            <strong>{check.otToApprove ? t("approve.stepOt", { n: num(check.otToApprove, loc) }) : t("approve.stepOtOk")}</strong>
            {check.otToApprove > 0 && can("attendance.approve") && (
              <span className="actions"><button className="btn quiet" disabled={busy} onClick={approveOt}>{t("approve.approveOt")}</button>
                <Link to={`/reports?kind=overtime&from=${check.from}&to=${check.to}`}>{t("approve.seeOt")}</Link></span>
            )}
            {check.otToApprove > 0 && <span className="muted small">{t("approve.otHelp")}</span>}
            {check.overWeekly.length > 0 && <>
              <span>{t("approve.overWeekly", { n: num(check.overWeekly.length, loc) })}</span>
              <ul className="plain small">{check.overWeekly.slice(0, 20).map((x) => <li key={x.code + x.from}>{x.code} {x.name}: {t("approve.overWeeklyLine", { from: day(x.from, loc), hours: hhmm(x.otMinutes), limit: hhmm(x.limit) })}</li>)}</ul></>}
          </li>
        </ol>
      )}

      {check && !check.locked && can("attendance.approve") && (
        <div className="form section">
          {waiting && isAdmin && check.exceptions === 0 && (
            <Field label={t("approve.overrideReason")} hint={t("approve.overrideHint")} value={override} maxLength={300} onChange={(e) => setOverride(e.target.value)} />
          )}
          {waiting && !isAdmin && <p className="muted">{t("approve.askAdmin")}</p>}
          <div className="actions">
            <button className="btn" disabled={blocked || busy} onClick={lock}>{t("approve.lock", { n: num(check.employees, loc) })}</button>
          </div>
          <p className="muted small">{t("approve.lockNote")}</p>
        </div>
      )}

      {check?.locked && period?.lock && (
        <div className="section">
          <p>{t("approve.lockedBy", { name: period.lock.byName, when: instant(period.lock.lockedAt, loc) })}</p>
          {period.lock.overrideReason && <p className="muted">{t("approve.overrodeBecause", { reason: period.lock.overrideReason })}</p>}
          <p className="muted small">{t("approve.latePunches")}</p>
          {isAdmin && (
            <details className="more" style={{ marginTop: "var(--s4)" }}>
              <summary>{t("approve.reopen")}</summary>
              <div className="form" style={{ marginTop: "var(--s3)" }}>
                <p className="muted small">{t("approve.reopenHelp")}</p>
                <Field label={t("day.reason")} value={reopenReason} maxLength={300} onChange={(e) => setReopenReason(e.target.value)} />
                <div className="actions"><button className="btn danger" disabled={!reopenReason.trim() || busy} onClick={() => reopen(period.lock!.id)}>{t("approve.reopenConfirm")}</button></div>
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

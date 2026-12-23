import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router";
import { api, type EmployeeRow, type EmployeeTimesheet, type LeaveBalance, type LeaveChange } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { Initials, Pill, Stepper, TONE, useFilters } from "../components/kit";
import { addDays, clock, day, hhmm, monday, monthEnd, monthName, monthStart, num, today, wallClock, weekday } from "../format";
import { useShifts } from "./Attendance";
import { DayPanel } from "./DayPanel";
import { EditEmployee } from "./Employees";

/** Everything about one person's attendance: who they are, the month as a calendar, its totals, and leave left. */
export function Person() {
  const { id = "" } = useParams();
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const { can } = useAuth();
  const shifts = useShifts();
  const { get, set } = useFilters();
  const from = monthStart(/^\d{4}-\d{2}/.test(get("month")) ? `${get("month")}-01` : today()), to = monthEnd(from);
  const [e, setE] = useState<EmployeeRow | null>(null), [data, setData] = useState<EmployeeTimesheet | null>(null), [leave, setLeave] = useState<{ balances: LeaveBalance[]; adjustments: LeaveChange[] }>({ balances: [], adjustments: [] }), [adjusting, setAdjusting] = useState(false);
  const [error, setError] = useState<unknown>(null), [open, setOpen] = useState<string | null>(null), [editing, setEditing] = useState(false), [message, setMessage] = useState<string | null>(null);

  const loadPerson = useCallback(() => { api<{ employee: EmployeeRow }>("GET", `/employees/${id}`).then((r) => setE(r.employee)).catch(setError); }, [id]);
  useEffect(loadPerson, [loadPerson]);
  const load = useCallback(() => {
    api<EmployeeTimesheet>("GET", `/timesheet/employee/${id}?from=${from}&to=${to}`).then((r) => { setData(r); setError(null); }).catch(setError);
    api<typeof leave>("GET", `/leave/balances?employeeId=${id}&year=${from.slice(0, 4)}`).then(setLeave).catch(() => {});
  }, [id, from, to]);
  useEffect(() => { setData(null); load(); }, [load]);

  if (!e) return <section>{error ? <ErrorNotice error={error} /> : <p className="muted" role="status">{t("app.loading")}</p>}</section>;
  const name = e.nameMissing ? e.code : e.name, tt = data?.totals;
  const lead = data?.days[0] ? Math.round((Date.parse(from) - Date.parse(monday(from))) / 86_400_000) : 0;
  const go = (d: string) => set({ month: d.slice(0, 7) });
  return (
    <section>
      <div className="person-head">
        <Initials name={name} large />
        <div>
          <h1 className="lead">{name} <Pill tone={e.status === "left" ? "off" : "good"}>{t(e.status === "left" ? "employees.left" : "employees.active")}</Pill></h1>
          <p className="lead-help">{[e.code, e.department, e.site].filter(Boolean).join(", ")}</p>
        </div>
        <div className="actions">
          {can("employees.manage") && <button className="btn quiet" onClick={() => { setMessage(null); setEditing(true); }}>{t("person.edit")}</button>}
          {can("reports.view") && <Link className="btn quiet" to={`/reports?kind=employee&employeeId=${id}&from=${from}&to=${to}`}>{t("person.report")}</Link>}
        </div>
      </div>
      {message && <Notice kind="success">{message}</Notice>}
      <ErrorNotice error={error} />
      <div className="person">
        <div className="panel">
          <div className="panel-head"><h2>{monthName(from, loc)}</h2>
            <Stepper previous={t("att.previousMonth")} next={t("att.nextMonth")} onPrevious={() => go(addDays(from, -1))} onNext={() => go(addDays(to, 1))} nextDisabled={addDays(to, 1) > today()}>
              <input type="month" aria-label={t("reports.month")} value={from.slice(0, 7)} max={today().slice(0, 7)} onChange={(x) => x.target.value && go(x.target.value)} /></Stepper></div>
          {!data && !error && <p className="muted pad" role="status">{t("app.loading")}</p>}
          {data && !data.days.length && <p className="muted pad">{t("person.notHere")}</p>}
          {data && data.days.length > 0 && <>
            <dl className="strip">
              {([["home.present", tt!.presentDays], ["home.absent", tt!.absentDays], ["home.onLeave", tt!.leaveDays], ["reports.col_lateDays", tt!.lateDays]] as const).map(([k, n]) => <div key={k}><dt>{t(k)}</dt><dd>{num(n, loc)}</dd></div>)}
              <div><dt>{t("att.paidHours")}</dt><dd>{hhmm(tt!.payableMinutes)}</dd></div><div><dt>{t("att.ot")}</dt><dd>{hhmm(tt!.otMinutes)}</dd></div>
            </dl>
            <div className="calendar">
              {Array.from({ length: 7 }, (_, i) => <span className="dow" key={i} aria-hidden="true">{new Date(Date.UTC(2026, 10, 2 + i)).toLocaleDateString(loc, { timeZone: "UTC", weekday: "short" })}</span>)}
              {data.days.map((d, i) => {
                const tone = TONE[d.status], ahead = d.date > today();
                return (
                  <button key={d.date} type="button" className={`cal t-${ahead && d.status === "waiting" ? "ahead" : tone}`} style={i === 0 ? { gridColumnStart: lead + 1 } : undefined} onClick={() => setOpen(d.date)}
                    aria-label={`${weekday(d.date, loc, true)}: ${t(`status.${d.status}`)}${d.payableMinutes ? `, ${hhmm(d.payableMinutes)}` : ""}`}>
                    <b data-today={d.date === today() || undefined}>{Number(d.date.slice(8))}</b>
                    {!(ahead && d.status === "waiting") && <span>{d.firstIn || d.lastOut ? `${clock(d.firstIn, loc) || "?"} – ${clock(d.lastOut, loc) || "?"}` : t(`status.${d.status}`)}</span>}
                    {d.lateMinutes > 0 && <small><i className="dot t-late" />{t("att.late")} {t("att.minutes", { n: d.lateMinutes })}</small>}
                    {d.otMinutes > 0 && <small>{t("att.ot")} {hhmm(d.otMinutes)}</small>}
                  </button>
                );
              })}
            </div>
          </>}
        </div>
        <aside>
          <dl className="panel lines">
            <div><dt>{t("employees.lastPunch")}</dt><dd>{e.lastPunch ? wallClock(e.lastPunch, loc) : t("machines.never")}</dd></div>
            <div><dt>{t("employees.numbersCol")}</dt><dd>{e.numbers.map((n) => `${n.enrolled}, ${n.source}`).join("; ") || "–"}</dd></div>
            {e.joinedOn && <div><dt>{t("employees.joinedOn")}</dt><dd>{day(e.joinedOn, loc)}</dd></div>}
            {e.leftOn && <div><dt>{t("employees.leftOn")}</dt><dd>{day(e.leftOn, loc)}</dd></div>}
          </dl>
          {leave.balances.length > 0 && <div className="panel"><div className="panel-head"><h2>{t("person.leave", { year: from.slice(0, 4) })}</h2>
              {can("attendance.plan") && leave.balances.some((b) => b.left !== null) && <button type="button" className="btn link small" onClick={() => setAdjusting(true)}>{t("person.changeLeave")}</button>}</div>
            <dl className="lines">{leave.balances.map((b) => <div key={b.typeId}><dt>{b.name}{b.left !== null && <span className="sub">{[b.carried > 0 && t("person.carried", { n: num(b.carried, loc) }), t("person.credited", { n: num(b.credited, loc) }), b.adjusted !== 0 && t("person.adjusted", { n: `${b.adjusted > 0 ? "+" : ""}${num(b.adjusted, loc)}` }), t("person.taken", { taken: num(b.taken, loc) })].filter(Boolean).join(", ")}</span>}</dt>
              <dd>{b.left === null ? t("person.taken", { taken: num(b.taken, loc) }) : t("person.left", { n: num(b.left, loc) })}</dd></div>)}</dl>
            {leave.adjustments.length > 0 && <ul className="leave-changes">{leave.adjustments.map((a) => <li key={a.id}>{a.type} {a.days > 0 ? "+" : ""}{num(a.days, loc)}: {a.reason} <span className="muted">({a.byName})</span></li>)}</ul>}</div>}
        </aside>
      </div>
      {open && <DayPanel employeeId={id} date={open} shifts={shifts} onClose={() => setOpen(null)} onChanged={load} />}
      {adjusting && <AdjustLeave employeeId={id} year={Number(from.slice(0, 4))} balances={leave.balances.filter((b) => b.left !== null)} onClose={() => setAdjusting(false)} onSaved={() => { setAdjusting(false); setMessage(t("person.leaveChanged")); load(); }} />}
      {editing && <EditEmployee employee={e} onClose={() => setEditing(false)} onSaved={(m) => { setEditing(false); setMessage(m); loadPerson(); load(); }} />}
    </section>
  );
}

/** An opening balance, or a change to one, with a reason. */
function AdjustLeave({ employeeId, year, balances, onClose, onSaved }: { employeeId: string; year: number; balances: LeaveBalance[]; onClose: () => void; onSaved: () => void }) {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const [typeId, setTypeId] = useState(balances[0]?.typeId ?? ""), [days, setDays] = useState(""), [reason, setReason] = useState(""), [asked, setAsked] = useState(false), [error, setError] = useState<unknown>(null);
  const now = balances.find((b) => b.typeId === typeId)?.left ?? 0, n = Number(days);
  async function submit(e: FormEvent) {
    e.preventDefault(); setAsked(true);
    if (!n || !reason.trim()) return;
    try { await api("POST", "/leave/adjust", { employeeId, typeId, year, days: n, reason: reason.trim() }); onSaved(); } catch (x) { setError(x); }
  }
  return (
    <Dialog open onClose={onClose} title={t("person.changeLeaveTitle", { year })}>
      <form className="form" onSubmit={submit} noValidate>
        <div className="field"><label htmlFor="adj-type">{t("day.leaveType")}</label><select id="adj-type" value={typeId} onChange={(e) => setTypeId(e.target.value)}>{balances.map((b) => <option key={b.typeId} value={b.typeId}>{b.name}</option>)}</select></div>
        <Field label={t("person.changeDays")} hint={t("person.changeDaysHint")} type="number" step={0.5} min={-366} max={366} value={days} onChange={(e) => setDays(e.target.value)} problem={asked && !n ? t("errors.required") : null} />
        <p className="muted">{t("person.changeResult", { now: num(now, loc), then: num(now + (n || 0), loc) })}</p>
        <Field label={t("day.reason")} hint={t("day.reasonHint")} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} problem={asked && !reason.trim() ? t("errors.required") : null} />
        <ErrorNotice error={error} />
        <div className="actions"><button className="btn">{t("common.save")}</button><button type="button" className="btn quiet" onClick={onClose}>{t("common.cancel")}</button></div>
      </form>
    </Dialog>
  );
}

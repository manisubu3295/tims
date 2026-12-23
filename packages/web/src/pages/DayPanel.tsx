import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { api, type Day, type EmployeeTimesheet, type LeaveBalance, type LeaveType, type Shift } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { DayLine, DayScale, Stepper, dayScale } from "../components/kit";
import { today, addDays, clock, day, hhmm, instant, weekday } from "../format";

type Action = "add_punch" | "set_status" | "set_shift" | "approve_ot" | "accept" | "leave" | null;

/** One employee's day: what the punches say, why, and HR's changes (each with a reason). */
export function DayPanel({ employeeId, date: opened, shifts, onClose, onChanged }:
  { employeeId: string; date: string; shifts: Map<string, Shift>; onClose: () => void; onChanged: () => void }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const [date, setDate] = useState(opened);
  const [data, setData] = useState<EmployeeTimesheet | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [action, setAction] = useState<Action>(null);

  const go = (to: string) => { setData(null); setDone(null); setAction(null); setDate(to); };
  const load = useCallback(() => {
    let stale = false;
    api<EmployeeTimesheet>("GET", `/timesheet/employee/${employeeId}?from=${date}&to=${date}`).then((r) => { if (!stale) { setData(r); setError(null); } }).catch((x) => { if (!stale) setError(x); });
    return () => { stale = true; };
  }, [employeeId, date]);
  useEffect(load, [load]);
  const changed = (msg: string) => { setDone(msg); setAction(null); load(); onChanged(); };

  const d = data?.days[0];
  const e = data?.employee;
  const editable = !!d && !d.locked && can("attendance.edit") && d.status !== "not_employed";
  const mine = <A extends string>(list: readonly A[]) => list.filter((a) => a !== "approve_ot" || can("attendance.approve"));   // overtime is approved by HR
  const title = e ? `${e.name || e.code}, ${weekday(date, loc, true)}` : weekday(date, loc, true);
  // punches of this work day (night shifts run into the next morning)
  const dayPunches = (data?.punches ?? []).filter((p) => d?.punches.includes(p.at) || (p.ignored && p.at.slice(0, 10) >= date && p.at.slice(0, 10) <= addDays(date, 1)));

  return (
    <Dialog open onClose={onClose} title={title}>
      <div className="toolbar" style={{ margin: 0 }}>
        <Stepper previous={t("att.previousDay")} next={t("att.nextDay")} onPrevious={() => go(addDays(date, -1))} onNext={() => go(addDays(date, 1))} nextDisabled={date >= today()}><span>{weekday(date, loc)}</span></Stepper>
        <Link className="btn link end" to={`/people/${employeeId}?month=${date.slice(0, 7)}`} onClick={onClose}>{t("person.open")}</Link>
      </div>
      <ErrorNotice error={error} />
      {!data && !error && <p className="muted" role="status">{t("app.loading")}</p>}
      {d && e && (
        <>
          <p className="day-say">{explain(d, t)}</p>
          {(d.firstIn || d.lastOut) && <div><DayLine d={d} shifts={shifts} scale={dayScale([d], shifts)} /><DayScale scale={dayScale([d], shifts)} /></div>}
          {d.locked && <Notice>{t("day.lockedNote")}</Notice>}
          {done && <Notice kind="success">{done}</Notice>}
          <dl className="facts compact">
            <div><dt>{t("att.shift")}</dt><dd>{d.shiftIds.map((s) => shifts.get(s)?.name).filter(Boolean).join(" + ") || t("att.noShift")}</dd></div>
            <div><dt>{t("att.in")}</dt><dd>{clock(d.firstIn, loc, date) || "–"}</dd></div>
            <div><dt>{t("att.out")}</dt><dd>{clock(d.lastOut, loc, date) || "–"}</dd></div>
            <div><dt>{t("day.worked")}</dt><dd>{hhmm(d.workedMinutes)}</dd></div>
            <div><dt>{t("day.break")}</dt><dd>{hhmm(d.breakMinutes)}</dd></div>
            <div><dt>{t("att.paidHours")}</dt><dd>{hhmm(d.payableMinutes)}</dd></div>
            {d.lateMinutes > 0 && <div><dt>{t("att.late")}</dt><dd>{t("att.minutes", { n: d.lateMinutes })}</dd></div>}
            {d.earlyMinutes > 0 && <div><dt>{t("day.early")}</dt><dd>{t("att.minutes", { n: d.earlyMinutes })}</dd></div>}
            {d.otMinutes > 0 && <div><dt>{t("att.ot")}</dt><dd>{hhmm(d.otMinutes)}<span className="sub">{d.otApprovedMinutes === null ? t("day.otWaiting") : t("day.otApproved", { time: hhmm(d.otApprovedMinutes) })}</span></dd></div>}
          </dl>

          <div>
            <h2 className="small-h">{t("day.punches")}</h2>
            {dayPunches.length === 0 ? <p className="muted small">{t("day.noPunches")}</p> : (
              <ul className="punch-list">
                {dayPunches.map((p) => (
                  <li key={p.id} data-ignored={p.ignored || undefined}>
                    <span className="t">{clock(p.at, loc, date)}</span>
                    <span className="muted small">{p.machine}{p.direction ? `, ${p.direction}` : ""}{p.ignored ? `, ${t("day.notUsed")}` : ""}</span>
                    {editable && !p.ignored && <IgnorePunch employeeId={employeeId} date={date} punchId={p.id} onDone={() => changed(t("day.doneIgnored"))} />}
                  </li>
                ))}
                {d.repeatsIgnored > 0 && <li className="muted small">{t("day.repeats", { n: d.repeatsIgnored })}</li>}
              </ul>
            )}
          </div>

          {editable && !action && (
            <div className="actions">
              {mine(primary(d)).map((a, i) => (
                <button key={a} className={i === 0 ? "btn" : "btn quiet"} onClick={() => setAction(a)}>{t(`day.do_${a}`)}</button>
              ))}
              <details className="more">
                <summary>{t("day.otherChanges")}</summary>
                <div className="actions" style={{ marginTop: "var(--s3)" }}>
                  {(["add_punch", "set_status", "set_shift", "leave", "approve_ot", "accept"] as const).filter((a) => !primary(d).includes(a) && allowed(a, d) && mine([a]).length).map((a) =>
                    <button key={a} className="btn quiet" onClick={() => setAction(a)}>{t(`day.do_${a}`)}</button>)}
                </div>
              </details>
            </div>
          )}
          {editable && action && action !== "leave" && (
            <CorrectionForm action={action} d={d} date={date} employeeId={employeeId} shifts={shifts} onCancel={() => setAction(null)} onDone={changed} />
          )}
          {editable && action === "leave" && <LeaveForm employeeId={employeeId} date={date} onCancel={() => setAction(null)} onDone={changed} />}

          {data.leave.length > 0 && editable && (
            <div className="actions">
              <button className="btn link" onClick={async () => {
                try { await api("POST", "/leave/remove", { employeeId, day: date }); changed(t("day.doneLeaveRemoved")); } catch (x) { setError(x); }
              }}>{t("day.removeLeave", { type: data.leave[0]!.type })}</button>
            </div>
          )}

          {data.corrections.length > 0 && (
            <div>
              <h2 className="small-h">{t("day.history")}</h2>
              <ul className="history">
                {data.corrections.map((c) => (
                  <li key={c.id} data-revoked={c.revokedAt ? true : undefined}>
                    <span>{t(`day.kind_${c.kind}`, { time: c.punchAt ? clock(c.punchAt, loc, date) : "", status: c.status ? t(`status.${c.status}`) : "",
                      shift: c.shiftId ? shifts.get(c.shiftId)?.name ?? "" : "", ot: c.otMinutes !== null ? hhmm(c.otMinutes) : "" })}</span>
                    <span className="sub">{t("day.byOn", { name: c.byName, when: instant(c.createdAt, loc) })}: {c.reason}</span>
                    {c.revokedAt && <span className="sub">{t("day.withdrawnBy", { name: c.revokedByName ?? "", when: instant(c.revokedAt, loc) })}</span>}
                    {!c.revokedAt && editable && <Withdraw id={c.id} onDone={() => changed(t("day.doneWithdrawn"))} />}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {data.adjustments.length > 0 && (
            <div>
              <h2 className="small-h">{t("day.adjustments")}</h2>
              <ul className="history">{data.adjustments.map((a) => <li key={a.id}>{adjustmentText(a.delta, a.originalDay, t, loc)}</li>)}</ul>
            </div>
          )}
          <div className="actions"><button className="btn quiet" onClick={onClose}>{t("common.close")}</button></div>
        </>
      )}
    </Dialog>
  );
}

/** What the day says, in one sentence. */
function explain(d: Day, t: (k: string, v?: Record<string, string | number>) => string): string {
  const hours = hhmm(d.payableMinutes);
  switch (d.status) {
    case "present": return d.dayValue > 1 ? t("day.sayDouble", { hours }) : t("day.sayPresent", { hours });
    case "half_day": return t("day.sayHalf", { hours });
    case "absent": return d.payableMinutes ? t("day.sayAbsentShort", { hours }) : t("day.sayAbsent");
    case "exception": return d.exceptions.map((x) => t(`exception.${x.code}`)).join(" ");
    case "waiting": return t("day.sayWaiting");
    case "weekly_off": return d.payableMinutes ? t("day.sayOffWorked", { hours }) : t("day.sayOff");
    case "holiday": return d.payableMinutes ? t("day.sayHolidayWorked", { name: d.holiday ?? "", hours }) : t("day.sayHoliday", { name: d.holiday ?? "" });
    case "leave": return d.leaveValue === 0.5 ? t("day.sayHalfLeave", { hours }) : t("day.sayLeave");
    case "not_employed": return d.exceptions.length ? t("exception.punch_after_leaving") : t("day.sayNotEmployed");
  }
}

/** The one or two changes that fit this day best. */
function primary(d: Day): Exclude<Action, null>[] {
  const codes = d.exceptions.map((e) => e.code);
  if (codes.includes("missing_punch") || codes.includes("direction_mismatch")) return ["add_punch", "set_status"];
  if (codes.includes("leave_with_punches")) return ["leave", "set_status"];
  if (codes.includes("ot_over_limit")) return ["approve_ot", "accept"];
  if (codes.includes("auto_shift_tie") || codes.includes("punch_outside_shift") || codes.includes("long_day")) return ["set_shift", "accept"];
  if (d.exceptions.length) return ["accept", "set_status"];
  if (d.otMinutes > 0 && d.otApprovedMinutes === null) return ["approve_ot"];
  if (d.status === "absent") return ["leave", "add_punch"];
  return [];
}
function allowed(a: Exclude<Action, null>, d: Day): boolean {
  if (a === "approve_ot") return d.otMinutes > 0;
  if (a === "accept") return d.exceptions.length > 0;
  return true;
}

function CorrectionForm({ action, d, date, employeeId, shifts, onCancel, onDone }: {
  action: Exclude<Action, null | "leave">; d: Day; date: string; employeeId: string; shifts: Map<string, Shift>; onCancel: () => void; onDone: (m: string) => void }) {
  const { t } = useI18n();
  const [time, setTime] = useState("");
  const [punchDay, setPunchDay] = useState(date);
  const [direction, setDirection] = useState<"in" | "out" | "">(d.firstIn && !d.lastOut ? "out" : "");
  const [status, setStatus] = useState<"present" | "half_day" | "absent">("present");
  const [shiftId, setShiftId] = useState("");
  const [ot, setOt] = useState(String(d.otMinutes));
  const [reason, setReason] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const p: Record<string, string> = {};
    if (!reason.trim()) p.reason = t("errors.required");
    if (action === "add_punch" && !time) p.time = t("errors.required");
    if (action === "set_shift" && !shiftId) p.shift = t("errors.required");
    if (action === "approve_ot" && !(Number(ot) >= 0 && Number(ot) <= 1440)) p.ot = t("errors.invalid");
    setProblems(p);
    if (Object.keys(p).length) return;
    const body: Record<string, unknown> = { employeeId, day: date, kind: action, reason: reason.trim() };
    if (action === "add_punch") Object.assign(body, { punchAt: `${punchDay} ${time}`, direction: direction || null });
    if (action === "set_status") body.status = status;
    if (action === "set_shift") body.shiftId = shiftId;
    if (action === "approve_ot") body.otMinutes = Math.round(Number(ot));
    setBusy(true); setError(null);
    try { await api("POST", "/corrections", body); onDone(t(`day.done_${action}`)); }
    catch (x) { setError(x); } finally { setBusy(false); }
  }
  return (
    <form className="form" onSubmit={submit} noValidate>
      <h2 className="small-h">{t(`day.do_${action}`)}</h2>
      {action === "add_punch" && (
        <>
          <div className="row2">
            <Field label={t("day.punchTime")} type="time" value={time} onChange={(e) => setTime(e.target.value)} problem={problems.time} />
            <div className="field"><label htmlFor="pday">{t("day.punchDay")}</label>
              <select id="pday" value={punchDay} onChange={(e) => setPunchDay(e.target.value)}>
                <option value={date}>{t("day.sameDay")}</option><option value={addDays(date, 1)}>{t("day.nextMorning")}</option>
              </select></div>
          </div>
          <fieldset className="radio-list">
            <legend>{t("day.direction")}</legend>
            {(["out", "in", ""] as const).map((x) => (
              <label className="radio" key={x}><input type="radio" name="dir" checked={direction === x} onChange={() => setDirection(x)} /><span>{t(`day.dir_${x || "unknown"}`)}</span></label>
            ))}
          </fieldset>
          <p className="muted small">{t("day.addPunchNote")}</p>
        </>
      )}
      {action === "set_status" && (
        <fieldset className="radio-list">
          <legend>{t("day.markAs")}</legend>
          {(["present", "half_day", "absent"] as const).map((x) => (
            <label className="radio" key={x}><input type="radio" name="st" checked={status === x} onChange={() => setStatus(x)} /><span>{t(`status.${x}`)}</span></label>
          ))}
        </fieldset>
      )}
      {action === "set_shift" && (
        <div className="field" data-invalid={problems.shift ? "true" : undefined}><label htmlFor="sh">{t("day.whichShift")}</label>
          <select id="sh" value={shiftId} onChange={(e) => setShiftId(e.target.value)}>
            <option value="">{t("day.chooseShift")}</option>
            {[...shifts.values()].filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{t("day.shiftOption", { name: s.name, start: s.start, end: s.end })}</option>)}
          </select>{problems.shift && <span className="problem">{problems.shift}</span>}</div>
      )}
      {action === "approve_ot" && (
        <Field label={t("day.otMinutes")} hint={t("day.otMinutesHint", { time: hhmm(d.otMinutes) })} type="number" min={0} max={1440} value={ot} onChange={(e) => setOt(e.target.value)} problem={problems.ot} />
      )}
      {action === "accept" && <p className="muted">{t("day.acceptNote")}</p>}
      <Field label={t("day.reason")} hint={t("day.reasonHint")} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} problem={problems.reason} />
      <ErrorNotice error={error} />
      <div className="actions">
        <button className="btn" type="submit" disabled={busy}>{t(`day.save_${action}`)}</button>
        <button className="btn quiet" type="button" onClick={onCancel}>{t("common.cancel")}</button>
      </div>
    </form>
  );
}

function LeaveForm({ employeeId, date, onCancel, onDone }: { employeeId: string; date: string; onCancel: () => void; onDone: (m: string) => void }) {
  const { t } = useI18n();
  const [types, setTypes] = useState<LeaveType[] | null>(null);
  const [typeId, setTypeId] = useState("");
  const [to, setTo] = useState(date);
  const [half, setHalf] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { api<{ leaveTypes: LeaveType[] }>("GET", "/settings/leave-types").then((r) => { const a = r.leaveTypes.filter((x) => x.active); setTypes(a); if (a[0]) setTypeId(a[0].id); }).catch(setError); }, []);
  const type = types?.find((x) => x.id === typeId);
  const [left, setLeft] = useState<LeaveBalance[]>([]);
  useEffect(() => { api<{ balances: LeaveBalance[] }>("GET", `/leave/balances?employeeId=${employeeId}&year=${date.slice(0, 4)}`).then((r) => setLeft(r.balances)).catch(() => {}); }, [employeeId, date]);
  const mine = left.find((b) => b.typeId === typeId)?.left ?? null;
  if (types && types.length === 0) return <Notice>{t("day.noLeaveTypes")}</Notice>;
  return (
    <form className="form" onSubmit={async (e) => {
      e.preventDefault(); setError(null);
      try { const r = await api<{ days: number }>("POST", "/leave", { employeeId, from: date, to: half ? date : to, typeId, half, reason: reason.trim() }); onDone(t("day.doneLeave", { n: r.days })); }
      catch (x) { setError(x); }
    }}>
      <h2 className="small-h">{t("day.do_leave")}</h2>
      <div className="field"><label htmlFor="lt">{t("day.leaveType")}</label>
        <select id="lt" value={typeId} onChange={(e) => setTypeId(e.target.value)}>
          {types?.map((x) => <option key={x.id} value={x.id}>{x.name} ({x.paid ? t("day.paid") : t("day.unpaid")})</option>)}
        </select>{mine !== null && <span className="hint">{t("person.left", { n: mine })}</span>}</div>
      {type?.halfAllowed && <label className="check"><input type="checkbox" checked={half} onChange={(e) => setHalf(e.target.checked)} /><span>{t("day.halfDay")}</span></label>}
      {!half && <Field label={t("day.leaveTo")} hint={t("day.leaveToHint")} type="date" value={to} min={date} max={addDays(date, 61)} onChange={(e) => setTo(e.target.value || date)} />}
      <Field label={t("day.reasonOptional")} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />
      <ErrorNotice error={error} />
      <div className="actions"><button className="btn" type="submit" disabled={!typeId}>{t("day.save_leave")}</button>
        <button className="btn quiet" type="button" onClick={onCancel}>{t("common.cancel")}</button></div>
    </form>
  );
}

function IgnorePunch({ employeeId, date, punchId, onDone }: { employeeId: string; date: string; punchId: string; onDone: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<unknown>(null);
  if (!open) return <button className="btn link small" onClick={() => setOpen(true)}>{t("day.ignorePunch")}</button>;
  return (
    <form className="inline-form" onSubmit={async (e) => {
      e.preventDefault(); if (!reason.trim()) return;
      try { await api("POST", "/corrections", { employeeId, day: date, kind: "ignore_punch", rawPunchId: punchId, reason: reason.trim() }); onDone(); } catch (x) { setError(x); }
    }}>
      <input className="cell-input" aria-label={t("day.reason")} placeholder={t("day.reason")} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />
      <button className="btn quiet" type="submit" disabled={!reason.trim()}>{t("day.ignoreConfirm")}</button>
      <button className="btn link" type="button" onClick={() => setOpen(false)}>{t("common.cancel")}</button>
      <ErrorNotice error={error} />
    </form>
  );
}

function Withdraw({ id, onDone }: { id: string; onDone: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<unknown>(null);
  if (!open) return <button className="btn link small" onClick={() => setOpen(true)}>{t("day.withdraw")}</button>;
  return (
    <form className="inline-form" onSubmit={async (e) => {
      e.preventDefault(); if (!reason.trim()) return;
      try { await api("POST", `/corrections/${id}/revoke`, { reason: reason.trim() }); onDone(); } catch (x) { setError(x); }
    }}>
      <input className="cell-input" aria-label={t("day.reason")} placeholder={t("day.reason")} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />
      <button className="btn quiet" type="submit" disabled={!reason.trim()}>{t("day.withdrawConfirm")}</button>
      <button className="btn link" type="button" onClick={() => setOpen(false)}>{t("common.cancel")}</button>
      <ErrorNotice error={error} />
    </form>
  );
}

export function adjustmentText(delta: Record<string, number | string>, originalDay: string, t: (k: string, v?: Record<string, string | number>) => string, loc: string): string {
  const parts: string[] = [];
  if (typeof delta.dayValue === "number") parts.push(t("adj.days", { n: signed(delta.dayValue) }));
  if (typeof delta.payableMinutes === "number") parts.push(t("adj.hours", { time: signedHm(delta.payableMinutes) }));
  if (typeof delta.otMinutes === "number") parts.push(t("adj.ot", { time: signedHm(delta.otMinutes) }));
  if (typeof delta.weeklyOtMinutes === "number") parts.push(t("adj.weeklyOt", { time: signedHm(delta.weeklyOtMinutes) }));
  if (typeof delta.lateMinutes === "number") parts.push(t("adj.late", { n: signed(delta.lateMinutes) }));
  return t("adj.line", { day: day(originalDay, loc), what: parts.join(", ") || t("adj.other") });
}
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const signedHm = (n: number) => (n > 0 ? `+${hhmm(n)}` : hhmm(n));

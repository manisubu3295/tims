import { useCallback, useEffect, useState } from "react";
import { Link, NavLink, Navigate, Route, Routes, useSearchParams } from "react-router";
import { api, type Day, type DayStatus, type ExceptionItem, type LowPunch, type Shift, type TimesheetPage } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice, Field } from "../components/ui";
import { Muster, dayParts, type MarkKind } from "../components/Muster";
import { addDays, clock, day, hhmm, monday, monthEnd, monthName, monthStart, num, today, weekday } from "../format";
import { Pager, Punches } from "./Punches";
import { DayPanel } from "./DayPanel";
import { Approve } from "./Approve";

/** Attendance: the day, the week, the month (as a muster register), what to check, and approval. */
export function Attendance() {
  const { t } = useI18n();
  return (
    <section>
      <nav className="tabs" aria-label={t("nav.attendance")}>
        <NavLink to="/attendance/day">{t("att.tabDay")}</NavLink>
        <NavLink to="/attendance/week">{t("att.tabWeek")}</NavLink>
        <NavLink to="/attendance/month">{t("att.tabMonth")}</NavLink>
        <NavLink to="/attendance/check">{t("att.tabCheck")}</NavLink>
        <NavLink to="/attendance/approve">{t("att.tabApprove")}</NavLink>
        <NavLink to="/attendance/punches">{t("att.tabPunches")}</NavLink>
      </nav>
      <Routes>
        <Route index element={<Navigate to="/attendance/day" replace />} />
        <Route path="day" element={<DayView />} />
        <Route path="week" element={<GridView span="week" />} />
        <Route path="month" element={<GridView span="month" />} />
        <Route path="check" element={<CheckView />} />
        <Route path="approve" element={<Approve />} />
        <Route path="punches" element={<Punches />} />
        <Route path="*" element={<Navigate to="/attendance/day" replace />} />
      </Routes>
    </section>
  );
}

/** Shift names, read once per screen. */
export function useShifts() {
  const [shifts, setShifts] = useState<Map<string, Shift>>(new Map());
  useEffect(() => { api<{ shifts: Shift[] }>("GET", "/settings/shifts").then((r) => setShifts(new Map(r.shifts.map((s) => [s.id, s])))).catch(() => {}); }, []);
  return shifts;
}

export function useParam(name: string, fallback: string): [string, (v: string, extra?: Record<string, string>) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(name) ?? fallback;
  const set = (v: string, extra: Record<string, string> = {}) => {
    const n = new URLSearchParams(params);
    for (const [k, x] of Object.entries({ [name]: v, ...extra })) x ? n.set(k, x) : n.delete(k);
    if (!("page" in extra)) n.delete("page");
    setParams(n);
  };
  return [value, set];
}

const CHIP_MARK: Partial<Record<string, MarkKind>> = { present: "present", absent: "absent", late: "late", leave: "leave", problem: "problem" };
const FILTERS = ["", "present", "absent", "late", "leave", "problem"] as const;

function DayView() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const shifts = useShifts();
  const [date, setDate] = useParam("date", today());
  const [params, setParams] = useSearchParams();
  const status = params.get("status") ?? "";
  const q = params.get("q") ?? "";
  const page = Number(params.get("page") ?? 1);
  const [search, setSearch] = useState(q);
  const [data, setData] = useState<TimesheetPage | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<{ employeeId: string; date: string } | null>(null);

  const load = useCallback(() => {
    const qs = new URLSearchParams({ from: date, to: date, page: String(page), pageSize: "100", ...(status ? { status } : {}), ...(q ? { q } : {}) });
    api<TimesheetPage>("GET", `/timesheet?${qs}`).then((r) => { setData(r); setError(null); }).catch(setError);
  }, [date, status, q, page]);
  useEffect(load, [load]);
  const setFilter = (k: string, v: string) => { const n = new URLSearchParams(params); v ? n.set(k, v) : n.delete(k); n.delete("page"); setParams(n); };

  const c = data?.counts ?? {};
  const present = (c.present ?? 0) + (c.half_day ?? 0);
  const problems = (c.exception ?? 0) + (c.waiting ?? 0);
  return (
    <div>
      <h1 className="lead">
        {!data ? t("app.loading")
          : data.total === 0 && !q && !status ? t("att.dayNobody", { date: weekday(date, loc, true) })
          : t("att.dayLead", { date: weekday(date, loc, true), present: num(present, loc), absent: num(c.absent ?? 0, loc) })}
      </h1>
      <p className="lead-help">
        {data && (problems > 0 ? t("att.dayProblems", { n: num(problems, loc) }) : t("att.dayNoProblems"))}
      </p>
      {data && data.total > 0 && <Muster parts={dayParts(c)} />}
      <div className="filters">
        <div className="actions" role="group" aria-label={t("att.chooseDay")}>
          <button className="btn quiet" onClick={() => setDate(addDays(date, -1))}>{t("att.previousDay")}</button>
          <button className="btn quiet" onClick={() => setDate(addDays(date, 1))} disabled={date >= today()}>{t("att.nextDay")}</button>
        </div>
        <Field label={t("att.day")} type="date" value={date} max={today()} onChange={(e) => e.target.value && setDate(e.target.value)} />
        <form className="filters" style={{ marginTop: 0 }} onSubmit={(e) => { e.preventDefault(); setFilter("q", search.trim()); }}>
          <Field label={t("punches.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
          <div className="actions"><button className="btn quiet" type="submit">{t("punches.find")}</button></div>
        </form>
      </div>
      <div className="chips" role="group" aria-label={t("att.show")}>
        {FILTERS.map((f) => {
          const n = f === "" ? undefined : f === "present" ? present : f === "problem" ? problems : c[f] ?? 0;
          return (
            <button key={f} type="button" className="chip" aria-pressed={status === f} onClick={() => setFilter("status", f)}>
              {CHIP_MARK[f] && <i className={`tick k-${CHIP_MARK[f]}`} aria-hidden="true" />}{t(`att.filter_${f || "all"}`)}{n !== undefined && <span className="n">{num(n, loc)}</span>}
            </button>
          );
        })}
      </div>
      <ErrorNotice error={error} />
      {data && data.employees.length === 0 && <p className="muted" style={{ marginTop: "var(--s5)" }}>{t("att.noneMatch")}</p>}
      {data && data.employees.length > 0 && (
        <>
          <div className="table-wrap" style={{ marginTop: "var(--s4)" }}>
            <table className="responsive day-table">
              <thead><tr>
                <th>{t("att.employee")}</th><th>{t("att.shift")}</th><th>{t("att.in")}</th><th>{t("att.out")}</th>
                <th className="num">{t("att.paidHours")}</th><th className="num">{t("att.late")}</th><th className="num">{t("att.ot")}</th><th>{t("att.status")}</th>
              </tr></thead>
              <tbody>
                {data.employees.map(({ employee: e, days }) => {
                  const d = days[0]!;
                  return (
                    <tr key={e.id} className="clickable" onClick={() => setOpen({ employeeId: e.id, date })}>
                      <td><button type="button" className="btn link row-open" onClick={(ev) => { ev.stopPropagation(); setOpen({ employeeId: e.id, date }); }}>
                        {e.name || t("employees.noName")}</button><span className="sub">{e.code}{e.department ? `, ${e.department}` : ""}</span></td>
                      <td data-label={t("att.shift")}>{d.shiftIds.map((s) => shifts.get(s)?.name).filter(Boolean).join(" + ") || <span className="muted">{t("att.noShift")}</span>}</td>
                      <td data-label={t("att.in")}>{clock(d.firstIn, loc, date)}</td>
                      <td data-label={t("att.out")}>{clock(d.lastOut, loc, date)}</td>
                      <td data-label={t("att.paidHours")} className="num">{d.payableMinutes ? hhmm(d.payableMinutes) : ""}</td>
                      <td data-label={t("att.late")} className="num">{d.lateMinutes ? t("att.minutes", { n: d.lateMinutes }) : ""}</td>
                      <td data-label={t("att.ot")} className="num">{d.otMinutes ? hhmm(d.otMinutes) : ""}</td>
                      <td data-label={t("att.status")}><StatusText d={d} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pager page={page} pages={Math.max(1, Math.ceil(data.total / data.pageSize))} onPage={(p) => setFilter("page", String(p))} />
        </>
      )}
      {open && <DayPanel employeeId={open.employeeId} date={open.date} shifts={shifts} onClose={() => setOpen(null)} onChanged={load} />}
    </div>
  );
}

/** The status in words, with what is wrong underneath. */
export function StatusText({ d }: { d: Day }) {
  const { t } = useI18n();
  const cls = d.status === "exception" ? "status bad" : d.status === "waiting" ? "status wait" : d.status === "absent" ? "status absent" : "status";
  return (
    <span className={cls}>
      {t(`status.${d.status}`)}
      {d.locked && <span className="visually-hidden">, {t("att.locked")}</span>}
      {d.exceptions.length > 0 && <span className="sub">{d.exceptions.map((x) => t(`exception.${x.code}`)).join(" ")}</span>}
    </span>
  );
}

/** The muster register: one row per employee, one mark per day. */
function GridView({ span }: { span: "week" | "month" }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const shifts = useShifts();
  const [anchor, setAnchor] = useParam("from", span === "week" ? monday(today()) : monthStart(today()));
  const from = span === "week" ? monday(anchor) : monthStart(anchor);
  const to = span === "week" ? addDays(from, 6) : monthEnd(from);
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const page = Number(params.get("page") ?? 1);
  const [search, setSearch] = useState(q);
  const [data, setData] = useState<TimesheetPage | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<{ employeeId: string; date: string } | null>(null);

  const load = useCallback(() => {
    setData(null);
    const qs = new URLSearchParams({ from, to, page: String(page), pageSize: "50", ...(q ? { q } : {}) });
    api<TimesheetPage>("GET", `/timesheet?${qs}`).then((r) => { setData(r); setError(null); }).catch(setError);
  }, [from, to, q, page]);
  useEffect(load, [load]);

  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const prev = span === "week" ? addDays(from, -7) : monthStart(addDays(from, -1));
  const next = span === "week" ? addDays(from, 7) : addDays(to, 1);
  const c = data?.counts ?? {};
  const toCheck = (c.exception ?? 0) + (c.waiting ?? 0);
  return (
    <div>
      <h1 className="lead">
        {span === "week" ? t("att.weekLead", { from: day(from, loc), to: day(to, loc) }) : t("att.monthLead", { month: monthName(from, loc) })}
      </h1>
      <p className="lead-help">{data && (toCheck ? t("att.rangeProblems", { n: num(toCheck, loc) }) : t("att.rangeNoProblems"))}</p>
      <div className="filters">
        <div className="actions">
          <button className="btn quiet" onClick={() => setAnchor(prev)}>{span === "week" ? t("att.previousWeek") : t("att.previousMonth")}</button>
          <button className="btn quiet" onClick={() => setAnchor(next)} disabled={next > today()}>{span === "week" ? t("att.nextWeek") : t("att.nextMonth")}</button>
        </div>
        <form className="filters" style={{ marginTop: 0 }} onSubmit={(e) => { e.preventDefault(); const n = new URLSearchParams(params); search.trim() ? n.set("q", search.trim()) : n.delete("q"); n.delete("page"); setParams(n); }}>
          <Field label={t("punches.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
          <div className="actions"><button className="btn quiet" type="submit">{t("punches.find")}</button></div>
        </form>
      </div>
      <ErrorNotice error={error} />
      {!data && !error && <p className="muted" role="status" style={{ marginTop: "var(--s5)" }}>{t("app.loading")}</p>}
      {data && data.employees.length === 0 && <p className="muted" style={{ marginTop: "var(--s5)" }}>{t("att.noneMatch")}</p>}
      {data && data.employees.length > 0 && (
        <>
          <div className="register-wrap" style={{ marginTop: "var(--s5)" }}>
            <table className={`register ${span}`}>
              <caption className="visually-hidden">{span === "week" ? t("att.tabWeek") : t("att.tabMonth")}</caption>
              <thead>
                <tr>
                  <th scope="col" className="who">{t("att.employee")}</th>
                  {dates.map((d) => {
                    const x = new Date(`${d}T00:00:00Z`);
                    return <th scope="col" key={d} className="d" data-sunday={x.getUTCDay() === 0 || undefined}>
                      <span className="dow">{x.toLocaleDateString(loc, { timeZone: "UTC", weekday: "narrow" })}</span>{x.getUTCDate()}</th>;
                  })}
                  <th scope="col" className="tot">{t("att.paidDays")}</th>
                  <th scope="col" className="tot">{t("att.ot")}</th>
                </tr>
              </thead>
              <tbody>
                {data.employees.map(({ employee: e, days, totals }) => (
                  <tr key={e.id}>
                    <th scope="row" className="who">{e.name || t("employees.noName")}<span className="sub">{e.code}</span></th>
                    {days.map((d) => (
                      <td key={d.date} className="d">
                        <button type="button" className={`mark m-${d.status}`} data-locked={d.locked || undefined}
                          aria-label={`${weekday(d.date, loc)}: ${t(`status.${d.status}`)}${d.payableMinutes ? `, ${hhmm(d.payableMinutes)}` : ""}`}
                          onClick={() => setOpen({ employeeId: e.id, date: d.date })}>
                          {t(`mark.${d.status}`)}
                          {span === "week" && d.payableMinutes > 0 && <span className="h">{hhmm(d.payableMinutes)}</span>}
                        </button>
                      </td>
                    ))}
                    <td className="tot">{num(totals.paidDays, loc)}</td>
                    <td className="tot">{totals.otMinutes ? hhmm(totals.otMinutes) : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Legend />
          <Pager page={page} pages={Math.max(1, Math.ceil(data.total / data.pageSize))} onPage={(p) => { const n = new URLSearchParams(params); n.set("page", String(p)); setParams(n); }} />
        </>
      )}
      {open && <DayPanel employeeId={open.employeeId} date={open.date} shifts={shifts} onClose={() => setOpen(null)} onChanged={load} />}
    </div>
  );
}

const LEGEND: DayStatus[] = ["present", "half_day", "absent", "leave", "weekly_off", "holiday", "exception", "waiting"];
export function Legend() {
  const { t } = useI18n();
  return (
    <dl className="legend" aria-label={t("att.legend")}>
      {LEGEND.map((s) => <div key={s}><dt className={`mark m-${s}`}>{t(`mark.${s}`)}</dt><dd>{t(`status.${s}`)}</dd></div>)}
    </dl>
  );
}

/** Everything HR must look at, most urgent first, each with the button to fix it. */
function CheckView() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const shifts = useShifts();
  const [to] = useState(today());
  const [from, setFrom] = useParam("from", addDays(today(), -30));
  const [data, setData] = useState<{ items: ExceptionItem[]; warnings: LowPunch[] } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<{ employeeId: string; date: string } | null>(null);
  const load = useCallback(() => {
    api<{ items: ExceptionItem[]; warnings: LowPunch[] }>("GET", `/timesheet/exceptions?from=${from}&to=${to}`).then((r) => { setData(r); setError(null); }).catch(setError);
  }, [from, to]);
  useEffect(load, [load]);
  const blocking = data?.items.filter((i) => i.blocking) ?? [];
  const warnings = data?.items.filter((i) => !i.blocking) ?? [];

  const list = (items: ExceptionItem[]) => (
    <ul className="check-list">
      {items.map((i) => (
        <li key={`${i.employee.id}|${i.date}`}>
          <div>
            <strong>{i.employee.name || i.employee.code}</strong> <span className="muted">{i.employee.code}</span>
            <span className="sub">{weekday(i.date, loc, true)}{i.punches.length > 0 && `: ${i.punches.map((p) => clock(p, loc, i.date)).join(", ")}`}</span>
            <span className="why">{i.exceptions.map((x) => t(`exception.${x.code}`)).join(" ")}</span>
          </div>
          <button className="btn quiet" onClick={() => setOpen({ employeeId: i.employee.id, date: i.date })}>{can("attendance.edit") ? t("att.fix") : t("att.look")}</button>
        </li>
      ))}
    </ul>
  );
  return (
    <div>
      <h1 className="lead">{!data ? t("app.loading") : blocking.length ? t("att.checkLead", { n: num(blocking.length, loc) }) : t("att.checkNone")}</h1>
      <p className="lead-help">{t("att.checkHelp")}</p>
      <div className="filters">
        <Field label={t("range.from")} type="date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} />
      </div>
      <ErrorNotice error={error} />
      {blocking.length > 0 && <div className="section"><h2>{t("att.mustFix")}</h2>{list(blocking)}</div>}
      {warnings.length > 0 && <div className="section"><h2>{t("att.worthALook")}</h2><p className="muted small">{t("att.worthALookHelp")}</p>{list(warnings)}</div>}
      {data && data.warnings.length > 0 && (
        <div className="section">
          <h2>{t("att.lowPunches")}</h2>
          <p className="muted small">{t("att.lowPunchesHelp")}</p>
          <ul className="check-list">
            {data.warnings.map((w) => (
              <li key={`${w.machineId}|${w.day}`}><div><strong>{w.machine}</strong><span className="sub">{weekday(w.day, loc, true)}</span>
                <span className="why">{t("att.lowPunchesLine", { n: num(w.punches, loc), usual: num(w.usual, loc) })}</span></div>
                <Link className="btn quiet" to="/machines">{t("att.seeMachines")}</Link></li>
            ))}
          </ul>
        </div>
      )}
      {open && <DayPanel employeeId={open.employeeId} date={open.date} shifts={shifts} onClose={() => setOpen(null)} onChanged={load} />}
    </div>
  );
}

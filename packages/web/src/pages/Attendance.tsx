import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, NavLink, Navigate, Route, Routes } from "react-router";
import { api, type Day, type DayStatus, type ExceptionItem, type LowPunch, type Shift, type TimesheetPage } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice } from "../components/ui";
import { DayLine, DayScale, GroupFilters, Pick, Pill, SearchBox, SortTh, Stepper, TONE, dayScale, useFilters } from "../components/kit";
import { Muster, dayParts, type MarkKind } from "../components/Muster";
import { addDays, clock, day, hhmm, monday, monthEnd, monthName, monthStart, num, today, weekday } from "../format";
import { Pager, Punches } from "./Punches";
import { DayPanel } from "./DayPanel";
import { Approve } from "./Approve";
import { Roster } from "./Roster";
import { BulkBar, keyOf } from "./BulkFix";

/** Attendance: the day, the week, the month (as a muster register), what to check, and approval. */
export function Attendance() {
  const { t } = useI18n();
  return (
    <section>
      <nav className="tabs" aria-label={t("nav.attendance")}>
        <NavLink to="/attendance/day">{t("att.tabDay")}</NavLink>
        <NavLink to="/attendance/week">{t("att.tabWeek")}</NavLink>
        <NavLink to="/attendance/month">{t("att.tabMonth")}</NavLink>
        <NavLink to="/attendance/roster">{t("att.tabRoster")}</NavLink>
        <NavLink to="/attendance/check">{t("att.tabCheck")}</NavLink>
        <NavLink to="/attendance/approve">{t("att.tabApprove")}</NavLink>
        <NavLink to="/attendance/punches">{t("att.tabPunches")}</NavLink>
      </nav>
      <Routes>
        <Route index element={<Navigate to="/attendance/day" replace />} />
        <Route path="day" element={<DayView />} />
        <Route path="week" element={<GridView span="week" />} />
        <Route path="month" element={<GridView span="month" />} />
        <Route path="roster" element={<Roster />} />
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

const CHIP_MARK: Partial<Record<string, MarkKind>> = { present: "present", absent: "absent", late: "late", leave: "leave", problem: "problem" };
const FILTERS = ["", "present", "absent", "late", "leave", "problem"] as const;

/** Shift choice, offered when there is more than one. */
function ShiftPick({ shifts, value, onChange }: { shifts: Map<string, Shift>; value: string; onChange: (v: string) => void }) {
  const { t } = useI18n();
  if (shifts.size < 2) return null;
  return <Pick label={t("att.shift")} value={value} onChange={onChange}><option value="">{t("kit.allShifts")}</option>{[...shifts.values()].map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Pick>;
}

function DayView() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const shifts = useShifts();
  const { get, set } = useFilters();
  const date = get("date") || today(), status = get("status"), q = get("q"), page = Number(get("page") || 1);
  const department = get("department"), site = get("site"), shiftId = get("shift"), sort = get("sort"), dir = get("dir");
  const [data, setData] = useState<TimesheetPage | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<{ employeeId: string; date: string } | null>(null);

  const load = useCallback(() => {
    const all = { from: date, to: date, page: String(page), pageSize: "100", status, q, department, site, shiftId, sort, dir };
    const qs = new URLSearchParams(Object.entries(all).filter(([, v]) => v));
    let stale = false;
    api<TimesheetPage>("GET", `/timesheet?${qs}`).then((r) => { if (!stale) { setData(r); setError(null); } }).catch((e) => { if (!stale) setError(e); });
    return () => { stale = true; };
  }, [date, status, q, page, department, site, shiftId, sort, dir]);
  useEffect(load, [load]);

  const { can } = useAuth(), edit = can("attendance.edit");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setPicked(new Set()), [date, status, q, page, department, site, shiftId]);
  const free = data?.from === date ? data.employees.filter(({ days: [d] }) => d && !d.locked && d.status !== "not_employed").map(({ employee, days: [d] }) => ({ employee, ...d! })) : [];
  const chosen = free.filter((x) => picked.has(keyOf(x)));
  const c = data?.counts ?? {};
  const present = (c.present ?? 0) + (c.half_day ?? 0);
  const problems = (c.exception ?? 0) + (c.waiting ?? 0);
  const narrowed = q || status || department || site || shiftId;
  const scale = useMemo(() => dayScale(data?.employees.map((e) => e.days[0]!) ?? [], shifts), [data, shifts]);
  const th = { sort, dir, onSort: (by: string, d: "asc" | "desc") => set({ sort: by, dir: d }) };
  return (
    <div>
      <h1 className="lead">
        {!data ? t("app.loading")
          : data.total === 0 && !narrowed ? t("att.dayNobody", { date: weekday(date, loc, true) })
          : t("att.dayLead", { date: weekday(date, loc, true), present: num(present, loc), absent: num(c.absent ?? 0, loc) })}
      </h1>
      <p className="lead-help">
        {data && (problems > 0 ? t("att.dayProblems", { n: num(problems, loc) }) : t("att.dayNoProblems"))}
      </p>
      {data && data.total > 0 && !status && <Muster parts={dayParts(c)} />}
      <div className="toolbar">
        <Stepper previous={t("att.previousDay")} next={t("att.nextDay")} onPrevious={() => set({ date: addDays(date, -1) })} onNext={() => set({ date: addDays(date, 1) })} nextDisabled={date >= today()}>
          <input type="date" aria-label={t("att.day")} value={date} max={today()} onChange={(e) => e.target.value && set({ date: e.target.value })} /></Stepper>
        <SearchBox label={t("employees.search")} value={q} onChange={(v) => set({ q: v })} />
        <GroupFilters department={department} site={site} onChange={set} />
        <ShiftPick shifts={shifts} value={shiftId} onChange={(v) => set({ shift: v })} />
        {narrowed && <button type="button" className="btn link small" onClick={() => set({ q: null, status: null, department: null, site: null, shift: null })}>{t("kit.clearAll")}</button>}
      </div>
      <div className="chips" role="group" aria-label={t("att.show")}>
        {FILTERS.map((f) => {
          const n = f === "" ? undefined : f === "present" ? present : f === "problem" ? problems : c[f] ?? 0;
          return (
            <button key={f} type="button" className="chip" aria-pressed={status === f} onClick={() => set({ status: f })}>
              {CHIP_MARK[f] && <i className={`tick k-${CHIP_MARK[f]}`} aria-hidden="true" />}{t(`att.filter_${f || "all"}`)}{n !== undefined && <span className="n">{num(n, loc)}</span>}
            </button>
          );
        })}
      </div>
      <ErrorNotice error={error} />
      <BulkBar chosen={chosen} shifts={shifts} onClear={() => setPicked(new Set())} onChanged={load} />
      {data && data.employees.length === 0 && <p className="muted" style={{ marginTop: "var(--s5)" }}>{t("att.noneMatch")}</p>}
      {data && data.employees.length > 0 && (
        <>
          <div className="table-wrap" style={{ marginTop: "var(--s3)" }}>
            <table className="responsive day-table">
              <thead><tr>
                {edit && <PickAll all={free.map(keyOf)} picked={picked} onChange={setPicked} />}
                <SortTh by="name" {...th}>{t("att.employee")}</SortTh><SortTh by="department" {...th}>{t("reports.col_department")}</SortTh><th>{t("att.shift")}</th>
                <th className="line-col"><span className="visually-hidden">{t("att.dayLine")}</span><DayScale scale={scale} /></th>
                <SortTh by="in" {...th}>{t("att.in")}</SortTh><SortTh by="out" {...th}>{t("att.out")}</SortTh>
                <SortTh by="hours" first="desc" className="num" {...th}>{t("att.paidHours")}</SortTh><SortTh by="late" first="desc" className="num" {...th}>{t("att.late")}</SortTh><SortTh by="ot" first="desc" className="num" {...th}>{t("att.ot")}</SortTh><th>{t("att.status")}</th>
              </tr></thead>
              <tbody>
                {data.employees.map(({ employee: e, days }) => {
                  const d = days[0]!;
                  return (
                    <tr key={e.id} className="clickable" onClick={() => setOpen({ employeeId: e.id, date })}>
                      {edit && <td className="pick-cell" onClick={(ev) => ev.stopPropagation()}><PickOne k={`${e.id}|${date}`} name={e.name || e.code} disabled={d.locked || d.status === "not_employed"} picked={picked} onChange={setPicked} /></td>}
                      <td><button type="button" className="btn link row-open" onClick={(ev) => { ev.stopPropagation(); setOpen({ employeeId: e.id, date }); }}>
                        {e.name || t("employees.noName")}</button><span className="sub">{e.code}</span></td>
                      <td data-label={t("reports.col_department")}>{e.department}</td>
                      <td data-label={t("att.shift")}>{d.shiftIds.map((s) => shifts.get(s)?.name).filter(Boolean).join(" + ") || <span className="muted">{t("att.noShift")}</span>}</td>
                      <td className="line-col">{(d.firstIn || d.lastOut || d.status === "absent" || d.status === "exception") && <DayLine d={d} shifts={shifts} scale={scale} />}</td>
                      <td data-label={t("att.in")}>{clock(d.firstIn, loc, date)}</td>
                      <td data-label={t("att.out")}>{clock(d.lastOut, loc, date)}</td>
                      <td data-label={t("att.paidHours")} className="num">{d.payableMinutes ? hhmm(d.payableMinutes) : ""}</td>
                      <td data-label={t("att.late")} className="num">{d.lateMinutes ? <Pill tone="late">{t("att.minutes", { n: d.lateMinutes })}</Pill> : ""}</td>
                      <td data-label={t("att.ot")} className="num">{d.otMinutes ? hhmm(d.otMinutes) : ""}</td>
                      <td data-label={t("att.status")}><StatusText d={d} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="line-key" aria-hidden="true">
            <span><i style={{ background: "#EDF0F5" }} />{t("att.shift")}</span><span><i style={{ background: "#2B5597" }} />{t("day.worked")}</span>
            <span><i style={{ background: "var(--accent)", height: 3 }} />{t("att.late")}</span><span><i style={{ background: "#8FAAD3" }} />{t("att.ot")}</span>
          </div>
          <Pager page={page} pages={Math.max(1, Math.ceil(data.total / data.pageSize))} onPage={(p) => set({ page: String(p) })} />
        </>
      )}
      {open && <DayPanel employeeId={open.employeeId} date={open.date} shifts={shifts} onClose={() => setOpen(null)} onChanged={load} />}
    </div>
  );
}

/** A box on a row, and the one in the heading that takes every row shown. */
function PickOne({ k, name, disabled, picked, onChange }: { k: string; name: string; disabled?: boolean; picked: ReadonlySet<string>; onChange: (s: ReadonlySet<string>) => void }) {
  const { t } = useI18n();
  return <input type="checkbox" aria-label={t("bulk.pick", { name })} disabled={disabled} checked={!disabled && picked.has(k)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(k); else n.delete(k); onChange(n); }} />;
}
function AllBox({ all, picked, onChange }: { all: string[]; picked: ReadonlySet<string>; onChange: (s: ReadonlySet<string>) => void }) {
  const { t } = useI18n();
  const n = all.filter((k) => picked.has(k)).length;
  return <input type="checkbox" aria-label={t("bulk.pickAll")} title={t("bulk.pickAll")} disabled={!all.length} checked={n > 0 && n === all.length} ref={(x) => { if (x) x.indeterminate = n > 0 && n < all.length; }} onChange={() => onChange(new Set(n === all.length ? [] : all.slice(0, 1000)))} />;
}
const PickAll = (p: Parameters<typeof AllBox>[0]) => <th className="pick-cell"><AllBox {...p} /></th>;

/** The status in words, with what is wrong underneath. */
export function StatusText({ d }: { d: Day }) {
  const { t } = useI18n();
  return (
    <span className="status">
      <Pill tone={TONE[d.status]}>{t(`status.${d.status}`)}</Pill>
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
  const { get, set } = useFilters();
  const anchor = get("from") || today(), setAnchor = (v: string) => set({ from: v });
  const from = span === "week" ? monday(anchor) : monthStart(anchor);
  const to = span === "week" ? addDays(from, 6) : monthEnd(from);
  const q = get("q"), page = Number(get("page") || 1), department = get("department"), site = get("site"), shiftId = get("shift");
  const [data, setData] = useState<TimesheetPage | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<{ employeeId: string; date: string } | null>(null);

  const load = useCallback(() => {
    const qs = new URLSearchParams(Object.entries({ from, to, page: String(page), pageSize: "50", q, department, site, shiftId }).filter(([, v]) => v));
    let stale = false;
    api<TimesheetPage>("GET", `/timesheet?${qs}`).then((r) => { if (!stale) { setData(r); setError(null); } }).catch((e) => { if (!stale) setError(e); });
    return () => { stale = true; };
  }, [from, to, q, page, department, site, shiftId]);
  useEffect(load, [load]);

  const dates: string[] = [];
  // the days of the figures on screen, so the heading never runs ahead of the rows
  for (let d = data?.from ?? from; d <= (data?.to ?? to); d = addDays(d, 1)) dates.push(d);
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
      <div className="toolbar">
        <Stepper previous={span === "week" ? t("att.previousWeek") : t("att.previousMonth")} next={span === "week" ? t("att.nextWeek") : t("att.nextMonth")} onPrevious={() => setAnchor(prev)} onNext={() => setAnchor(next)} nextDisabled={next > today()}>
          {span === "week" ? <input type="date" aria-label={t("att.tabWeek")} value={from} max={today()} onChange={(e) => e.target.value && setAnchor(monday(e.target.value))} />
            : <input type="month" aria-label={t("reports.month")} value={from.slice(0, 7)} max={today().slice(0, 7)} onChange={(e) => e.target.value && setAnchor(`${e.target.value}-01`)} />}</Stepper>
        <SearchBox label={t("employees.search")} value={q} onChange={(v) => set({ q: v })} />
        <GroupFilters department={department} site={site} onChange={set} />
        <ShiftPick shifts={shifts} value={shiftId} onChange={(v) => set({ shift: v })} />
      </div>
      <ErrorNotice error={error} />
      {!data && !error && <p className="muted" role="status" style={{ marginTop: "var(--s5)" }}>{t("app.loading")}</p>}
      {data && data.employees.length === 0 && <p className="muted" style={{ marginTop: "var(--s5)" }}>{t("att.noneMatch")}</p>}
      {data && data.employees.length > 0 && (
        <>
          <div className="register-wrap" >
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
                    <th scope="row" className="who"><Link to={`/people/${e.id}?month=${from.slice(0, 7)}`}>{e.name || t("employees.noName")}</Link><span className="sub">{e.code}</span></th>
                    {days.map((d) => (
                      <td key={d.date} className="d">
                        {d.status === "waiting" && d.date > today() ? null : <button type="button" className={`mark m-${d.status}`} data-locked={d.locked || undefined} data-late={d.lateMinutes > 0 || undefined}
                          aria-label={`${weekday(d.date, loc)}: ${t(`status.${d.status}`)}${d.payableMinutes ? `, ${hhmm(d.payableMinutes)}` : ""}${d.lateMinutes ? `, ${t("att.late")} ${t("att.minutes", { n: d.lateMinutes })}` : ""}`}
                          onClick={() => setOpen({ employeeId: e.id, date: d.date })}>
                          {t(`mark.${d.status}`)}
                          {span === "week" && d.payableMinutes > 0 && <span className="h">{hhmm(d.payableMinutes)}</span>}
                        </button>}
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
          <Pager page={page} pages={Math.max(1, Math.ceil(data.total / data.pageSize))} onPage={(p) => set({ page: String(p) })} />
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
      <div><dt className="mark m-present" data-late>{t("mark.present")}</dt><dd>{t("att.late")}</dd></div>
    </dl>
  );
}

/** Everything HR must look at, most urgent first, each with the button to fix it. */
export function CheckView() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can, simple } = useAuth();
  const shifts = useShifts();
  const [to] = useState(today());
  const { get, set } = useFilters();
  const from = get("from") || addDays(today(), -30), why = get("why"), department = get("department"), site = get("site"), q = get("q").toLowerCase();
  const [data, setData] = useState<{ items: ExceptionItem[]; warnings: LowPunch[] } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<{ employeeId: string; date: string } | null>(null);
  const load = useCallback(() => {
    api<{ items: ExceptionItem[]; warnings: LowPunch[] }>("GET", `/timesheet/exceptions?from=${from}&to=${to}`).then((r) => { setData(r); setError(null); }).catch(setError);
  }, [from, to]);
  useEffect(load, [load]);
  const same = (have: string | null, want: string) => !want || (want === "-" ? !have?.trim() : have?.trim().toLowerCase() === want.toLowerCase());
  const mine = data?.items.filter((i) => same(i.employee.department, department) && same(i.employee.site, site) && (!q || `${i.employee.code} ${i.employee.name}`.toLowerCase().includes(q))) ?? [];
  const kinds = new Map<string, number>();
  for (const i of mine) for (const c of new Set(i.exceptions.map((x) => x.code))) kinds.set(c, (kinds.get(c) ?? 0) + 1);
  const shown = why ? mine.filter((i) => i.exceptions.some((x) => x.code === why)) : mine;
  const blocking = shown.filter((i) => i.blocking), warnings = shown.filter((i) => !i.blocking);
  const mustFix = data?.items.filter((i) => i.blocking).length ?? 0, edit = can("attendance.edit");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setPicked(new Set()), [from, why, department, site, q]);
  const chosen = shown.filter((i) => picked.has(keyOf(i)));
  // each list has its own "all" box; choosing one keeps what is chosen in the other
  const all = (items: ExceptionItem[]) => { const own = new Set(items.map(keyOf)); return <label className="check all-box"><AllBox all={[...own]} picked={picked} onChange={(s) => setPicked(new Set([...[...picked].filter((k) => !own.has(k)), ...s]))} /><span>{t("bulk.pickAll")}</span></label>; };

  const list = (items: ExceptionItem[]) => (
    <ul className="check-list rows">
      {items.map((i) => (
        <li key={keyOf(i)}>
          {edit && <PickOne k={keyOf(i)} name={`${i.employee.name || i.employee.code}, ${weekday(i.date, loc)}`} picked={picked} onChange={setPicked} />}
          <div>
            <span><Link to={`/people/${i.employee.id}?month=${i.date.slice(0, 7)}`}><strong>{i.employee.name || i.employee.code}</strong></Link> <span className="muted">{i.employee.code}{i.employee.department ? `, ${i.employee.department}` : ""}</span></span>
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
      <h1 className="lead">{!data ? t("app.loading") : mustFix ? t("att.checkLead", { n: num(mustFix, loc) }) : t("att.checkNone")}</h1>
      <p className="lead-help">{t("att.checkHelp")}</p>
      <div className="toolbar">
        <label className="small muted" htmlFor="check-from">{t("range.from")}</label>
        <input id="check-from" type="date" value={from} max={to} onChange={(e) => e.target.value && set({ from: e.target.value })} />
        <SearchBox label={t("employees.search")} value={get("q")} onChange={(v) => set({ q: v })} />
        <GroupFilters department={department} site={site} onChange={set} />
      </div>
      {(kinds.size > 1 || why) && <div className="chips" role="group" aria-label={t("att.show")}>
        <button type="button" className="chip" aria-pressed={!why} onClick={() => set({ why: null })}>{t("att.allProblems")}<span className="n">{num(mine.length, loc)}</span></button>
        {[...kinds].sort((a, b) => b[1] - a[1]).map(([c, n]) => <button type="button" key={c} className="chip" aria-pressed={why === c} onClick={() => set({ why: c })}>{t(`att.why_${c}`)}<span className="n">{num(n, loc)}</span></button>)}
      </div>}
      <ErrorNotice error={error} />
      <BulkBar chosen={chosen} shifts={shifts} onClear={() => setPicked(new Set())} onChanged={load} />
      {blocking.length > 0 && <div className="section"><h2>{t("att.mustFix")}</h2>{edit && all(blocking)}{list(blocking)}</div>}
      {warnings.length > 0 && <div className="section"><h2>{t("att.worthALook")}</h2><p className="muted small">{t("att.worthALookHelp")}</p>{edit && all(warnings)}{list(warnings)}</div>}
      {data && data.warnings.length > 0 && (
        <div className="section">
          <h2>{t("att.lowPunches")}</h2>
          <p className="muted small">{t("att.lowPunchesHelp")}</p>
          <ul className="check-list">
            {data.warnings.map((w) => (
              <li key={`${w.machineId}|${w.day}`}><div><strong>{w.machine}</strong><span className="sub">{weekday(w.day, loc, true)}</span>
                <span className="why">{t("att.lowPunchesLine", { n: num(w.punches, loc), usual: num(w.usual, loc) })}</span></div>
                {!simple && <Link className="btn quiet" to="/machines">{t("att.seeMachines")}</Link>}</li>
            ))}
          </ul>
        </div>
      )}
      {open && <DayPanel employeeId={open.employeeId} date={open.date} shifts={shifts} onClose={() => setOpen(null)} onChanged={load} />}
    </div>
  );
}

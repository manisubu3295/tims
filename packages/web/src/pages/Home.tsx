import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, type DayStatus, type Summary, type Who } from "../api";
import type { ReaderStatus } from "./Reading";
import type { BackupWarning } from "./Backup";

interface TodayCounts { date: string; employees: number; counts: Record<DayStatus | "late", number>; problemsThisWeek: number; problemsFrom: string }
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice } from "../components/ui";
import { Figure, Muster, dayParts } from "../components/Muster";
import { Pill, Trend, type DayCount } from "../components/kit";
import { clock, day as dayText, hhmm, instant, num, today, wallClock, weekday } from "../format";

interface Overview { date: string; days: DayCount[]; departments: (Omit<DayCount, "date"> & { name: string })[]; late: { employee: Who; firstIn: string | null; lateMinutes: number; lateDays: number }[];
  absent: { employee: Who; since: string; days: number }[]; lateTotal: number; absentTotal: number; otMinutes: number; otWaiting: number }

export function Home() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const [s, setS] = useState<Summary | null>(null);
  const [day, setDay] = useState<TodayCounts | null>(null);
  const [reader, setReader] = useState<ReaderStatus | null>(null);
  const [backup, setBackup] = useState<BackupWarning[]>([]);
  const [over, setOver] = useState<Overview | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api<{ warnings: BackupWarning[] }>("GET", "/backup/warnings").then((x) => setBackup(x.warnings), () => {});
    api<ReaderStatus>("GET", "/sources/status").then(setReader).catch(() => {});
    api<Summary>("GET", "/punches/summary").then((x) => { setS(x); if (x.punches > 0) {
      api<TodayCounts>("GET", "/timesheet/today").then(setDay).catch(() => {});
      // the latest day with punches: before today's are read, that is yesterday
      const last = x.lastPunch?.slice(0, 10) ?? today();
      api<Overview>("GET", `/timesheet/overview?date=${last < today() ? last : today()}`).then(setOver).catch(() => {});
    } }).catch(setError);
  }, []);

  if (error) return <section><ErrorNotice error={error} /></section>;
  if (!s) return <section><p className="muted" role="status">{t("app.loading")}</p></section>;

  if (s.punches === 0) {
    return (
      <section>
        <h1 className="lead">{t("home.firstLead")}</h1>
        <p className="lead-help">{t("home.firstHelp")}</p>
        <div className="actions" style={{ marginTop: "var(--s5)" }}>
          {can("punches.import") ? <Link className="btn" to="/machines/upload">{t("machines.upload")}</Link> : <p className="muted">{t("machines.askHr")}</p>}
        </div>
      </section>
    );
  }

  // one failed try is normal (a PC switched off for a moment); three in a row, or a folder with unread files, needs someone
  const troubled = reader?.sources.filter((x) => x.enabled && (x.failures >= 3 || x.warning === "files_failed")) ?? [];
  const fresh = reader?.sources.reduce((n, x) => n + x.newMachines, 0) ?? 0;
  const backupText = (w: BackupWarning) => t(`home.backup_${w}`);
  const todo = [
    ...(can("backup.manage") ? backup.map((w) => ({ to: "/settings/backup", text: backupText(w) })) : []),
    reader && !reader.running && reader.sources.some((x) => x.enabled) && { to: "/machines#reader", text: t("home.todoReader") },
    ...troubled.map((x) => ({ to: `/machines#${x.id}`, text: t("home.todoReading", { name: x.name }) })),
    fresh > 0 && { to: "/machines", text: t("home.todoMachines", { n: num(fresh, loc) }) },
    day && day.problemsThisWeek > 0 && { to: `/attendance/check?from=${day.problemsFrom}`, text: t("home.todoProblems", { n: num(day.problemsThisWeek, loc) }) },
    s.openNumbers > 0 && { to: "/settings/employees/numbers", text: t("home.todoNumbers", { n: num(s.openNumbers, loc) }) },
    s.missingNames > 0 && { to: "/settings/employees/names", text: t("home.todoNames", { n: num(s.missingNames, loc) }) },
  ].filter(Boolean) as { to: string; text: string }[];
  // people who cannot fix it still see it: HR may be the only one here every day
  const tell = can("backup.manage") ? [] : backup.map((w) => t("home.backup_tell", { text: backupText(w) }));

  return (
    <section>
      <div className="page-head"><div>
      <h1 className="lead">{day && day.employees > 0
        ? (day.counts.waiting === day.employees ? t("home.todayWaiting") : t("home.todayLead", { present: num(day.counts.present + day.counts.half_day, loc), n: num(day.employees, loc) }))
        : s.lastImport ? (s.lastImport.added === 0 ? t("home.lastReadNothing", { when: instant(s.lastImport.at, loc) }) : t("home.lastRead", { when: instant(s.lastImport.at, loc), n: num(s.lastImport.added, loc) })) : t("home.punchesStored", { n: num(s.punches, loc) })}</h1>
      <p className="lead-help">
        {s.lastImport && t("home.lastReadShort", { when: instant(s.lastImport.at, loc) })} {s.lastPunch && t("home.latestPunch", { when: wallClock(s.lastPunch, loc) })}
      </p></div>
      <div className="actions">
        <Link className="btn" to="/attendance/day">{t("home.seeToday")}</Link>
        {can("punches.import") && <Link className="btn quiet" to="/machines/upload">{t("machines.upload")}</Link>}
      </div></div>
      {day && day.employees > 0 && (
        <div className="today">
          <Muster parts={dayParts(day.counts)} />
          <dl className="figures">
            <Figure kind="present" label={t("home.present")} value={num(day.counts.present + day.counts.half_day, loc)} to="/attendance/day?status=present" />
            <Figure kind="late" label={t("home.late")} value={num(day.counts.late, loc)} to="/attendance/day?status=late" />
            <Figure kind="absent" label={t("home.absent")} value={num(day.counts.absent, loc)} to="/attendance/day?status=absent" />
            <Figure kind="leave" label={t("home.onLeave")} value={num(day.counts.leave, loc)} />
            {day.counts.exception > 0 && <Figure kind="problem" label={t("status.exception")} value={num(day.counts.exception, loc)} to="/attendance/day?status=problem" />}
            {(["weekly_off", "holiday"] as const).map((k) => day.counts[k] > 0 && <Figure key={k} kind="off" label={t(`status.${k}`)} value={num(day.counts[k], loc)} />)}
            {day.counts.waiting > 0 && <Figure kind="waiting" label={t("home.waiting")} value={num(day.counts.waiting, loc)} />}
          </dl>
        </div>
      )}
      <div className="board">
        <div>
          {over && over.days.some((d) => d.present + d.absent > 0) && <div className="panel">
            <div className="panel-head"><h2>{t("home.twoWeeks")}</h2></div>
            <Trend days={over.days} />
          </div>}
          {over && over.departments.length > 0 && <div className="panel">
            <div className="panel-head"><h2>{t("home.departments")}</h2><span className="muted small">{weekday(over.date, loc, true)}</span></div>
            <div className="table-wrap"><table>
              <thead><tr><th>{t("reports.col_department")}</th><th className="num">{t("home.present")}</th><th className="num">{t("home.late")}</th><th className="num">{t("home.absent")}</th><th style={{ width: "34%" }}><span className="visually-hidden">{t("home.shareOf")}</span></th></tr></thead>
              <tbody>{over.departments.map((d) => (
                <tr key={d.name}>
                  <td><Link to={`/attendance/day?date=${over.date}&department=${encodeURIComponent(d.name || "-")}`}>{d.name || t("kit.noDepartment")}</Link></td>
                  <td className="num">{t("home.ofPeople", { n: num(d.present, loc), total: num(d.employees - d.off, loc) })}</td><td className="num">{num(d.late, loc)}</td><td className="num">{num(d.absent, loc)}</td>
                  <td><span className="share" aria-hidden="true">{([["present", d.present - d.late], ["late", d.late], ["absent", d.absent], ["leave", d.leave], ["check", d.exception], ["off", d.off + d.waiting]] as const).map(([k, n]) => n > 0 && <i key={k} className={`t-${k}`} style={{ flex: n }} />)}</span></td>
                </tr>))}</tbody>
            </table></div>
          </div>}
          {over && over.lateTotal + over.absentTotal > 0 && <div className="pair">
            {over.absentTotal > 0 && <Follow title={t("home.whoAbsent")} date={over.date} total={over.absentTotal} status="absent" items={over.absent.map((x) => ({ who: x.employee, sub: x.days > 1 ? t("home.since", { day: dayText(x.since, loc) }) : x.employee.department ?? x.employee.code, tag: t("home.daysAway", { n: x.days }) }))} />}
            {over.lateTotal > 0 && <Follow title={t("home.whoLate")} date={over.date} total={over.lateTotal} status="late" items={over.late.map((x) => ({ who: x.employee, sub: `${t("att.in")} ${clock(x.firstIn, loc, over.date)}${x.lateDays > 1 ? `, ${t("home.lateDays", { n: x.lateDays })}` : ""}`, tag: t("att.minutes", { n: x.lateMinutes }) }))} />}
          </div>}
        </div>
        <div>
          <div className="panel">
            <div className="panel-head"><h2>{todo.length + tell.length ? t("home.toFix") : t("home.nothingToFix")}</h2></div>
            {todo.length + tell.length > 0 ? <ul className="todo">{todo.map((x) => <li key={x.to + x.text}><Link to={x.to}>{x.text}<svg width="8" height="14" viewBox="0 0 8 14" aria-hidden="true"><path d="M1 1l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg></Link></li>)}{tell.map((x) => <li key={x}>{x}</li>)}</ul>
              : <p className="muted small pad">{t("home.nothingHelp")}</p>}
          </div>
          {reader && reader.sources.length > 0 && <div className="panel">
            <div className="panel-head"><h2>{t("home.reading")}</h2><Link className="small" to="/machines">{t("att.seeMachines")}</Link></div>
            <dl className="lines">{reader.sources.map((x) => <div key={x.id}><dt>{x.name}{x.lastSuccess && <span className="small" style={{ display: "block" }}>{instant(x.lastSuccess, loc)}</span>}</dt>
              <dd>{!x.enabled ? <Pill tone="off">{t("home.byHand")}</Pill> : !reader.running || x.error ? <Pill tone="absent">{t("home.readProblem")}</Pill> : <Pill tone="good">{t("home.readOk")}</Pill>}</dd></div>)}</dl>
          </div>}
          <dl className="panel lines">
            {over && over.otMinutes > 0 && <div><dt>{t("home.overtime")}</dt><dd>{hhmm(over.otMinutes)}{over.otWaiting > 0 && <span className="small muted" style={{ display: "block" }}>{t("home.otWaiting", { n: over.otWaiting })}</span>}</dd></div>}
            <div><dt>{t("home.employees")}</dt><dd>{num(s.employees, loc)}</dd></div>
            <div><dt>{t("home.machines")}</dt><dd>{num(s.machines, loc)}</dd></div>
            <div><dt>{t("home.punches")}</dt><dd>{num(s.punches, loc)}</dd></div>
          </dl>
        </div>
      </div>
    </section>
  );
}

/** The first few people to follow up, and the way to all of them. */
function Follow({ title, date, total, status, items }: { title: string; date: string; total: number; status: "late" | "absent"; items: { who: Who; sub: string; tag: string }[] }) {
  const { t, lang } = useI18n();
  return (
    <div className="panel">
      <div className="panel-head"><h2>{title}</h2><Link className="small" to={`/attendance/day?date=${date}&status=${status}`}>{t("home.seeAll", { n: num(total, LOCALE[lang]) })}</Link></div>
      <ul className="people">{items.map((x) => <li key={x.who.id}><Link to={`/people/${x.who.id}?month=${date.slice(0, 7)}`}><strong>{x.who.name || x.who.code}</strong><Pill tone={status}>{x.tag}</Pill><small>{x.sub}</small></Link></li>)}</ul>
    </div>
  );
}

/** Screens whose features arrive in later phases. Honest about it, never a silent blank. */
export function Later({ what }: { what: "attendance" | "salary" | "reports" | "machines" }) {
  const { t } = useI18n();
  return (
    <section>
      <h1 className="lead">{t(`placeholder.${what}`)}</h1>
      <p className="lead-help">{t("app.comingInPhase")}</p>
    </section>
  );
}

import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, type DayStatus, type Summary } from "../api";
import type { ReaderStatus } from "./Reading";
import type { BackupWarning } from "./Backup";

interface TodayCounts { date: string; employees: number; counts: Record<DayStatus | "late", number>; problemsThisWeek: number; problemsFrom: string }
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice } from "../components/ui";
import { Figure, Muster, dayParts } from "../components/Muster";
import { instant, num, wallClock } from "../format";

export function Home() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const [s, setS] = useState<Summary | null>(null);
  const [day, setDay] = useState<TodayCounts | null>(null);
  const [reader, setReader] = useState<ReaderStatus | null>(null);
  const [backup, setBackup] = useState<BackupWarning[]>([]);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api<{ warnings: BackupWarning[] }>("GET", "/backup/warnings").then((x) => setBackup(x.warnings), () => {});
    api<ReaderStatus>("GET", "/sources/status").then(setReader).catch(() => {});
    api<Summary>("GET", "/punches/summary").then((x) => { setS(x); if (x.punches > 0) api<TodayCounts>("GET", "/timesheet/today").then(setDay).catch(() => {}); }).catch(setError);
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
      <h1 className="lead">{day && day.employees > 0
        ? (day.counts.waiting === day.employees ? t("home.todayWaiting") : t("home.todayLead", { present: num(day.counts.present + day.counts.half_day, loc), n: num(day.employees, loc) }))
        : s.lastImport ? (s.lastImport.added === 0 ? t("home.lastReadNothing", { when: instant(s.lastImport.at, loc) }) : t("home.lastRead", { when: instant(s.lastImport.at, loc), n: num(s.lastImport.added, loc) })) : t("home.punchesStored", { n: num(s.punches, loc) })}</h1>
      <p className="lead-help">
        {s.lastImport && t("home.lastReadShort", { when: instant(s.lastImport.at, loc) })} {s.lastPunch && t("home.latestPunch", { when: wallClock(s.lastPunch, loc) })}
      </p>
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
      <div className="home-cols">
      <div className="section">
        <h2 style={{ marginBottom: "var(--s3)" }}>{todo.length + tell.length ? t("home.toFix") : t("home.nothingToFix")}</h2>
        {todo.length + tell.length > 0 && <ul className="todo">{todo.map((x) => <li key={x.to + x.text}><Link to={x.to}>{x.text}<svg width="8" height="14" viewBox="0 0 8 14" aria-hidden="true"><path d="M1 1l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg></Link></li>)}{tell.map((x) => <li key={x}>{x}</li>)}</ul>}
      </div>
      <dl className="facts">
        <div><dt>{t("home.employees")}</dt><dd>{num(s.employees, loc)}</dd></div>
        <div><dt>{t("home.machines")}</dt><dd>{num(s.machines, loc)}</dd></div>
        <div><dt>{t("home.punches")}</dt><dd>{num(s.punches, loc)}</dd></div>
      </dl>
      </div>
      <div className="actions section">
        <Link className="btn quiet" to="/attendance/day">{t("home.seeToday")}</Link>
        {can("punches.import") && <Link className="btn quiet" to="/machines/upload">{t("machines.upload")}</Link>}
      </div>
    </section>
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

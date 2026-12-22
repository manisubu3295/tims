import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, type Summary } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice } from "../components/ui";
import { instant, num, wallClock } from "../format";

export function Home() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const [s, setS] = useState<Summary | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { api<Summary>("GET", "/punches/summary").then(setS).catch(setError); }, []);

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

  const todo = [
    s.openNumbers > 0 && { to: "/settings/employees/numbers", text: t("home.todoNumbers", { n: num(s.openNumbers, loc) }) },
    s.missingNames > 0 && { to: "/settings/employees/names", text: t("home.todoNames", { n: num(s.missingNames, loc) }) },
  ].filter(Boolean) as { to: string; text: string }[];

  return (
    <section>
      <h1 className="lead">{s.lastImport ? (s.lastImport.added === 0 ? t("home.lastReadNothing", { when: instant(s.lastImport.at, loc) }) : t("home.lastRead", { when: instant(s.lastImport.at, loc), n: num(s.lastImport.added, loc) })) : t("home.punchesStored", { n: num(s.punches, loc) })}</h1>
      <p className="lead-help">
        {s.lastPunch && t("home.latestPunch", { when: wallClock(s.lastPunch, loc) })} {t("home.timesheetsNext")}
      </p>
      <div className="section">
        <h2>{todo.length ? t("home.toFix") : t("home.nothingToFix")}</h2>
        {todo.length > 0 && <ul className="todo">{todo.map((x) => <li key={x.to}><Link to={x.to}>{x.text}</Link></li>)}</ul>}
      </div>
      <dl className="facts section">
        <div><dt>{t("home.employees")}</dt><dd>{num(s.employees, loc)}</dd></div>
        <div><dt>{t("home.machines")}</dt><dd>{num(s.machines, loc)}</dd></div>
        <div><dt>{t("home.punches")}</dt><dd>{num(s.punches, loc)}</dd></div>
      </dl>
      <div className="actions section">
        <Link className="btn quiet" to="/attendance">{t("home.seePunches")}</Link>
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

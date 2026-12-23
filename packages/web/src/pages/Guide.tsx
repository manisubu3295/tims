import { useAuth } from "../auth";
import { useI18n } from "../i18n/i18n";
import en from "../i18n/guide.en.json";
import ta from "../i18n/guide.ta.json";

/** [[key]] in the text is the name of a button or page, taken from the screens themselves so the two always agree. */
function Text({ s }: { s: string }) {
  const { t } = useI18n();
  return <>{s.split(/\[\[([\w.]+)\]\]/).map((x, i) => (i % 2 ? <strong key={i}>{t(x).replace(/[.…]$/, "")}</strong> : x))}</>;
}

interface Section { id: string; needs?: string; /** only for this role, which then sees no other section */ role?: string; title: string; intro?: string; steps?: string[]; notes?: string[] }

/** The user guide, inside TIMS: works offline, in both languages, and prints as a booklet. */
export function Guide() {
  const { t, lang } = useI18n();
  const { can, simple } = useAuth();
  const sections = ((lang === "ta" ? ta : en) as Section[]).filter((s) => (simple ? s.role === "supervisor" : !s.role && (!s.needs || can(s.needs))));
  return (
    <section className="guide">
      <div className="page-head">
        <h1 className="lead">{t("guide.title")}</h1>
        <button type="button" className="btn quiet no-print" onClick={() => window.print()}>{t("common.print")}</button>
      </div>
      <nav className="no-print" aria-label={t("guide.contents")}>
        <ol className="guide-contents">{sections.map((s) => <li key={s.id}><a href={`#${s.id}`}>{s.title}</a></li>)}</ol>
      </nav>
      {sections.map((s) => (
        <article key={s.id} id={s.id} className="section">
          <h2>{s.title}</h2>
          {s.intro && <p><Text s={s.intro} /></p>}
          {s.steps && <ol>{s.steps.map((x) => <li key={x}><Text s={x} /></li>)}</ol>}
          {s.notes && <ul>{s.notes.map((x) => <li key={x}><Text s={x} /></li>)}</ul>}
        </article>
      ))}
    </section>
  );
}

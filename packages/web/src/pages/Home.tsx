import { Link } from "react-router";
import { useI18n } from "../i18n/i18n";

export function Home() {
  const { t } = useI18n();
  // Phase 1: no sources exist yet, so Home says so and points to the next step.
  return (
    <section>
      <div className="page-head">
        <div>
          <h1 className="lead">{t("home.noMachines")}</h1>
          <p className="lead-help">{t("home.noMachinesHelp")}</p>
        </div>
      </div>
      <div className="actions"><Link className="btn" to="/machines">{t("home.setupNext")}</Link></div>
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

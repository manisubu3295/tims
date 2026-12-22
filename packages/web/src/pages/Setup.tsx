import { useState, type FormEvent } from "react";
import { api, ApiError, type Me } from "../api";
import { useAuth } from "../auth";
import { LANGUAGES, useI18n, type Lang } from "../i18n/i18n";
import { ErrorNotice, Field, Solo, SecretBox } from "../components/ui";
import { Restore } from "./Backup";

const TOTAL = 4;

/** First run: language, company, Admin, recovery code. Machines and employees follow in later phases. */
export function Setup() {
  const { t, lang, setLang } = useI18n();
  const { signedIn } = useAuth();
  const [step, setStep] = useState(1);
  const [company, setCompany] = useState({ name: "", address: "" });
  const [admin, setAdmin] = useState({ displayName: "", username: "", password: "", confirm: "" });
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ me: Me; code: string } | null>(null);
  const [kept, setKept] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const steps = t("setup.stepOf", { n: step, total: TOTAL });

  if (restoring) return (
    <Solo>
      <h1 className="lead">{t("backup.firstTitle")}</h1>
      <Restore file={null} first onCancel={() => setRestoring(false)} />
    </Solo>
  );

  if (step === 1) {
    return (
      <Solo steps={steps}>
        <div>
          <h1 className="lead">{t("setup.languageTitle")}</h1>
          <p className="lead-help">{t("setup.languageHelp")}</p>
        </div>
        <form className="form" onSubmit={(e) => { e.preventDefault(); setStep(2); }}>
          <fieldset className="radio-list">
            <legend className="visually-hidden">{t("app.language")}</legend>
            {LANGUAGES.map((l) => (
              <label key={l.code} className="radio" lang={l.code}>
                <input type="radio" name="lang" checked={lang === l.code} onChange={() => setLang(l.code as Lang)} />
                <span>{l.name}</span>
              </label>
            ))}
          </fieldset>
          <div className="actions">
            <button className="btn" type="submit">{t("common.continue")}</button>
            <button className="btn quiet" type="button" onClick={() => setRestoring(true)}>{t("backup.first")}</button>
          </div>
        </form>
      </Solo>
    );
  }

  if (step === 2) {
    const submit = (e: FormEvent) => {
      e.preventDefault();
      if (!company.name.trim()) return setProblems({ "company.name": t("errors.required") });
      setProblems({}); setStep(3);
    };
    return (
      <Solo steps={steps}>
        <h1 className="lead">{t("setup.companyTitle")}</h1>
        <form className="form" onSubmit={submit} noValidate>
          <Field label={t("setup.companyName")} value={company.name} autoFocus required maxLength={200}
            problem={problems["company.name"]} onChange={(e) => setCompany({ ...company, name: e.target.value })} />
          <Field label={`${t("setup.companyAddress")} (${t("common.optional")})`} value={company.address} maxLength={500}
            onChange={(e) => setCompany({ ...company, address: e.target.value })} />
          <div className="actions">
            <button className="btn" type="submit">{t("common.continue")}</button>
            <button className="btn quiet" type="button" onClick={() => setStep(1)}>{t("common.back")}</button>
          </div>
        </form>
      </Solo>
    );
  }

  if (step === 3) {
    const submit = async (e: FormEvent) => {
      e.preventDefault();
      const p: Record<string, string> = {};
      if (!admin.displayName.trim()) p["admin.displayName"] = t("errors.required");
      if (!/^[a-zA-Z0-9._-]{3,32}$/.test(admin.username.trim())) p["admin.username"] = t("errors.invalid_username");
      if (admin.password.length < 10) p["admin.password"] = t("errors.password_too_short");
      else if (admin.password !== admin.confirm) p["admin.confirm"] = t("errors.passwords_do_not_match");
      setProblems(p); setError(null);
      if (Object.keys(p).length) return;
      setBusy(true);
      try {
        const r = await api<{ user: Me; recoveryCode: string }>("POST", "/setup", {
          language: lang, company: { name: company.name, address: company.address || undefined },
          admin: { displayName: admin.displayName, username: admin.username, password: admin.password },
        });
        setDone({ me: r.user, code: r.recoveryCode });
        setStep(4);
      } catch (err) {
        const ae = err as ApiError;
        if (ae.code?.startsWith("password_")) setProblems({ "admin.password": t(`errors.${ae.code}`) });
        else setError(err);
      } finally { setBusy(false); }
    };
    return (
      <Solo steps={steps}>
        <div>
          <h1 className="lead">{t("setup.adminTitle")}</h1>
          <p className="lead-help">{t("setup.adminHelp")}</p>
        </div>
        <form className="form" onSubmit={submit} noValidate>
          <Field label={t("setup.displayName")} value={admin.displayName} autoFocus maxLength={100} autoComplete="name"
            problem={problems["admin.displayName"]} onChange={(e) => setAdmin({ ...admin, displayName: e.target.value })} />
          <Field label={t("setup.username")} hint={t("setup.usernameHelp")} value={admin.username} maxLength={32}
            autoComplete="username" autoCapitalize="none" spellCheck={false}
            problem={problems["admin.username"]} onChange={(e) => setAdmin({ ...admin, username: e.target.value })} />
          <Field label={t("setup.password")} hint={t("setup.passwordHelp")} type="password" value={admin.password}
            autoComplete="new-password" problem={problems["admin.password"]} onChange={(e) => setAdmin({ ...admin, password: e.target.value })} />
          <Field label={t("setup.confirmPassword")} type="password" value={admin.confirm} autoComplete="new-password"
            problem={problems["admin.confirm"]} onChange={(e) => setAdmin({ ...admin, confirm: e.target.value })} />
          <ErrorNotice error={error} />
          <div className="actions">
            <button className="btn" type="submit" disabled={busy}>{t("setup.createAdmin")}</button>
            <button className="btn quiet" type="button" onClick={() => setStep(2)} disabled={busy}>{t("common.back")}</button>
          </div>
        </form>
      </Solo>
    );
  }

  // step 4: the recovery code, shown once
  return (
    <Solo steps={steps}>
      <div>
        <h1 className="lead">{t("setup.recoveryTitle")}</h1>
        <p className="lead-help">{t("setup.recoveryHelp")}</p>
      </div>
      <SecretBox value={done!.code} label={t("settings.recoveryCode")} />
      <form className="form no-print" onSubmit={(e) => { e.preventDefault(); if (kept) signedIn(done!.me); }}>
        <label className="check">
          <input type="checkbox" checked={kept} onChange={(e) => setKept(e.target.checked)} />
          <span>{t("setup.recoveryConfirm")}</span>
        </label>
        <div className="actions"><button className="btn" type="submit" disabled={!kept}>{t("setup.finish")}</button></div>
      </form>
    </Solo>
  );
}

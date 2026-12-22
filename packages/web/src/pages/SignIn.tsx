import { useState, type FormEvent } from "react";
import { api, ApiError, type Me } from "../api";
import { useAuth } from "../auth";
import { useI18n } from "../i18n/i18n";
import { ErrorNotice, Field, Notice, SecretBox, Solo, useErrorText } from "../components/ui";

export function SignIn({ reason }: { reason?: string }) {
  const { t } = useI18n();
  const { signedIn } = useAuth();
  const errText = useErrorText();
  const [mode, setMode] = useState<"signin" | "recover">("signin");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [recovered, setRecovered] = useState<{ me: Me; code: string } | null>(null);

  const signIn = async (e: FormEvent) => {
    e.preventDefault(); setError(null); setBusy(true);
    try { signedIn((await api<{ user: Me }>("POST", "/auth/login", { username, password })).user); }
    catch (err) { setError(err); setPassword(""); }
    finally { setBusy(false); }
  };
  const recover = async (e: FormEvent) => {
    e.preventDefault(); setError(null); setBusy(true);
    try {
      const r = await api<{ user: Me; newRecoveryCode: string }>("POST", "/auth/recover", { username, recoveryCode: code, newPassword: password });
      setRecovered({ me: r.user, code: r.newRecoveryCode });
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  };

  if (recovered) {
    return (
      <Solo>
        <div>
          <h1 className="lead">{t("recover.newCodeTitle")}</h1>
          <p className="lead-help">{t("recover.newCodeHelp")}</p>
        </div>
        <SecretBox value={recovered.code} label={t("settings.recoveryCode")} />
        <div className="actions no-print"><button className="btn" onClick={() => signedIn(recovered.me)}>{t("common.continue")}</button></div>
      </Solo>
    );
  }

  if (mode === "recover") {
    return (
      <Solo>
        <div>
          <h1 className="lead">{t("recover.title")}</h1>
          <p className="lead-help">{t("recover.help")}</p>
        </div>
        <form className="form" onSubmit={recover}>
          <Field label={t("login.username")} value={username} autoComplete="username" autoCapitalize="none" spellCheck={false} required
            onChange={(e) => setUsername(e.target.value)} autoFocus />
          <Field label={t("recover.code")} value={code} autoComplete="off" autoCapitalize="characters" spellCheck={false} required
            placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX" onChange={(e) => setCode(e.target.value)} />
          <Field label={t("recover.newPassword")} hint={t("setup.passwordHelp")} type="password" value={password}
            autoComplete="new-password" required onChange={(e) => setPassword(e.target.value)} />
          <ErrorNotice error={error} />
          <div className="actions">
            <button className="btn" type="submit" disabled={busy}>{t("recover.submit")}</button>
            <button className="btn quiet" type="button" onClick={() => { setMode("signin"); setError(null); setPassword(""); }}>{t("recover.backToSignIn")}</button>
          </div>
        </form>
      </Solo>
    );
  }

  return (
    <Solo>
      <h1 className="lead">{t("login.title")}</h1>
      {reason && !error && <Notice>{errText(new ApiError(reason, 401))}</Notice>}
      <form className="form" onSubmit={signIn}>
        <Field label={t("login.username")} value={username} autoComplete="username" autoCapitalize="none" spellCheck={false} required
          onChange={(e) => setUsername(e.target.value)} autoFocus />
        <Field label={t("login.password")} type="password" value={password} autoComplete="current-password" required
          onChange={(e) => setPassword(e.target.value)} />
        <ErrorNotice error={error} />
        <div className="actions"><button className="btn" type="submit" disabled={busy}>{t("login.submit")}</button></div>
      </form>
      <div className="small muted">
        <p><button type="button" className="btn link" onClick={() => { setMode("recover"); setError(null); setPassword(""); }}>{t("login.forgot")}</button></p>
        <p>{t("login.otherUsersForgot")}</p>
      </div>
    </Solo>
  );
}

/** Shown when the user signed in with a temporary password. Nothing else is reachable until it is replaced. */
export function ForcedPasswordChange() {
  const { t } = useI18n();
  const { refresh, signOut } = useAuth();
  return (
    <Solo>
      <div>
        <h1 className="lead">{t("changePassword.title")}</h1>
        <p className="lead-help">{t("changePassword.forcedHelp")}</p>
      </div>
      <PasswordForm temporary onDone={refresh} />
      <div className="small"><button type="button" className="btn link" onClick={signOut}>{t("app.signOut")}</button></div>
    </Solo>
  );
}

export function PasswordForm({ temporary, onDone }: { temporary?: boolean; onDone: () => void }) {
  const { t } = useI18n();
  const [f, setF] = useState({ current: "", next: "", confirm: "" });
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setError(null);
    if (f.next !== f.confirm) return setProblems({ confirm: t("errors.passwords_do_not_match") });
    setProblems({}); setBusy(true);
    try { await api("POST", "/auth/password", { currentPassword: f.current, newPassword: f.next }); setF({ current: "", next: "", confirm: "" }); onDone(); }
    catch (err) {
      const code = (err as { code?: string }).code ?? "";
      if (code.startsWith("password_")) setProblems({ next: t(`errors.${code}`) });
      else if (code === "wrong_current_password") setProblems({ current: t(`errors.${code}`) });
      else setError(err);
    } finally { setBusy(false); }
  };
  return (
    <form className="form" onSubmit={submit} noValidate>
      <Field label={temporary ? t("changePassword.currentTemp") : t("changePassword.current")} type="password" value={f.current}
        autoComplete="current-password" autoFocus={temporary} problem={problems.current} onChange={(e) => setF({ ...f, current: e.target.value })} />
      <Field label={t("changePassword.new")} hint={t("setup.passwordHelp")} type="password" value={f.next} autoComplete="new-password"
        problem={problems.next} onChange={(e) => setF({ ...f, next: e.target.value })} />
      <Field label={t("changePassword.confirm")} type="password" value={f.confirm} autoComplete="new-password"
        problem={problems.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} />
      <ErrorNotice error={error} />
      <div className="actions"><button className="btn" type="submit" disabled={busy}>{t("changePassword.submit")}</button></div>
    </form>
  );
}

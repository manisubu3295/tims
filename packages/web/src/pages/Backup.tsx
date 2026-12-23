import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError, pickerTypes, uploadFile } from "../api";
import { LOCALE, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { instant, num } from "../format";

export interface BackupFile { name: string; at: string; kind: "nightly" | "manual" | "before_restore"; size: number; version: string }
export type BackupWarning = "not_set" | "failed" | "old" | "no_copy" | "copy_failed";
interface Overview {
  ready: boolean; hour: number; folder: string; keep: number; busy: boolean;
  second: { path: string; user: string | null; hasPassword: boolean } | null;
  lastOk: string | null; error: string | null; lastCopy: string | null; copyError: string | null; warnings: BackupWarning[]; files: BackupFile[];
}
interface RestoreState { state: "idle" | "running" | "done" | "failed"; step: "checking" | "saving_current" | "loading" | "switching" | null; code: string | null }

const size = (n: number, loc: string) => (n >= 1048576 ? `${num(Math.round(n / 1048576), loc)} MB` : `${num(Math.max(1, Math.round(n / 1024)), loc)} KB`);
const isShare = (p: string) => p.trim().startsWith("\\\\");

/** Settings → Backup. One look tells whether the data is safe. */
export function Backup() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [v, setV] = useState<Overview | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [pick, setPick] = useState<BackupFile | "file" | null>(null);

  const load = useCallback(() => api<Overview>("GET", "/backup").then((x) => { setV(x); setError(null); }, setError), []);
  useEffect(() => { void load(); }, [load]);

  const run = async () => {
    setBusy(true); setError(null); setMessage(null);
    try { setV(await api<Overview>("POST", "/backup/run")); setMessage(t("backup.done")); } catch (e) { setError(e); void api<Overview>("GET", "/backup").then(setV).catch(() => {}); }
    finally { setBusy(false); }
  };

  if (!v) return <div>{error ? <ErrorNotice error={error} /> : <p className="muted" role="status">{t("app.loading")}</p>}</div>;
  if (!v.ready || editing) return <BackupSetup v={v} onDone={(x) => { setV(x); setEditing(false); setMessage(t("backup.saved")); }} onCancel={v.ready ? () => setEditing(false) : null} />;

  return (
    <div>
      <div className="page-head">
        <p>{v.lastOk ? t("backup.lead", { when: instant(v.lastOk, loc) }) : t("backup.leadNone")}</p>
        <div className="actions">
          <button className="btn" onClick={run} disabled={busy}>{busy ? t("backup.running") : t("backup.runNow")}</button>
          <button className="btn quiet" onClick={() => { setMessage(null); setEditing(true); }}>{t("backup.change")}</button>
        </div>
      </div>
      {message && <Notice kind="success">{message}</Notice>}
      <ErrorNotice error={error} />
      {v.error && !error && <ErrorNotice error={new ApiError(v.error, 0)} />}
      <dl className="facts section">
        <div><dt>{t("backup.nightly")}</dt><dd>{hourText(v.hour, loc)}</dd></div>
        <div><dt>{t("backup.secondCopy")}</dt><dd>{v.second ? (v.lastCopy ? instant(v.lastCopy, loc) : t("backup.notYet")) : t("backup.none")}</dd></div>
      </dl>
      {v.copyError && <ErrorNotice error={new ApiError("copy_failed", 0, { reason: v.copyError })} />}
      {!v.second && <p className="muted" style={{ marginTop: "var(--s4)" }}>{t("backup.whySecond")}</p>}

      <div className="page-head section">
        <h2>{t("backup.list")}</h2>
        <button className="btn quiet" onClick={() => setPick("file")}>{t("backup.fromFile")}</button>
      </div>
      {v.files.length === 0 ? <p className="muted">{t("backup.empty")}</p> : (
        <div className="table-wrap">
          <table className="responsive">
            <thead><tr><th>{t("backup.when")}</th><th>{t("backup.kindHead")}</th><th>{t("backup.size")}</th><th><span className="visually-hidden">{t("backup.restore")}</span></th></tr></thead>
            <tbody>{v.files.map((f) => (
              <tr key={f.name}>
                <td>{instant(f.at, loc)}</td>
                <td data-label={t("backup.kindHead")}>{t(`backup.kind.${f.kind}`)}</td>
                <td data-label={t("backup.size")}>{size(f.size, loc)}</td>
                <td><button className="btn quiet" onClick={() => setPick(f)}>{t("backup.restore")}</button></td>
              </tr>))}</tbody>
          </table>
        </div>
      )}
      <p className="muted" style={{ marginTop: "var(--s4)" }}>{t("backup.kept", { n: num(v.keep, loc) })} <span className="path">{v.folder}</span></p>

      <div className="section">
        <h2>{t("backup.supportTitle")}</h2>
        <p className="muted">{t("backup.supportHelp")}</p>
        <div className="actions" style={{ marginTop: "var(--s3)" }}><a className="btn quiet" href="/api/v1/backup/support-file" download="TIMS-support.txt">{t("backup.supportSave")}</a></div>
      </div>

      <Dialog open={pick !== null} onClose={() => setPick(null)} title={t("backup.restoreTitle")}>
        {pick && <Restore file={pick === "file" ? null : pick} onCancel={() => setPick(null)} />}
      </Dialog>
    </div>
  );
}

const hourText = (h: number, loc: string) => new Date(2026, 0, 1, h).toLocaleTimeString(loc, { hour: "numeric", minute: "2-digit" });

function BackupSetup({ v, onDone, onCancel }: { v: Overview; onDone: (v: Overview) => void; onCancel: (() => void) | null }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [hour, setHour] = useState(v.hour);
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [changePw, setChangePw] = useState(!v.ready);
  const [kept, setKept] = useState(false);
  const [path, setPath] = useState(v.second?.path ?? "");
  const [user, setUser] = useState(v.second?.user ?? "");
  const [userPw, setUserPw] = useState("");
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p: Record<string, string> = {};
    if (changePw) {
      if (password.length < 10) p.password = t("errors.password_too_short");
      else if (password !== again) p.again = t("errors.passwords_do_not_match");
      else if (!kept) p.kept = t("backup.keptNeeded");
    }
    setProblems(p); setError(null);
    if (Object.keys(p).length) return;
    setBusy(true);
    try {
      onDone(await api<Overview>("PUT", "/backup/settings", {
        hour, ...(changePw ? { password } : {}),
        second: path.trim() ? { path: path.trim(), ...(isShare(path) && user.trim() ? { user: user.trim(), ...(userPw ? { password: userPw } : {}) } : {}) } : null,
      }));
    } catch (err) {
      const f = (err as ApiError).fieldProblems?.() ?? {};
      if (f["second.path"]) setProblems({ path: t("errors.folder_not_full") });
      else if (f["second.password"]) setProblems({ userPw: t("errors.required") });
      else setError(err);
    } finally { setBusy(false); }
  };

  return (
    <div>
      <p className="lead-help">{v.ready ? t("backup.setupHelp") : t("backup.firstHelp")}</p>
      <form className="form" onSubmit={submit} noValidate>
        {changePw ? (
          <>
            <Field label={t("backup.password")} hint={t("backup.passwordHelp")} type="password" autoComplete="new-password" value={password} problem={problems.password ?? null} onChange={(e) => setPassword(e.target.value)} />
            <Field label={t("backup.passwordAgain")} type="password" autoComplete="new-password" value={again} problem={problems.again ?? null} onChange={(e) => setAgain(e.target.value)} />
            <div className="field" data-invalid={problems.kept ? "true" : undefined}>
              <label className="check"><input type="checkbox" checked={kept} onChange={(e) => setKept(e.target.checked)} /><span>{t("backup.keptLabel")}</span></label>
              {problems.kept && <span className="problem">{problems.kept}</span>}
            </div>
            {v.ready && <p className="hint">{t("backup.oldPassword")}</p>}
          </>
        ) : <div><button type="button" className="btn quiet" onClick={() => setChangePw(true)}>{t("backup.changePassword")}</button></div>}
        <Field label={`${t("backup.path")} (${t("common.optional")})`} hint={t("backup.pathHelp")} value={path} spellCheck={false} placeholder="E:\TIMS backup" problem={problems.path ?? null} onChange={(e) => setPath(e.target.value)} />
        {isShare(path) && (
          <>
            <Field label={`${t("backup.user")} (${t("common.optional")})`} hint={t("backup.userHelp")} value={user} autoComplete="off" spellCheck={false} onChange={(e) => setUser(e.target.value)} />
            {user.trim() && <Field label={t("backup.userPassword")} hint={v.second?.hasPassword ? t("backup.userPasswordKept") : ""} type="password" autoComplete="new-password" value={userPw} problem={problems.userPw ?? null} onChange={(e) => setUserPw(e.target.value)} />}
          </>
        )}
        <div className="field">
          <label htmlFor="bh">{t("backup.hour")}</label>
          <span className="hint">{t("backup.hourHelp")}</span>
          <select id="bh" value={hour} onChange={(e) => setHour(Number(e.target.value))}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourText(h, loc)}</option>)}</select>
        </div>
        <ErrorNotice error={error} />
        <div className="actions">
          <button className="btn" type="submit" disabled={busy}>{busy ? t("backup.checkingPlace") : t("common.save")}</button>
          {onCancel && <button className="btn quiet" type="button" onClick={onCancel} disabled={busy}>{t("common.cancel")}</button>}
        </div>
      </form>
    </div>
  );
}

/** Choose (if needed), confirm, follow. `first`: at the first start of a new PC, before anyone can sign in. */
export function Restore({ file, first = false, onCancel }: { file: BackupFile | null; first?: boolean; onCancel: () => void }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang], base = first ? "/backup/first" : "/backup";
  const [f, setF] = useState<BackupFile | null>(file);
  const [progress, setProgress] = useState<number | null>(null);
  const [password, setPassword] = useState("");
  const [askPassword, setAskPassword] = useState(file === null);
  const [state, setState] = useState<RestoreState | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (state?.state !== "running") return;
    // while the data is switched the answer can fail for a moment: just ask again
    const id = setTimeout(() => { api<RestoreState>("GET", "/backup/restore").then(setState, () => setState({ ...state })); }, 700);
    return () => clearTimeout(id);
  }, [state]);

  const choose = async (x: File | undefined) => {
    if (!x) return;
    setError(null); setProgress(0);
    try { setF((await uploadFile<{ file: BackupFile }>(`${base}/upload`, x, setProgress)).file); } catch (e) { setError(e); } finally { setProgress(null); }
  };
  const start = async (e: FormEvent) => {
    e.preventDefault(); setError(null); setBusy(true);
    try { setState(await api<RestoreState>("POST", `${base}/restore`, { file: f!.name, ...(password ? { password } : {}) })); }
    catch (err) { if ((err as ApiError).code === "backup_password_needed") setAskPassword(true); setError(err); }
    finally { setBusy(false); }
  };

  if (state?.state === "running") return <div role="status"><p>{t(`backup.step.${state.step ?? "checking"}`)}</p><p className="muted" style={{ marginTop: "var(--s3)" }}>{t("backup.dontClose")}</p></div>;
  if (state?.state === "done") return (
    <div className="stack">
      <Notice kind="success">{t("backup.restored")}</Notice>
      <p>{t("backup.restoredNext")}</p>
      <div className="actions"><button className="btn" onClick={() => window.location.assign("/")}>{t("common.continue")}</button></div>
    </div>
  );
  if (!f) return (
    <div className="stack">
      <p>{t("backup.chooseHelp")}</p>
      <input ref={input} type="file" accept={pickerTypes(".timsbackup")} hidden onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = ""; }} />
      <ErrorNotice error={error} />
      <div className="actions">
        <button className="btn" onClick={() => input.current?.click()} disabled={progress !== null}>{progress !== null ? t("backup.reading", { n: num(Math.round(progress * 100), loc) }) : t("backup.choose")}</button>
        <button className="btn quiet" onClick={onCancel}>{first ? t("common.back") : t("common.cancel")}</button>
      </div>
    </div>
  );
  return (
    <form className="stack" onSubmit={start}>
      <p>{t("backup.confirm", { when: instant(f.at, loc) })}</p>
      {!first && <p>{t("backup.confirmLoss")}</p>}
      {askPassword && <Field label={t("backup.passwordOf")} type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />}
      {state?.state === "failed" && <ErrorNotice error={new ApiError(state.code ?? "restore_failed", 0)} />}
      {state?.state === "failed" && !first && <p>{t("backup.unchanged")}</p>}
      <ErrorNotice error={error} />
      <div className="actions">
        <button className="btn" type="submit" disabled={busy || (askPassword && !password)}>{t("backup.restoreNow")}</button>
        <button className="btn quiet" type="button" onClick={onCancel} disabled={busy}>{first ? t("common.back") : t("common.cancel")}</button>
      </div>
    </form>
  );
}

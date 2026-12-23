import { useCallback, useEffect, useState, type FormEvent } from "react";
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router";
import { api, ApiError, type AuditRow, type UserRow } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice, SecretBox } from "../components/ui";
import { PasswordForm } from "./SignIn";
import { Backup } from "./Backup";
import { Employees } from "./Employees";
import { SalarySettings } from "./SalarySettings";
import { Checklist, LeaveSettings, RulesSettings, ShiftsSettings } from "./TimesheetSettings";

type Role = "admin" | "hr" | "supervisor" | "viewer";

export function Settings() {
  const { t, lang } = useI18n();
  currentLocale = LOCALE[lang];
  const { can } = useAuth();
  const go = useNavigate(), here = useLocation().pathname.split("/")[2] ?? "employees";
  type Item = [path: string, label: string];
  // people and time, pay, this installation, you
  const groups = ([
    [["employees", t("settings.employees")], ["shifts", t("settings.shifts")], ["rules", t("settings.rules")], ["leave", t("settings.leave")]],
    [can("salary.view") && ["salary", t("settings.salary")], ["checklist", t("settings.checklist")]],
    [can("settings.manage") && ["company", t("settings.company")], can("users.manage") && ["users", t("settings.users")],
      can("backup.manage") && ["backup", t("settings.backup")], can("audit.view") && ["activity", t("settings.auditLog")]],
    [["account", t("settings.myAccount")]],
  ] as (Item | false)[][]).map((g) => g.filter((x): x is Item => !!x)).filter((g) => g.length);
  return (
    <section>
      <h1 className="lead">{t("settings.title")}</h1>
      <div className="settings">
        <nav className="side-nav" aria-label={t("settings.title")}>
          {groups.map((g) => <div key={g[0]![0]}>{g.map(([path, label]) => <NavLink key={path} to={`/settings/${path}`}>{label}</NavLink>)}</div>)}
        </nav>
        <div className="field settings-pick">
          <label htmlFor="settings-page" className="visually-hidden">{t("settings.title")}</label>
          <select id="settings-page" value={here} onChange={(e) => go(`/settings/${e.target.value}`)}>{groups.flat().map(([path, label]) => <option key={path} value={path}>{label}</option>)}</select>
        </div>
        <div>
          <Routes>
            <Route index element={<Navigate to="employees" replace />} />
            <Route path="employees/*" element={<Employees />} />
            <Route path="shifts" element={<ShiftsSettings />} />
            <Route path="rules" element={<RulesSettings />} />
            <Route path="leave" element={<LeaveSettings />} />
            {can("salary.view") && <Route path="salary" element={<SalarySettings />} />}
            <Route path="checklist" element={<Checklist />} />
            {can("settings.manage") && <Route path="company" element={<Company />} />}
            {can("users.manage") && <Route path="users" element={<Users />} />}
            {can("backup.manage") && <Route path="backup" element={<Backup />} />}
            {can("audit.view") && <Route path="activity" element={<Activity />} />}
            <Route path="account" element={<Account />} />
            <Route path="*" element={<Navigate to="/settings/account" replace />} />
          </Routes>
        </div>
      </div>
    </section>
  );
}

let currentLocale = "en-IN";
function fmt(ts: string | null, never: string) {
  return ts ? new Date(ts).toLocaleString(currentLocale, { dateStyle: "medium", timeStyle: "short" }) : never;
}

/* ---------------- Company ---------------- */

function Company() {
  const { t } = useI18n();
  const [f, setF] = useState<{ name: string; address: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { api<{ name: string; address: string }>("GET", "/settings/company").then(setF).catch(setError); }, []);
  if (!f) return <ErrorNotice error={error} />;
  return (
    <form className="form" onSubmit={async (e) => { e.preventDefault(); setError(null); setSaved(false); try { await api("PUT", "/settings/company", f); setSaved(true); window.dispatchEvent(new Event("tims:company")); } catch (x) { setError(x); } }}>
      <p className="muted">{t("company.help")}</p>
      <Field label={t("company.name")} value={f.name} maxLength={120} required onChange={(e) => setF({ ...f, name: e.target.value })} />
      <Field label={t("company.address")} value={f.address} maxLength={500} onChange={(e) => setF({ ...f, address: e.target.value })} />
      {saved && <Notice kind="success">{t("company.saved")}</Notice>}
      <ErrorNotice error={error} />
      <div className="actions"><button className="btn" type="submit" disabled={!f.name.trim()}>{t("common.save")}</button></div>
    </form>
  );
}

/* ---------------- Users ---------------- */

function Users() {
  const { t } = useI18n();
  const { state } = useAuth();
  const meId = state.status === "signedIn" ? state.me.id : "";
  const [users, setUsers] = useState<UserRow[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [secret, setSecret] = useState<{ name: string; password: string } | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setUsers((await api<{ users: UserRow[] }>("GET", "/users")).users); setLoadError(null); }
    catch (e) { setLoadError(e); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  return (
    <div>
      <div className="page-head">
        <p className="muted">{t("users.intro")}</p>
        <button className="btn" onClick={() => { setMessage(null); setAdding(true); }}>{t("users.add")}</button>
      </div>
      {message && <Notice kind="success">{message}</Notice>}
      <ErrorNotice error={loadError} />
      {users && (
        <div className="table-wrap" style={{ marginTop: "var(--s4)" }}>
          <table className="responsive">
            <thead><tr><th>{t("users.name")}</th><th>{t("users.role")}</th><th>{t("users.status")}</th><th>{t("users.lastSignIn")}</th><th><span className="visually-hidden">{t("users.edit")}</span></th></tr></thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} data-disabled={!!u.disabledAt}>
                  <td>{u.displayName}{u.id === meId && <> <span className="tag">{t("users.you")}</span></>}<span className="sub">{u.username}</span></td>
                  <td data-label={t("users.role")}>{t(`roles.${u.role}`)}{u.role === "hr" && u.salaryAccess && <span className="sub">{t("users.salaryAccess")}</span>}</td>
                  <td data-label={t("users.status")}>
                    {u.disabledAt ? t("users.disabled")
                      : u.lockedUntil && new Date(u.lockedUntil) > new Date() ? <span className="tag warn">{t("users.locked", { time: fmt(u.lockedUntil, "") })}</span>
                      : u.mustChangePassword ? <span className="tag warn">{t("users.mustChange")}</span>
                      : t("users.active")}
                  </td>
                  <td data-label={t("users.lastSignIn")}>{fmt(u.lastLoginAt, t("common.never"))}</td>
                  <td><button className="btn quiet" onClick={() => { setMessage(null); setEditing(u); }}
                    aria-label={`${t("users.edit")}: ${u.displayName}`}>{t("users.edit")}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <AddUser open={adding} onClose={() => setAdding(false)}
        onCreated={(name, password) => { setAdding(false); setSecret({ name, password }); void load(); }} />
      {editing && <EditUser user={editing} isMe={editing.id === meId} onClose={() => setEditing(null)}
        onSaved={(msg) => { setEditing(null); setMessage(msg); void load(); }}
        onReset={(password) => { const name = editing.displayName; setEditing(null); setSecret({ name, password }); void load(); }} />}
      <Dialog open={!!secret} onClose={() => setSecret(null)} title={secret ? t("users.tempPasswordTitle", { name: secret.name }) : ""}>
        {secret && <>
          <p>{t("users.tempPasswordHelp", { name: secret.name })}</p>
          <SecretBox value={secret.password} label={t("changePassword.currentTemp")} />
          <div className="actions"><button className="btn" onClick={() => { setMessage(t("users.created", { name: secret.name })); setSecret(null); }}>{t("common.close")}</button></div>
        </>}
      </Dialog>
    </div>
  );
}

function RolePicker({ role, onChange, disabled }: { role: Role; onChange: (r: Role) => void; disabled?: boolean }) {
  const { t } = useI18n();
  return (
    <fieldset className="radio-list" disabled={disabled}>
      <legend>{t("users.role")}</legend>
      {(["supervisor", "hr", "viewer", "admin"] as const).map((r) => (
        <label className="radio" key={r}>
          <input type="radio" name="role" checked={role === r} onChange={() => onChange(r)} />
          <span>{t(`roles.${r}`)}</span>
          <span className="hint">{t(`roles.${r}Help`)}</span>
        </label>
      ))}
    </fieldset>
  );
}

function SalaryToggle({ role, value, onChange }: { role: Role; value: boolean; onChange: (v: boolean) => void }) {
  const { t } = useI18n();
  if (role === "admin") return null;
  if (role !== "hr") return <p className="small muted">{t(role === "viewer" ? "users.salaryNotForViewer" : "users.salaryNotForSupervisor")}</p>;
  return (
    <label className="check">
      <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
      <span>{t("users.salaryAccess")}</span>
      <span className="hint small muted">{t("users.salaryAccessHelp")}</span>
    </label>
  );
}

function AddUser({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (name: string, password: string) => void }) {
  const { t } = useI18n();
  const blank = { displayName: "", username: "", role: "hr" as Role, salaryAccess: false };
  const [f, setF] = useState(blank);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setF(blank); setProblems({}); setError(null); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (e: FormEvent) => {
    e.preventDefault(); setError(null);
    const p: Record<string, string> = {};
    if (!f.displayName.trim()) p.displayName = t("errors.required");
    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(f.username.trim())) p.username = t("errors.invalid_username");
    setProblems(p);
    if (Object.keys(p).length) return;
    setBusy(true);
    try {
      const r = await api<{ user: UserRow; temporaryPassword: string }>("POST", "/users", f);
      onCreated(r.user.displayName, r.temporaryPassword);
    } catch (err) {
      const ae = err as ApiError;
      if (ae.code === "username_taken") setProblems({ username: t("errors.username_taken") });
      else setError(err);
    } finally { setBusy(false); }
  };

  return (
    <Dialog open={open} onClose={onClose} title={t("users.addTitle")}>
      <form className="form" onSubmit={submit} noValidate>
        <Field label={t("users.name")} value={f.displayName} maxLength={100} autoFocus problem={problems.displayName}
          onChange={(e) => setF({ ...f, displayName: e.target.value })} />
        <Field label={t("users.username")} hint={t("setup.usernameHelp")} value={f.username} maxLength={32} autoCapitalize="none" spellCheck={false}
          problem={problems.username} onChange={(e) => setF({ ...f, username: e.target.value })} />
        <RolePicker role={f.role} onChange={(role) => setF({ ...f, role, salaryAccess: role === "hr" ? f.salaryAccess : false })} />
        <SalaryToggle role={f.role} value={f.salaryAccess} onChange={(salaryAccess) => setF({ ...f, salaryAccess })} />
        <ErrorNotice error={error} />
        <div className="actions">
          <button className="btn" type="submit" disabled={busy}>{t("users.add")}</button>
          <button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button>
        </div>
      </form>
    </Dialog>
  );
}

function EditUser({ user, isMe, onClose, onSaved, onReset }: {
  user: UserRow; isMe: boolean; onClose: () => void; onSaved: (msg: string) => void; onReset: (password: string) => void;
}) {
  const { t } = useI18n();
  const [f, setF] = useState({ displayName: user.displayName, role: user.role as Role, salaryAccess: user.salaryAccess });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setError(null); setBusy(true);
    try { await fn(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const save = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    await api("PATCH", `/users/${user.id}`, isMe ? { displayName: f.displayName } : f); onSaved(t("users.saved"));
  }); };
  const toggleDisabled = () => run(async () => { await api("PATCH", `/users/${user.id}`, { disabled: !user.disabledAt }); onSaved(t("users.saved")); });
  const reset = () => run(async () => { onReset((await api<{ temporaryPassword: string }>("POST", `/users/${user.id}/reset-password`)).temporaryPassword); });

  return (
    <Dialog open onClose={onClose} title={t("users.editTitle", { name: user.displayName })}>
      <form className="form" onSubmit={save}>
        <Field label={t("users.name")} value={f.displayName} maxLength={100} onChange={(e) => setF({ ...f, displayName: e.target.value })} />
        <RolePicker role={f.role} disabled={isMe} onChange={(role) => setF({ ...f, role, salaryAccess: role === "hr" ? f.salaryAccess : false })} />
        {!isMe && <SalaryToggle role={f.role} value={f.salaryAccess} onChange={(salaryAccess) => setF({ ...f, salaryAccess })} />}
        <ErrorNotice error={error} />
        <div className="actions">
          <button className="btn" type="submit" disabled={busy}>{t("common.save")}</button>
          <button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button>
        </div>
      </form>
      {!isMe && (
        <div className="section" style={{ marginTop: 0, borderTop: "var(--hair)", paddingTop: "var(--s5)", display: "flex", flexDirection: "column", gap: "var(--s4)" }}>
          {confirmReset ? (
            <div className="notice">
              <p>{t("users.resetConfirm", { name: user.displayName })}</p>
              <div className="actions" style={{ marginTop: "var(--s3)" }}>
                <button className="btn" onClick={reset} disabled={busy}>{t("users.resetPassword")}</button>
                <button className="btn quiet" onClick={() => setConfirmReset(false)}>{t("common.cancel")}</button>
              </div>
            </div>
          ) : (
            <div className="actions">
              <button className="btn quiet" onClick={() => setConfirmReset(true)} disabled={busy || !!user.disabledAt}>{t("users.resetPassword")}</button>
              <button className={user.disabledAt ? "btn quiet" : "btn danger"} onClick={toggleDisabled} disabled={busy}>
                {user.disabledAt ? t("users.enable") : t("users.disable")}
              </button>
            </div>
          )}
          {!user.disabledAt && <p className="small muted">{t("users.disableHelp")}</p>}
        </div>
      )}
    </Dialog>
  );
}

/* ---------------- Activity log ---------------- */

function Activity() {
  const { t } = useI18n();
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ items: AuditRow[]; hasMore: boolean } | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api<{ items: AuditRow[]; hasMore: boolean }>("GET", `/audit?page=${page}&pageSize=50`).then(setData, setError);
  }, [page]);
  return (
    <div>
      <p className="muted" style={{ marginBottom: "var(--s5)", maxWidth: "62ch" }}>{t("audit.intro")}</p>
      <ErrorNotice error={error} />
      {data && (
        <>
          <div className="table-wrap">
            <table className="responsive">
              <thead><tr><th>{t("audit.when")}</th><th>{t("audit.who")}</th><th>{t("audit.what")}</th></tr></thead>
              <tbody>
                {data.items.map((a) => (
                  <tr key={a.id}><td>{fmt(a.at, "")}</td><td>{a.username ?? ""}</td><td>{t(`audit.actions.${a.action}`)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="actions" style={{ marginTop: "var(--s4)" }}>
            {page > 1 && <button className="btn quiet" onClick={() => setPage(page - 1)}>{t("audit.newer")}</button>}
            {data.hasMore && <button className="btn quiet" onClick={() => setPage(page + 1)}>{t("audit.older")}</button>}
          </div>
        </>
      )}
    </div>
  );
}

/* ---------------- My account ---------------- */

export function Account() {
  const { t } = useI18n();
  const { can } = useAuth();
  const [saved, setSaved] = useState(false);
  const [pw, setPw] = useState("");
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div>
      <div className="section" style={{ marginTop: 0 }}>
        <h2>{t("account.changePassword")}</h2>
        {saved && <Notice kind="success">{t("changePassword.done")}</Notice>}
        <PasswordForm onDone={() => setSaved(true)} />
      </div>
      {can("users.manage") && (
        <div className="section">
          <h2>{t("account.newRecoveryCode")}</h2>
          <p className="muted" style={{ maxWidth: "62ch", marginBottom: "var(--s4)" }}>{t("account.newRecoveryCodeHelp")}</p>
          {code ? <SecretBox value={code} label={t("settings.recoveryCode")} /> : (
            <form className="form" onSubmit={async (e) => {
              e.preventDefault(); setError(null); setBusy(true);
              try { setCode((await api<{ recoveryCode: string }>("POST", "/users/me/recovery-code", { password: pw })).recoveryCode); setPw(""); }
              catch (err) { setError(err instanceof ApiError ? err : new ApiError("unexpected", 0)); }
              finally { setBusy(false); }
            }}>
              <Field label={t("account.confirmWithPassword")} type="password" value={pw} autoComplete="current-password" onChange={(e) => setPw(e.target.value)} />
              <ErrorNotice error={error} />
              <div className="actions"><button className="btn quiet" type="submit" disabled={busy || !pw}>{t("account.newRecoveryCode")}</button></div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

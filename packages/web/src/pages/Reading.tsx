import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, ApiError, type Preview } from "../api";
import { useAuth } from "../auth";
import { LOCALE, hasKey, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice, useErrorText } from "../components/ui";
import { Pill } from "../components/kit";
import { day, instant, num, wallClock } from "../format";

export type SourceKind = "manual" | "access" | "folder" | "mssql";
export interface SourceStatus {
  id: string; name: string; kind: SourceKind; enabled: boolean; lastAttempt: string | null; lastSuccess: string | null; lastAdded: number | null; failures: number;
  error: string | null; errorDetails: unknown; warning: string | null; nextRun: string | null; newMachines: number;
}
export interface ReaderStatus { running: boolean; seenAt: string | null; sources: SourceStatus[] }
interface Custom { table: string; enrolled: string; at: string; id?: string; machine?: string; direction?: string }
interface Reading { id: string; name: string; kind: SourceKind; enabled: boolean; intervalMinutes: number; lookbackDays: number; hasPassword: boolean; config: Record<string, unknown> & { custom?: Custom } }
interface TestResult {
  ready: boolean; files?: number; newest?: string; punches?: number; employees?: number; machines?: number; first?: string | null; last?: string | null; tables?: number; days?: number;
  profile?: string | null; verified?: boolean; canWrite?: boolean; choices?: { table: string; columns: string[] }[];
}
interface Job<T> { id: string; status: "queued" | "running" | "done" | "failed"; result: T; error: string | null; errorDetails: unknown }

/** Ask the reading service to do something and wait for its answer. */
export async function runJob<T>(sourceId: string, body: object, gone: () => boolean = () => false): Promise<T> {
  const { job } = await api<{ job: { id: string } }>("POST", `/sources/${sourceId}/jobs`, body);
  for (let i = 0; !gone(); i++) {
    const { job: j } = await api<{ job: Job<T> }>("GET", `/sources/jobs/${job.id}`);
    if (j.status === "done") return j.result;
    if (j.status === "failed") throw new ApiError(j.error ?? "unexpected", 0, j.errorDetails);
    if (j.status === "queued" && i % 10 === 9 && !(await api<ReaderStatus>("GET", "/sources/status")).running) throw new ApiError("reader_not_running", 0);
    await new Promise((r) => setTimeout(r, 700));
  }
  return new Promise<T>(() => { /* the screen was left */ });
}
function useGone() { const g = useRef(false); useEffect(() => { g.current = false; return () => { g.current = true; }; }, []); return () => g.current; }

/** Each attendance system: how it is read, how the last run went, and what can be done now. */
export function Systems({ status, onChanged }: { status: ReaderStatus; onChanged: () => void }) {
  const { t, lang } = useI18n(); const loc = LOCALE[lang];
  const { can } = useAuth(); const errorText = useErrorText();
  const [reading, setReading] = useState<SourceStatus | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const auto = status.sources.filter((s) => s.enabled);
  const say = (s: SourceStatus): ReactNode => {
    if (s.kind === "manual") return <Pill tone="off">{t("reading.byHand")}</Pill>;
    if (s.error) return <><span className="status bad">{errorText(new ApiError(s.error, 0, s.errorDetails))}</span>
      <span className="sub">{s.lastSuccess ? t("reading.lastGood", { when: instant(s.lastSuccess, loc) }) : t("reading.neverRead")}{s.enabled && s.nextRun ? ` ${t("reading.triesAgain", { when: instant(s.nextRun, loc) })}` : ""}</span></>;
    return <>{!s.enabled ? t("reading.off") : s.lastSuccess ? t("reading.readAt", { when: instant(s.lastSuccess, loc), n: num(s.lastAdded ?? 0, loc) }) : t("reading.firstSoon")}
      {s.warning && <span className="sub">{t(`reading.warning_${s.warning}`)}</span>}</>;
  };
  return (
    <div className="section">
      <div className="page-head"><h2>{t("reading.systems")}</h2>{can("machines.manage") && <Link className="btn quiet" to="/machines/system/new">{t("reading.add")}</Link>}</div>
      {auto.length > 0 && !status.running && <div className="notice error" role="alert"><p>{t("errors.reader_not_running")}</p></div>}
      {message && <Notice kind="success">{message}</Notice>}
      {status.sources.length > 0 && <div className="table-wrap"><table className="responsive">
        <thead><tr><th>{t("machines.system")}</th><th>{t("reading.how")}</th><th>{t("machines.status")}</th><th><span className="visually-hidden">{t("reading.actions")}</span></th></tr></thead>
        <tbody>{status.sources.map((s) => (
          <tr key={s.id}>
            <td>{s.name}{s.newMachines > 0 && <span className="sub">{t("reading.newMachines", { n: s.newMachines })}</span>}</td>
            <td data-label={t("reading.how")}>{t(`reading.kind_${s.kind}`)}</td>
            <td data-label={t("machines.status")}>{say(s)}</td>
            <td><div className="actions">
              {s.kind !== "manual" && can("punches.import") && <button className="btn quiet" onClick={() => { setMessage(null); setReading(s); }} aria-label={`${t("reading.readNow")}: ${s.name}`}>{t("reading.readNow")}</button>}
              {can("machines.manage") && <Link className="btn quiet" to={`/machines/system/${s.id}`} aria-label={`${t("reading.setUp")}: ${s.name}`}>{t("reading.setUp")}</Link>}
            </div></td>
          </tr>))}</tbody></table></div>}
      {reading && <ReadNow source={reading} onClose={() => { setReading(null); onChanged(); }}
        onDone={(n) => { setReading(null); setMessage(n ? t("upload.doneAdded", { n: num(n, loc) }) : t("upload.doneNothing")); onChanged(); }} />}
    </div>
  );
}

const PRESETS = ["default", "today", "this_week", "last_week", "this_month", "last_month", "pay_period", "custom"] as const;

/** Read now: choose dates, see what is there, then read. A watched folder has no dates: its new files are read whole. */
function ReadNow({ source, onClose, onDone }: { source: SourceStatus; onClose: () => void; onDone: (added: number) => void }) {
  const { t, lang } = useI18n(); const loc = LOCALE[lang]; const gone = useGone();
  const [preset, setPreset] = useState<(typeof PRESETS)[number]>("default");
  const [from, setFrom] = useState(""), [to, setTo] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState<unknown>(null);
  const [p, setP] = useState<(Omit<Preview, "sample">) | null>(null);
  const usual = preset === "default" || source.kind === "folder";
  const range = usual ? undefined : preset === "custom" ? { preset, from, to } : { preset };
  const ready = preset !== "custom" || (from && to && from <= to);
  async function go(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      if (!usual && !p) setP(await runJob(source.id, { kind: "preview", range }, gone));
      else onDone((await runJob<{ added: number }>(source.id, { kind: "read", range }, gone)).added);
    } catch (err) { setError(err); }
    setBusy(false);
  }
  const change = (fn: () => void) => { fn(); setP(null); setError(null); };
  return (
    <Dialog open onClose={onClose} title={t("reading.readTitle", { name: source.name })}>
      <form className="form" onSubmit={go} noValidate>
        {source.kind === "folder" ? <p className="muted">{t("reading.folderNow")}</p> : <>
          <div className="field"><label htmlFor="rn">{t("upload.dates")}</label>
            <select id="rn" value={preset} onChange={(e) => change(() => setPreset(e.target.value as typeof preset))}>
              {PRESETS.map((x) => <option key={x} value={x}>{x === "default" ? t("reading.usual") : t(`range.${x}`)}</option>)}</select></div>
          {preset === "custom" && <div className="row2"><Field label={t("range.from")} type="date" value={from} onChange={(e) => change(() => setFrom(e.target.value))} />
            <Field label={t("range.to")} type="date" value={to} onChange={(e) => change(() => setTo(e.target.value))} /></div>}</>}
        {p && <div className="notice" role="status">
          <p>{p.counts.inRange === 0 ? t("reading.nothingThere") : t("reading.foundThere", { n: num(p.counts.inRange, loc), people: num(p.counts.employees, loc), fresh: num(p.counts.new, loc) })}</p>
          {p.file.first && p.file.last && <p>{t("reading.covers", { from: day(p.file.first, loc), to: day(p.file.last, loc) })}</p>}
          {(p.coverage.none || p.coverage.startsBefore || p.coverage.endsAfter) && <p><strong>{t("reading.notCovered")}</strong></p>}
        </div>}
        <ErrorNotice error={error} />
        {busy && <p className="muted" role="status">{t("reading.working")}</p>}
        <div className="actions">
          <button className="btn" type="submit" disabled={busy || !ready || (!!p && p.counts.new === 0)}>{usual ? t("reading.readNow") : p ? (p.counts.new ? t("upload.importN", { n: num(p.counts.new, loc) }) : t("upload.importNothingNew")) : t("reading.look")}</button>
          <button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button>
        </div>
      </form>
    </Dialog>
  );
}

const s = (v: unknown) => (v === undefined || v === null ? "" : String(v));

/** Set up one system: where its data is, then Save and test, then switch automatic reading on. */
export function SystemSetup() {
  const { id } = useParams(); const nav = useNavigate();
  const { t, lang } = useI18n(); const loc = LOCALE[lang]; const gone = useGone();
  const [r, setR] = useState<Reading | null>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<SourceKind>("access");
  const [f, setF] = useState<Record<string, string>>({ encrypt: "1", interval: "5", lookback: "45" });
  const [custom, setCustom] = useState<Custom | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<unknown>(null), [test, setTest] = useState<TestResult | null>(null), [saved, setSaved] = useState<string | null>(null);

  const show = useCallback((x: Reading) => {
    setR(x); setName(x.name); setKind(x.kind === "manual" ? "access" : x.kind); setCustom(x.config.custom ?? null);
    setF({ folder: s(x.config.folder), pattern: s(x.config.pattern), user: s(x.config.user), server: s(x.config.server), port: s(x.config.port), instance: s(x.config.instance), database: s(x.config.database),
      domain: s(x.config.domain), encrypt: x.config.encrypt === false ? "" : "1", interval: String(x.intervalMinutes), lookback: String(x.lookbackDays) });
  }, []);
  useEffect(() => { if (id && id !== "new") api<{ reading: Reading }>("GET", `/sources/${id}/reading`).then((x) => show(x.reading)).catch(setError); }, [id, show]);

  const set = (k: string) => (e: { target: { value: string } }) => { setF({ ...f, [k]: e.target.value }); setTest(null); setSaved(null); };
  const invalid = error instanceof ApiError && error.code === "validation_failed" && Array.isArray(error.details) ? (error.details as { field: string; problem: string; message?: string }[]) : [];
  const problem = (k: string) => { const x = invalid.find((v) => v.field.split(".").at(-1) === k); if (!x) return null; const key = `reading.problem_${x.message}`; return hasKey(key) ? t(key) : t("errors.required"); };
  const body = (enabled: boolean) => ({
    kind, enabled, intervalMinutes: Number(f.interval) || 5, lookbackDays: Number(f.lookback) || 45,
    ...(f.password ? { password: f.password } : {}), ...(f.filePassword ? { filePassword: f.filePassword } : {}),
    config: kind === "mssql"
      ? { server: s(f.server), database: s(f.database), user: s(f.user), domain: s(f.domain), instance: s(f.instance), encrypt: !!f.encrypt, ...(f.port ? { port: Number(f.port) } : {}), ...(custom?.table && custom.enrolled && custom.at ? { custom } : {}) }
      : { folder: s(f.folder), pattern: s(f.pattern), user: s(f.user) },
  });
  async function save(enabled: boolean, andTest: boolean) {
    setBusy(true); setError(null); setSaved(null); setTest(null);
    try {
      let sid = r?.id;
      if (!sid) { sid = (await api<{ source: { id: string } }>("POST", "/sources", { name: name.trim() })).source.id; setR({ id: sid, name: name.trim() } as Reading); }
      else if (r!.name !== name.trim()) await api("PATCH", `/sources/${sid}`, { name: name.trim() });
      const x = (await api<{ reading: Reading }>("PUT", `/sources/${sid}/reading`, body(enabled))).reading;
      show(x);
      if (andTest) setTest(await runJob<TestResult>(sid, { kind: "test" }, gone));
      else if (enabled) { nav("/machines"); return; }
      else setSaved(t("reading.stopped"));
    } catch (e) { setError(e); }
    setBusy(false);
  }
  async function byHand() {
    setBusy(true); setError(null);
    try { await api("PUT", `/sources/${r!.id}/reading`, { kind: "manual" }); nav("/machines"); } catch (e) { setError(e); setBusy(false); }
  }

  const network = s(f.folder).startsWith("\\\\");
  const cols = test?.choices?.find((c) => c.table === custom?.table)?.columns ?? [];
  if (id !== "new" && !r) return <section><ErrorNotice error={error} />{!error && <p className="muted" role="status">{t("app.loading")}</p>}</section>;
  return (
    <section>
      <p style={{ marginBottom: "var(--s3)" }}><Link to="/machines">{t("upload.backToMachines")}</Link></p>
      <h1 className="lead">{r ? t("reading.setUpLead", { name: r.name }) : t("reading.addLead")}</h1>
      <p className="lead-help">{t("reading.setUpHelp")}</p>
      <form className="form" onSubmit={(e) => { e.preventDefault(); void save(!!r?.enabled, true); }} noValidate>
        <Field label={t("upload.systemName")} hint={t("upload.systemNameHint")} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} required />
        <fieldset className="radio-list"><legend>{t("reading.where")}</legend>
          {(["access", "mssql", "folder"] as const).map((k) => <label className="radio" key={k}><input type="radio" name="kind" checked={kind === k} onChange={() => { setKind(k); setTest(null); }} />
            <span>{t(`reading.kind_${k}`)}</span><span className="hint">{t(`reading.kindHint_${k}`)}</span></label>)}
        </fieldset>
        {kind !== "mssql" ? <>
          <Field label={t("reading.folder")} hint={t("reading.folderHint")} value={s(f.folder)} onChange={set("folder")} problem={problem("folder")} spellCheck={false} />
          <Field label={t("reading.pattern")} hint={t(`reading.patternHint_${kind}`)} value={s(f.pattern)} onChange={set("pattern")} problem={problem("pattern")} spellCheck={false} />
          {network && <><Field label={t("reading.shareUser")} hint={t("reading.shareUserHint")} value={s(f.user)} onChange={set("user")} autoComplete="off" spellCheck={false} />
            {f.user && <Field label={t("reading.password")} hint={r?.hasPassword ? t("reading.keepPassword") : undefined} type="password" value={s(f.password)} onChange={set("password")} autoComplete="new-password" problem={problem("password")} />}</>}
        </> : <>
          <Field label={t("reading.server")} hint={t("reading.serverHint")} value={s(f.server)} onChange={set("server")} problem={problem("server")} spellCheck={false} />
          <Field label={t("reading.database")} value={s(f.database)} onChange={set("database")} problem={problem("database")} spellCheck={false} />
          <Field label={t("reading.user")} hint={t("reading.userHint")} value={s(f.user)} onChange={set("user")} problem={problem("user")} autoComplete="off" spellCheck={false} />
          <Field label={t("reading.password")} hint={r?.hasPassword ? t("reading.keepPassword") : undefined} type="password" value={s(f.password)} onChange={set("password")} autoComplete="new-password" problem={problem("password")} />
        </>}
        <details className="more"><summary>{t("reading.advanced")}</summary><div className="form" style={{ marginTop: "var(--s3)" }}>
          <Field label={t("reading.interval")} type="number" min={1} max={1440} value={s(f.interval)} onChange={set("interval")} problem={problem("intervalMinutes")} />
          <Field label={t("reading.lookback")} hint={t("reading.lookbackHint")} type="number" min={1} max={400} value={s(f.lookback)} onChange={set("lookback")} problem={problem("lookbackDays")} />
          {kind !== "mssql" ? <Field label={t("upload.password")} hint={t("reading.filePasswordHint")} type="password" value={s(f.filePassword)} onChange={set("filePassword")} autoComplete="new-password" /> : <>
            <Field label={t("reading.instance")} hint={t("reading.instanceHint")} value={s(f.instance)} onChange={set("instance")} spellCheck={false} />
            <Field label={t("reading.port")} type="number" value={s(f.port)} onChange={set("port")} problem={problem("port")} />
            <Field label={t("reading.domain")} hint={t("reading.domainHint")} value={s(f.domain)} onChange={set("domain")} spellCheck={false} />
            <label className="check"><input type="checkbox" checked={!f.encrypt} onChange={(e) => set("encrypt")({ target: { value: e.target.checked ? "" : "1" } })} /><span>{t("reading.noEncrypt")}</span><span className="hint small muted">{t("reading.noEncryptHint")}</span></label></>}
        </div></details>

        {custom && !test?.choices && kind === "mssql" && <p>{t("reading.customNow", { table: custom.table })} <button type="button" className="btn link" onClick={() => setCustom(null)}>{t("reading.customForget")}</button></p>}
        {test?.choices && <fieldset className="radio-list"><legend>{t("reading.chooseTable")}</legend>
          <p className="muted small">{t("reading.chooseTableHelp")}</p>
          <div className="field"><label htmlFor="ct">{t("upload.table")}</label><select id="ct" value={custom?.table ?? ""} onChange={(e) => setCustom({ table: e.target.value, enrolled: "", at: "" })}>
            <option value="" disabled>{t("reading.choose")}</option>{test.choices.map((c) => <option key={c.table}>{c.table}</option>)}</select></div>
          {custom?.table && (["enrolled", "at", "machine", "id"] as const).map((k) => <div className="field" key={k}><label htmlFor={`c-${k}`}>{t(`reading.col_${k}`)}</label>
            <select id={`c-${k}`} value={custom[k] ?? ""} onChange={(e) => setCustom({ ...custom, [k]: e.target.value })}><option value="">{k === "enrolled" || k === "at" ? t("upload.chooseColumn") : t("reading.notThere")}</option>{cols.map((c) => <option key={c}>{c}</option>)}</select></div>)}
        </fieldset>}

        {!invalid.length && <ErrorNotice error={error} />}
        {error instanceof ApiError && error.code === "mapping_needed" && <p><Link to="/machines/upload">{t("machines.upload")}</Link></p>}
        {saved && <Notice kind="success">{saved}</Notice>}
        {busy && <p className="muted" role="status">{t("reading.testing")}</p>}
        {test && !test.choices && <div className={`notice ${test.ready ? "success" : ""}`} role="status">
          {test.files === 0 ? <p>{t(kind === "folder" ? "reading.testEmptyFolder" : "errors.no_matching_file")}</p> : <>
            <p>{t(test.days ? "reading.testDatabase" : "reading.testFile", { n: num(test.punches ?? 0, loc), people: num(test.employees ?? 0, loc), machines: num(test.machines ?? 0, loc), file: test.newest ?? "" })}</p>
            {test.last && <p>{t("reading.testLast", { when: wallClock(test.last, loc) })}</p>}</>}
          {test.profile && !test.verified && <p>{t("reading.notVerified")}</p>}
          {test.canWrite && <p><strong>{t("reading.canWrite")}</strong></p>}
        </div>}
        <div className="actions">
          {test?.ready && !r?.enabled ? <button type="button" className="btn" disabled={busy} onClick={() => void save(true, false)}>{t("reading.start")}</button> : null}
          <button className={test?.ready && !r?.enabled ? "btn quiet" : "btn"} type="submit" disabled={busy || !name.trim()}>{t("reading.saveTest")}</button>
          {r?.enabled && <button type="button" className="btn quiet" disabled={busy} onClick={() => void save(false, false)}>{t("reading.stop")}</button>}
          {r && r.kind && r.kind !== "manual" && !r.enabled && <button type="button" className="btn quiet" disabled={busy} onClick={byHand}>{t("reading.onlyByHand")}</button>}
        </div>
      </form>
    </section>
  );
}

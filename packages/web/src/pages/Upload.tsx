import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { api, ApiError, pickerTypes, uploadAttendance, type ImportResult, type Inspect, type InspectResponse, type MachineChoice, type MachineRow, type Mapping, type Preview, type SourceRow } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice, Field, Notice } from "../components/ui";
import { day, num, wallClock } from "../format";

type Step = "choose" | "columns" | "check" | "done";
type Tabular = Extract<Inspect, { profile: null }>;
type RangePreset = "all" | "today" | "this_week" | "last_week" | "this_month" | "last_month" | "pay_period" | "custom";
const PRESETS: RangePreset[] = ["all", "today", "this_week", "last_week", "this_month", "last_month", "pay_period", "custom"];
const ACCEPT = ".csv,.txt,.dat,.xlsx,.xlsm,.mdb,.accdb,.sql";

/** Upload file: choose file, match columns, check (50 sample rows), import, open the report. */
export function Upload() {
  const { t } = useI18n();
  const { simple } = useAuth();
  const [step, setStep] = useState<Step>("choose");
  const [sourceId, setSourceId] = useState("");
  const [uploadId, setUploadId] = useState("");
  const [fileName, setFileName] = useState("");
  const [inspect, setInspect] = useState<Inspect | null>(null);
  const [password, setPassword] = useState("");
  const [mapping, setMapping] = useState<Mapping | null>(null);
  const [container, setContainer] = useState<string | undefined>(undefined);
  const [result, setResult] = useState<ImportResult | null>(null);

  const tabular = inspect && inspect.profile === null ? inspect : null;
  const order: Step[] = tabular ? ["choose", "columns", "check", "done"] : ["choose", "check", "done"];
  const stepNo = order.indexOf(step) + 1;

  const reset = () => {
    if (uploadId && step !== "done") void api("DELETE", `/uploads/${uploadId}`).catch(() => {});
    setStep("choose"); setUploadId(""); setInspect(null); setMapping(null); setPassword(""); setContainer(undefined); setResult(null);
  };

  return (
    <section>
      <p className="steps">{t("upload.stepOf", { n: stepNo, total: order.length })}.{!simple && <> <Link to="/machines">{t("upload.backToMachines")}</Link></>}</p>
      {step === "choose" && (
        <Choose onReady={(r, src, name, pw) => {
          setSourceId(src); setUploadId(r.upload.id); setFileName(name); setInspect(r.inspect); setPassword(pw);
          if (r.inspect?.profile === null) { setMapping(r.inspect.suggested); setContainer(r.inspect.container ?? undefined); setStep("columns"); }
          else setStep("check");
        }} />
      )}
      {step === "columns" && tabular && mapping && (
        <Columns inspect={tabular} mapping={mapping} onMapping={setMapping} container={container}
          onReinspect={async (body) => {
            const r = await api<InspectResponse>("POST", `/uploads/${uploadId}/inspect`, { sourceId, password: password || undefined, ...body });
            if (r.problem) throw new ApiError(r.problem.code, 422, r.problem.details);
            if (r.inspect?.profile === null) { setInspect(r.inspect); setMapping(r.inspect.suggested); setContainer(r.inspect.container ?? undefined); }
          }}
          onBack={reset} onNext={() => setStep("check")} />
      )}
      {step === "check" && inspect && (
        <Check uploadId={uploadId} sourceId={sourceId} fileName={fileName} inspect={inspect} password={password}
          mapping={tabular ? mapping : null} container={tabular ? container : undefined}
          onBack={() => (tabular ? setStep("columns") : reset())}
          onDone={(r) => { setResult(r); setStep("done"); }} />
      )}
      {step === "done" && result && <Done result={result} onAnother={reset} />}
    </section>
  );
}

/* ---------------- 1. Choose file ---------------- */

function Choose({ onReady }: { onReady: (r: InspectResponse, sourceId: string, fileName: string, password: string) => void }) {
  const { t, lang } = useI18n();
  const [sources, setSources] = useState<SourceRow[] | null>(null);
  const [sourceId, setSourceId] = useState<string>("new");
  const [newName, setNewName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<{ r: InspectResponse; sourceId: string } | null>(null);
  const [password, setPassword] = useState("");

  useEffect(() => {
    api<{ sources: SourceRow[] }>("GET", "/sources").then((r) => {
      setSources(r.sources);
      if (r.sources.length) setSourceId(r.sources[0]!.id);
    }).catch(setError);
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const p: Record<string, string> = {};
    if (sourceId === "new" && !newName.trim()) p.source = t("errors.required");
    if (!file) p.file = t("upload.chooseFileFirst");
    setProblems(p);
    if (Object.keys(p).length || !file) return;
    try {
      let src = sourceId;
      if (src === "new") {
        src = (await api<{ source: SourceRow }>("POST", "/sources", { name: newName.trim() })).source.id;
        setSources((s) => [...(s ?? []), { id: src, name: newName.trim(), no: 0, machines: 0, unlinked: 0, lastImport: null }]);
        setSourceId(src);
      }
      setProgress(0);
      const r = await uploadAttendance<InspectResponse>(src, file, setProgress);
      setProgress(null);
      if (r.problem) {
        if (r.problem.code === "password_needed" || r.problem.code === "password_wrong") { setPending({ r, sourceId: src }); return; }
        void api("DELETE", `/uploads/${r.upload.id}`).catch(() => {});
        throw new ApiError(r.problem.code, 422, r.problem.details);
      }
      onReady(r, src, file.name, "");
    } catch (err) {
      setProgress(null);
      if (err instanceof ApiError && err.code === "source_name_taken") setProblems({ source: t("errors.source_name_taken") });
      else setError(err);
    }
  }

  async function openWithPassword(e: FormEvent) {
    e.preventDefault();
    if (!pending) return;
    setError(null);
    try {
      const r = await api<InspectResponse>("POST", `/uploads/${pending.r.upload.id}/inspect`, { sourceId: pending.sourceId, password });
      if (r.problem) throw new ApiError(r.problem.code, 422, r.problem.details);
      onReady(r, pending.sourceId, file?.name ?? "", password);
    } catch (err) { setError(err); }
  }

  if (pending) {
    return (
      <form className="form" onSubmit={openWithPassword} noValidate>
        <h1 className="lead">{t("upload.passwordLead")}</h1>
        <p className="lead-help">{t("upload.passwordHelp")}</p>
        <Field label={t("upload.password")} type="password" autoComplete="off" value={password} autoFocus
          onChange={(e) => setPassword(e.target.value)} />
        <ErrorNotice error={error} />
        <div className="actions">
          <button className="btn" type="submit" disabled={!password}>{t("upload.openFile")}</button>
          <button className="btn quiet" type="button" onClick={() => { void api("DELETE", `/uploads/${pending.r.upload.id}`).catch(() => {}); setPending(null); setPassword(""); }}>{t("common.cancel")}</button>
        </div>
      </form>
    );
  }

  return (
    <form className="form" onSubmit={submit} noValidate>
      <div>
        <h1 className="lead">{t("upload.chooseLead")}</h1>
        <p className="lead-help">{t("upload.chooseHelp")}</p>
      </div>
      <fieldset className="radio-list" data-invalid={problems.source ? "true" : undefined}>
        <legend>{t("upload.whichSystem")}</legend>
        {sources?.map((s) => (
          <label className="radio" key={s.id}>
            <input type="radio" name="source" checked={sourceId === s.id} onChange={() => setSourceId(s.id)} />
            <span>{s.name}</span>
            <span className="hint">{s.lastImport ? t("upload.lastImported", { when: new Date(s.lastImport).toLocaleDateString(LOCALE[lang], { dateStyle: "medium" }) }) : t("upload.neverImported")}</span>
          </label>
        ))}
        <label className="radio">
          <input type="radio" name="source" checked={sourceId === "new"} onChange={() => setSourceId("new")} />
          <span>{t("upload.newSystem")}</span>
          <span className="hint">{t("upload.newSystemHelp")}</span>
        </label>
      </fieldset>
      {sourceId === "new" && (
        <Field label={t("upload.systemName")} hint={t("upload.systemNameHint")} value={newName} maxLength={80}
          onChange={(e) => setNewName(e.target.value)} problem={problems.source} />
      )}
      <div className="field" data-invalid={problems.file ? "true" : undefined}>
        <label htmlFor="upload-file">{t("upload.file")}</label>
        <span className="hint" id="upload-file-hint">{t("upload.fileHint")}</span>
        <input id="upload-file" type="file" accept={pickerTypes(ACCEPT)} aria-describedby="upload-file-hint"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        {problems.file && <span className="problem">{problems.file}</span>}
      </div>
      {progress !== null && (
        <div className="progress" role="status">
          <progress max={1} value={progress} />
          <span className="small muted">{progress < 1 ? t("upload.uploading", { pct: Math.round(progress * 100) }) : t("upload.reading")}</span>
        </div>
      )}
      <ErrorNotice error={error} />
      <div className="actions"><button className="btn" type="submit" disabled={progress !== null}>{t("upload.next")}</button></div>
    </form>
  );
}

/* ---------------- 2. Match columns ---------------- */

const OPTIONAL = ["code", "name", "machine", "direction"] as const;

/** Defined at top level so a re-render does not replace the element (keeps keyboard focus). */
function ColumnSelect({ id, label, value, onChange, optional, problem, hint, columns }: {
  id: string; label: string; value: number | null; onChange: (v: number | null) => void; optional?: boolean; problem?: string; hint?: string; columns: string[];
}) {
  const { t } = useI18n();
  return (
    <div className="field" data-invalid={problem ? "true" : undefined}>
      <label htmlFor={id}>{label}</label>
      {hint && <span className="hint">{hint}</span>}
      <select id={id} value={value === null || value < 0 ? "" : String(value)} onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}>
        <option value="">{optional ? t("upload.notInFile") : t("upload.chooseColumn")}</option>
        {columns.map((c, i) => <option key={i} value={i}>{c}</option>)}
      </select>
      {problem && <span className="problem">{problem}</span>}
    </div>
  );
}

function Columns({ inspect, mapping, onMapping, container, onReinspect, onBack, onNext }: {
  inspect: Tabular; mapping: Mapping; onMapping: (m: Mapping) => void; container: string | undefined;
  onReinspect: (body: { container?: string; hasHeader?: boolean }) => Promise<void>; onBack: () => void; onNext: () => void;
}) {
  const { t } = useI18n();
  const [error, setError] = useState<unknown>(null);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const split = mapping.datetime === null;
  const set = (patch: Partial<Mapping>) => onMapping({ ...mapping, ...patch });
  const highlighted = new Set([mapping.enrolled, mapping.datetime, mapping.date, mapping.time].filter((x): x is number => x !== null && x >= 0));

  function next() {
    const p: Record<string, string> = {};
    if (mapping.enrolled < 0) p.enrolled = t("errors.required");
    if (!split && mapping.datetime === null) p.datetime = t("errors.required");
    if (split && mapping.date === null) p.date = t("errors.required");
    if (split && mapping.time === null) p.time = t("errors.required");
    const used = [mapping.enrolled, mapping.datetime, mapping.date, mapping.time, mapping.code, mapping.name, mapping.machine, mapping.direction].filter((x) => x !== null && x >= 0);
    if (new Set(used).size !== used.length) p.same = t("upload.sameColumnTwice");
    setProblems(p);
    if (!Object.keys(p).length) onNext();
  }

  return (
    <div>
      <h1 className="lead">{t("upload.columnsLead")}</h1>
      <p className="lead-help">{inspect.remembered ? t("upload.remembered") : t("upload.columnsHelp")}</p>

      {inspect.containers.length > 1 && (
        <div className="field" style={{ maxWidth: 440, marginTop: "var(--s5)" }}>
          <label htmlFor="container">{inspect.format === "excel" ? t("upload.sheet") : t("upload.table")}</label>
          <select id="container" value={container ?? ""} onChange={(e) => onReinspect({ container: e.target.value }).catch(setError)}>
            {inspect.containers.map((c) => <option key={c.name} value={c.name}>{t("upload.containerRows", { name: c.name, rows: c.rows })}</option>)}
          </select>
        </div>
      )}

      <div className="table-wrap sample" style={{ marginTop: "var(--s5)" }}>
        <table>
          <caption className="visually-hidden">{t("upload.sampleCaption")}</caption>
          <thead><tr>{inspect.columns.map((c, i) => <th key={i} data-chosen={highlighted.has(i) || undefined} scope="col">{c}</th>)}</tr></thead>
          <tbody>
            {inspect.sample.slice(0, 8).map((r, i) => (
              <tr key={i}>{inspect.columns.map((_, j) => <td key={j} data-chosen={highlighted.has(j) || undefined}>{r[j] ?? ""}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
      {inspect.format !== "access" && (
        <label className="check" style={{ marginTop: "var(--s3)" }}>
          <input type="checkbox" checked={inspect.hasHeader} onChange={(e) => onReinspect({ container, hasHeader: e.target.checked }).catch(setError)} />
          <span>{t("upload.firstRowNames")}</span>
        </label>
      )}

      <div className="form" style={{ marginTop: "var(--s6)" }}>
        <ColumnSelect columns={inspect.columns} id="m-enrolled" label={t("upload.fEnrolled")} hint={t("upload.fEnrolledHint")} value={mapping.enrolled} onChange={(v) => set({ enrolled: v ?? -1 })} problem={problems.enrolled} />
        <fieldset className="radio-list">
          <legend>{t("upload.whereTime")}</legend>
          <label className="check"><input type="radio" name="dt" checked={!split} onChange={() => set({ datetime: mapping.date ?? 0, date: null, time: null })} /><span>{t("upload.oneColumn")}</span></label>
          <label className="check"><input type="radio" name="dt" checked={split} onChange={() => set({ date: mapping.datetime, datetime: null, time: null })} /><span>{t("upload.twoColumns")}</span></label>
        </fieldset>
        {!split && <ColumnSelect columns={inspect.columns} id="m-dt" label={t("upload.fDatetime")} value={mapping.datetime} onChange={(v) => set({ datetime: v })} problem={problems.datetime} />}
        {split && <>
          <ColumnSelect columns={inspect.columns} id="m-date" label={t("upload.fDate")} value={mapping.date} onChange={(v) => set({ date: v })} problem={problems.date} />
          <ColumnSelect columns={inspect.columns} id="m-time" label={t("upload.fTime")} value={mapping.time} onChange={(v) => set({ time: v })} problem={problems.time} />
        </>}
        <div className="field">
          <label htmlFor="m-order">{t("upload.dateOrder")}</label>
          <span className="hint">{t("upload.dateOrderHint")}</span>
          <select id="m-order" value={mapping.dateOrder} onChange={(e) => set({ dateOrder: e.target.value as Mapping["dateOrder"] })}>
            <option value="DMY">{t("upload.dmy")}</option>
            <option value="MDY">{t("upload.mdy")}</option>
            <option value="YMD">{t("upload.ymd")}</option>
          </select>
        </div>
        <details className="more">
          <summary>{t("upload.moreColumns")}</summary>
          <div className="form" style={{ marginTop: "var(--s4)" }}>
            {OPTIONAL.map((k) => <ColumnSelect columns={inspect.columns} key={k} id={`m-${k}`} label={t(`upload.f_${k}`)} optional value={mapping[k]} onChange={(v) => set({ [k]: v } as Partial<Mapping>)} />)}
          </div>
        </details>
        {problems.same && <p className="problem" role="alert">{problems.same}</p>}
        <ErrorNotice error={error} />
        <div className="actions">
          <button className="btn" type="button" onClick={next}>{t("upload.next")}</button>
          <button className="btn quiet" type="button" onClick={onBack}>{t("upload.startAgain")}</button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- 3. Check and import ---------------- */

function Check({ uploadId, sourceId, fileName, inspect, password, mapping, container, onBack, onDone }: {
  uploadId: string; sourceId: string; fileName: string; inspect: Inspect; password: string; mapping: Mapping | null; container: string | undefined;
  onBack: () => void; onDone: (r: ImportResult) => void;
}) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [preset, setPreset] = useState<RangePreset>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [choices, setChoices] = useState<Record<string, MachineChoice>>({});
  const [newNames, setNewNames] = useState<Record<string, string>>({});
  const [machines, setMachines] = useState<MachineRow[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<"preview" | "import" | null>(null);

  const body = useMemo(() => ({
    sourceId, password: password || undefined, mapping: mapping ?? undefined, container,
    machines: choices, range: preset === "custom" ? { preset, from, to } : { preset },
  }), [sourceId, password, mapping, container, choices, preset, from, to]);

  useEffect(() => { api<{ machines: MachineRow[] }>("GET", "/machines").then((r) => setMachines(r.machines.filter((m) => m.sourceId === sourceId))).catch(() => {}); }, [sourceId]);
  useEffect(() => {
    if (preset === "custom" && (!from || !to)) return;
    let live = true;
    setBusy("preview"); setError(null);
    api<Preview>("POST", `/uploads/${uploadId}/preview`, body)
      .then((p) => { if (live) setPreview(p); })
      .catch((e) => { if (live) { setError(e); setPreview(null); } })
      .finally(() => { if (live) setBusy(null); });
    return () => { live = false; };
  }, [uploadId, body, preset, from, to]);

  async function doImport() {
    setBusy("import"); setError(null);
    try { onDone(await api<ImportResult>("POST", `/uploads/${uploadId}/import`, body)); }
    catch (e) { setError(e); setBusy(null); }
  }

  // A file with no machine column may come from any machine: always ask, with the machine used last time chosen.
  useEffect(() => {
    const whole = preview?.machines.find((m) => m.key === "" && m.resolution.kind === "linked");
    if (whole && !("" in choices) && whole.resolution.kind === "linked") setChoices((x) => ({ ...x, "": { machineId: whole.resolution.machineId! } }));
  }, [preview]);
  const needed = preview?.machines.filter((m) => m.resolution.kind === "needed" || m.key in choices) ?? [];
  const p = preview;
  return (
    <div>
      <h1 className="lead">
        {!p ? t("upload.checking")
          : p.counts.inRange === 0 ? t("upload.nothingInRange")
          : p.counts.new === 0 ? t("upload.allAlreadyIn", { n: num(p.counts.inRange, loc) })
          : t("upload.willAdd", { n: num(p.counts.new, loc) })}
      </h1>
      <p className="lead-help">
        {inspect.profile ? t(`upload.profile_${inspect.profile}`, { file: fileName }) : t("upload.fileIs", { file: fileName })}
        {p?.file.first && <> {t("upload.fileCovers", { from: day(p.file.first, loc), to: day(p.file.last, loc) })}</>}
      </p>

      <div className="form" style={{ marginTop: "var(--s6)" }}>
        <div className="field">
          <label htmlFor="range">{t("upload.dates")}</label>
          <select id="range" value={preset} onChange={(e) => setPreset(e.target.value as RangePreset)}>
            {PRESETS.map((x) => <option key={x} value={x}>{t(`range.${x}`)}</option>)}
          </select>
        </div>
        {preset === "custom" && (
          <div className="row2">
            <Field label={t("range.from")} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            <Field label={t("range.to")} type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
        )}
      </div>

      {p && p.range && (p.coverage.none || p.coverage.startsBefore || p.coverage.endsAfter) && (
        <div className="notice warn" role="status" style={{ marginTop: "var(--s5)" }}>
          {p.coverage.none ? t("upload.coverNone", { from: day(p.file.first, loc), to: day(p.file.last, loc) })
            : t("upload.coverPart", { from: day(p.file.first, loc), to: day(p.file.last, loc) })}
        </div>
      )}

      {needed.length > 0 && (
        <div className="section">
          <h2>{t("upload.whichMachine")}</h2>
          <p className="muted small" style={{ marginBottom: "var(--s4)" }}>{t("upload.whichMachineHelp")}</p>
          {needed.map((m) => {
            const c = choices[m.key];
            const value = !c ? "" : "machineId" in c ? c.machineId : "ignore" in c ? "ignore" : "new";
            return (
              <div className="machine-choice" key={m.key}>
                <div><strong>{m.key ? (m.name ?? m.key) : t("upload.wholeFile")}</strong>
                  <span className="sub">{t("upload.machinePunches", { n: num(m.punches, loc), from: day(m.first, loc), to: day(m.last, loc) })}</span></div>
                <div className="form">
                  <select aria-label={t("upload.whichMachine")} value={value} onChange={(e) => {
                    const v = e.target.value;
                    setChoices((x) => {
                      const n = { ...x };
                      if (v === "") delete n[m.key];
                      else if (v === "new") n[m.key] = { newName: newNames[m.key] || m.name || t("upload.defaultMachineName") };
                      else if (v === "ignore") n[m.key] = { ignore: true };
                      else n[m.key] = { machineId: v };
                      return n;
                    });
                  }}>
                    <option value="">{t("upload.chooseMachine")}</option>
                    {machines.map((x) => <option key={x.id} value={x.id}>{x.name}{x.serial ? ` (${x.serial})` : ""}</option>)}
                    <option value="new">{t("upload.newMachine")}</option>
                    <option value="ignore">{t("upload.ignoreMachine")}</option>
                  </select>
                  {c && "newName" in c && (
                    <Field label={t("upload.machineName")} value={newNames[m.key] ?? c.newName} maxLength={80}
                      onChange={(e) => setNewNames((n) => ({ ...n, [m.key]: e.target.value }))}
                      onBlur={() => { const name = (newNames[m.key] ?? "").trim(); if (name) setChoices((x) => ({ ...x, [m.key]: { newName: name } })); }} />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {p && (
        <div className="section">
          <h2>{t("upload.whatHappens")}</h2>
          <dl className="facts">
            <div><dt>{t("upload.cNew")}</dt><dd>{num(p.counts.new, loc)}</dd></div>
            <div><dt>{t("upload.cAlready")}</dt><dd>{num(p.counts.alreadyStored, loc)}</dd></div>
            {p.counts.duplicates > 0 && <div><dt>{t("upload.cDuplicates")}</dt><dd>{num(p.counts.duplicates, loc)}</dd></div>}
            {p.counts.outside > 0 && <div><dt>{t("upload.cOutside")}</dt><dd>{num(p.counts.outside, loc)}</dd></div>}
            {p.counts.ignored > 0 && <div><dt>{t("upload.cIgnored")}</dt><dd>{num(p.counts.ignored, loc)}</dd></div>}
            {p.matching.create > 0 && <div><dt>{t("upload.cCreate")}</dt><dd>{num(p.matching.create, loc)}</dd></div>}
            {p.matching.unmatched + p.matching.ambiguous + p.matching.suggested > 0 && (
              <div><dt>{t("upload.cToMatch")}</dt><dd>{num(p.matching.unmatched + p.matching.ambiguous + p.matching.suggested, loc)}</dd></div>
            )}
            {p.file.rejectedCount > 0 && <div><dt>{t("upload.cRejected")}</dt><dd>{num(p.file.rejectedCount, loc)}</dd></div>}
          </dl>
          <p className="small muted" style={{ marginTop: "var(--s3)" }}>{t("upload.repeatsKept")}</p>
        </div>
      )}

      {p && p.resignedPunching.length > 0 && (
        <div className="notice warn" role="status" style={{ marginTop: "var(--s5)" }}>
          <p>{t("upload.resignedWarn", { n: p.resignedPunching.length })}</p>
          <ul className="plain small">
            {p.resignedPunching.slice(0, 10).map((r) => <li key={r.enrolled}>{r.name || r.code || r.enrolled}: {t("upload.resignedLine", { left: r.leftOn ? day(r.leftOn, loc) : t("upload.noLeavingDate"), last: day(r.lastPunch, loc) })}</li>)}
          </ul>
        </div>
      )}

      {p && p.file.rejectedCount > 0 && (
        <details className="more section">
          <summary>{t("upload.rejectedTitle", { n: num(p.file.rejectedCount, loc) })}</summary>
          <div className="table-wrap" style={{ marginTop: "var(--s3)" }}>
            <table>
              <thead><tr><th>{t("upload.row")}</th><th>{t("upload.problem")}</th><th>{t("upload.value")}</th></tr></thead>
              <tbody>{p.file.rejected.map((r, i) => <tr key={i}><td>{r.row}</td><td>{t(`reject.${r.reason}`)}</td><td>{r.value ?? ""}</td></tr>)}</tbody>
            </table>
          </div>
        </details>
      )}

      {p && p.sample.length > 0 && (
        <div className="section">
          <h2>{t("upload.sampleTitle", { n: p.sample.length })}</h2>
          <div className="table-wrap">
            <table className="responsive">
              <thead><tr><th>{t("punches.time")}</th><th>{t("punches.number")}</th><th>{t("punches.employee")}</th><th>{t("punches.machine")}</th></tr></thead>
              <tbody>{p.sample.map((s, i) => (
                <tr key={i}>
                  <td>{wallClock(s.at, loc, true)}</td>
                  <td data-label={t("punches.number")}>{s.enrolled}</td>
                  <td data-label={t("punches.employee")}>{s.name ?? (s.inFile ? <><span className="tag warn">{t("employees.noName")}</span>{s.code && <span className="sub">{s.code}</span>}</> : <span className="muted">{t("punches.notMatched")}</span>)}</td>
                  <td data-label={t("punches.machine")}>{s.machine ?? <span className="muted">{t("upload.chooseMachine")}</span>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </div>
      )}

      <div className="section">
        <ErrorNotice error={error} />
        <div className="actions" style={{ marginTop: "var(--s4)" }}>
          <button className="btn" type="button" onClick={doImport} disabled={!p || busy !== null || p.needsMachineChoice || p.counts.inRange === 0}>
            {busy === "import" ? t("upload.importing") : p && p.counts.new > 0 ? t("upload.importN", { n: num(p.counts.new, loc) }) : t("upload.importNothingNew")}
          </button>
          <button className="btn quiet" type="button" onClick={onBack} disabled={busy === "import"}>{t("common.back")}</button>
          {busy === "preview" && <span className="small muted" role="status">{t("upload.checking")}</span>}
          {p?.needsMachineChoice && <span className="small muted">{t("upload.chooseMachinesFirst")}</span>}
        </div>
      </div>
    </div>
  );
}

/* ---------------- 4. Done ---------------- */

function Done({ result, onAnother }: { result: ImportResult; onAnother: () => void }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const nav = useNavigate();
  const { simple } = useAuth();
  const open = (result.enrolments.unmatched ?? 0) + (result.enrolments.ambiguous ?? 0) + (result.enrolments.suggested ?? 0);
  return (
    <div>
      <h1 className="lead">{result.counts.added > 0 ? t("upload.doneAdded", { n: num(result.counts.added, loc) }) : t("upload.doneNothing")}</h1>
      <p className="lead-help">{t("upload.doneHelp", { n: num(result.counts.alreadyStored, loc), secs: result.seconds.toFixed(1) })}</p>
      <dl className="facts" style={{ marginTop: "var(--s6)" }}>
        <div><dt>{t("upload.cAdded")}</dt><dd>{num(result.counts.added, loc)}</dd></div>
        <div><dt>{t("upload.cAlready")}</dt><dd>{num(result.counts.alreadyStored, loc)}</dd></div>
        {result.employeesCreated > 0 && <div><dt>{t("upload.cCreated")}</dt><dd>{num(result.employeesCreated, loc)}</dd></div>}
        {open > 0 && <div><dt>{t("upload.cToMatch")}</dt><dd>{num(open, loc)}</dd></div>}
        {result.counts.rejected > 0 && <div><dt>{t("upload.cRejected")}</dt><dd>{num(result.counts.rejected, loc)}</dd></div>}
      </dl>
      {open > 0 && <Notice>{t(simple ? "upload.matchAdmin" : "upload.matchNext", { n: num(open, loc) })}</Notice>}
      {simple ? <div className="actions" style={{ marginTop: "var(--s6)" }}>
        <button className="btn" onClick={() => nav(`/reports?kind=daily${result.last ? `&from=${result.last.slice(0, 10)}` : ""}`)}>{t("upload.openReport")}</button>
        <Link className="btn quiet" to="/attendance/check">{t("nav.corrections")}</Link>
        <button className="btn quiet" onClick={onAnother}>{t("upload.another")}</button>
      </div> : <div className="actions" style={{ marginTop: "var(--s6)" }}>
        {open > 0
          ? <button className="btn" onClick={() => nav("/settings/employees/numbers")}>{t("upload.matchEmployees")}</button>
          : <button className="btn" onClick={() => nav(`/attendance${result.last ? `?from=${result.first?.slice(0, 10)}&to=${result.last.slice(0, 10)}` : ""}`)}>{t("upload.seePunches")}</button>}
        {open > 0 && <Link className="btn quiet" to={`/attendance${result.last ? `?from=${result.first?.slice(0, 10)}&to=${result.last.slice(0, 10)}` : ""}`}>{t("upload.seePunches")}</Link>}
        <button className="btn quiet" onClick={onAnother}>{t("upload.another")}</button>
      </div>}
    </div>
  );
}

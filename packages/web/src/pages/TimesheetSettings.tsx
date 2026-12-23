import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { api, ApiError, type Assignment, type BreakRule, type ChecklistItem, type Holiday, type LeaveType, type PayGroup, type RuleHistory, type Rules, type Shift, type SuggestedShift } from "../api";
import { useAuth } from "../auth";
import { LOCALE, hasKey, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { day, hhmm, instant, num, today } from "../format";
import { RuleExceptions, WhoFields, whoReady, whoValue, type Who } from "./RuleExceptions";

type T = (k: string, v?: Record<string, string | number>) => string;
const DOW = [1, 2, 3, 4, 5, 6, 0];
const dowName = (d: number, loc: string) => new Date(Date.UTC(2026, 10, 1 + d)).toLocaleDateString(loc, { timeZone: "UTC", weekday: "long" }); // 1 Nov 2026 is a Sunday

/* ---------------- Shifts, breaks and who works them ---------------- */

export function ShiftsSettings() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const edit = can("settings.manage");
  const [shifts, setShifts] = useState<Shift[] | null>(null);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState<Shift | "new" | null>(null);
  const [assigning, setAssigning] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [initial, setInitial] = useState<SuggestedShift | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const [s, a] = await Promise.all([api<{ shifts: Shift[] }>("GET", "/settings/shifts"), api<{ assignments: Assignment[] }>("GET", "/settings/shift-assignments")]);
      setShifts(s.shifts); setAssignments(a.assignments); setError(null);
    } catch (e) { setError(e); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const byId = new Map((shifts ?? []).map((s) => [s.id, s]));

  return (
    <div>
      <div className="page-head">
        <p className="muted" style={{ maxWidth: "62ch" }}>{shifts?.length ? t("shifts.intro") : t("shifts.empty")}</p>
        {edit && <div className="actions"><button className="btn" onClick={() => { setMessage(null); setInitial(null); setEditing("new"); }}>{t("shifts.add")}</button>
          <button className="btn quiet" onClick={() => { setMessage(null); setSuggesting(true); }}>{t("shifts.suggest")}</button></div>}
      </div>
      {message && <Notice kind="success">{message}</Notice>}
      <ErrorNotice error={error} />
      {shifts && shifts.length > 0 && (
        <div className="table-wrap">
          <table className="responsive">
            <thead><tr><th>{t("shifts.name")}</th><th>{t("shifts.time")}</th><th>{t("shifts.grace")}</th><th>{t("shifts.breaks")}</th><th><span className="visually-hidden">{t("users.edit")}</span></th></tr></thead>
            <tbody>
              {shifts.map((s) => (
                <tr key={s.id} data-disabled={!s.active}>
                  <td>{s.name}{!s.active && <span className="sub">{t("shifts.notInUse")}</span>}</td>
                  <td data-label={t("shifts.time")}>{t("shifts.fromTo", { start: s.start, end: s.end })}{s.crossesMidnight && <span className="sub">{t("shifts.crosses")}</span>}
                    <span className="sub">{t("shifts.fullHalf", { full: hhmm(s.fullDayMinutes), half: hhmm(s.halfDayMinutes) })}</span></td>
                  <td data-label={t("shifts.grace")}>{t("shifts.graceText", { late: s.graceLateMinutes, early: s.graceEarlyMinutes })}</td>
                  <td data-label={t("shifts.breaks")}>{s.breaks.length ? s.breaks.map((b, i) => <span key={i} className="sub" style={{ color: "inherit" }}>{breakText(b, t)}</span>) : <span className="muted">{t("shifts.noBreaks")}</span>}</td>
                  <td>{edit && <button className="btn quiet" onClick={() => { setMessage(null); setEditing(s); }}>{t("users.edit")}</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {shifts && shifts.length > 0 && (
        <div className="section">
          <div className="page-head" style={{ marginBottom: "var(--s4)" }}>
            <div><h2>{t("assign.title")}</h2><p className="muted small" style={{ maxWidth: "62ch" }}>{t("assign.help")}</p></div>
            {edit && <button className="btn quiet" onClick={() => setAssigning(true)}>{t("assign.add")}</button>}
          </div>
          {assignments.length === 0 ? <Notice>{t("assign.none")}</Notice> : (
            <ul className="history">
              {assignments.map((a) => (
                <li key={a.id}>
                  <span><strong>{a.scope === "company" ? t("assign.everyone") : a.scope === "employee" ? a.employeeLabel ?? a.scopeValue : t(`assign.scope_${a.scope}`, { name: a.scopeValue })}</strong>
                    {": "}{t(`assign.kind_${a.kind}`, { shifts: a.shiftIds.map((i) => byId.get(i)?.name ?? "?").join(", ") })}</span>
                  <span className="sub">{a.effectiveTo ? t("assign.fromTo", { from: day(a.effectiveFrom, loc), to: day(a.effectiveTo, loc) }) : t("assign.from", { from: day(a.effectiveFrom, loc) })}</span>
                  {edit && !a.effectiveTo && <EndAssignment id={a.id} onDone={load} />}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {suggesting && <SuggestShifts onClose={() => setSuggesting(false)} onUse={(s) => { setSuggesting(false); setInitial(s); setEditing("new"); }} />}
      {editing && <ShiftForm shift={editing === "new" ? null : editing} initial={initial} onClose={() => setEditing(null)} onSaved={(m) => { setEditing(null); setMessage(m); void load(); }} />}
      {assigning && shifts && <AssignForm shifts={shifts.filter((s) => s.active)} onClose={() => setAssigning(false)} onSaved={(m) => { setAssigning(false); setMessage(m); void load(); }} />}
    </div>
  );
}

function breakText(b: BreakRule, t: T): string {
  const when = b.kind === "fixed" ? t("breaks.fixedText", { start: b.start ?? "", end: b.end ?? "" }) : t("breaks.allowanceText", { n: b.minutes ?? 0 });
  const how = b.mode === "auto" ? t("breaks.autoText", { hours: hhmm(b.afterMinutes ?? 0) }) : t("breaks.measuredText");
  return `${b.name}: ${when}, ${b.paid ? t("breaks.paid") : t("breaks.unpaid")}, ${how}`;
}

const NEW_BREAK: BreakRule = { name: "Lunch", kind: "fixed", start: "13:00", end: "13:30", minutes: 30, paid: false, mode: "auto", afterMinutes: 300, graceMinutes: 5, extra: "deduct" };
const toMin = (hm: string) => { const [h, m] = hm.split(":").map(Number); return (h ?? 0) * 60 + (m ?? 0); };
const toHm = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;

/** A length of time as hours:minutes (8:00, 8:30 or just 8). Not a clock time, so never "8:00 am". */
function Length({ value, onChange, ...rest }: { label: string; hint?: string; disabled?: boolean; value: string; onChange: (hm: string) => void }) {
  const show = (v: string) => v.replace(/^0(\d)/, "$1");
  const [text, setText] = useState(show(value));
  return <Field {...rest} value={text} required maxLength={5} pattern="([01]?[0-9]|2[0-3])(:[0-5][0-9])?" placeholder="8:00" onBlur={() => setText(show(value))}
    onChange={(e) => { const v = e.target.value.trim(); setText(v); const m = /^([01]?\d|2[0-3])(?::([0-5]\d))?$/.exec(v); if (m) onChange(`${m[1]!.padStart(2, "0")}:${m[2] ?? "00"}`); }} />;
}

/** Shift times read from the punches. Nothing is saved until the Admin checks one and saves it. */
function SuggestShifts({ onClose, onUse }: { onClose: () => void; onUse: (s: SuggestedShift) => void }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [list, setList] = useState<SuggestedShift[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { api<{ suggestions: SuggestedShift[] }>("GET", "/settings/shifts/suggested").then((r) => setList(r.suggestions)).catch(setError); }, []);
  return (
    <Dialog open onClose={onClose} title={t("shifts.suggestTitle")}>
      <p className="muted">{t("shifts.suggestHelp")}</p>
      <ErrorNotice error={error} />
      {!list && !error && <p className="muted" role="status">{t("app.loading")}</p>}
      {list?.length === 0 && <Notice>{t("shifts.suggestNone")}</Notice>}
      {!!list?.length && <ul className="history">{list.map((s) => (
        <li key={s.start + s.end}>
          <strong>{t("shifts.fromTo", { start: s.start, end: s.end })}</strong>
          <span className="sub">{t("shifts.suggestSeen", { n: num(s.people, loc), percent: Math.round(s.share * 100) })}</span>
          {s.exists ? <span className="sub">{t("shifts.suggestExists")}</span> : <button className="btn quiet" onClick={() => onUse(s)}>{t("shifts.suggestUse")}</button>}
        </li>
      ))}</ul>}
      <div className="actions" style={{ marginTop: "var(--s4)" }}><button className="btn quiet" onClick={onClose}>{t("common.close")}</button></div>
    </Dialog>
  );
}

function ShiftForm({ shift, initial, onClose, onSaved }: { shift: Shift | null; initial: SuggestedShift | null; onClose: () => void; onSaved: (m: string) => void }) {
  const { t } = useI18n();
  const from = shift ? null : initial, length = from ? toMin(from.end) - toMin(from.start) + (from.crossesMidnight ? 1440 : 0) : 540, whole = Math.min(480, length);
  const [f, setF] = useState(() => ({
    name: shift?.name ?? "", start: shift?.start ?? from?.start ?? "09:00", end: shift?.end ?? from?.end ?? "18:00", graceLate: String(shift?.graceLateMinutes ?? 10), graceEarly: String(shift?.graceEarlyMinutes ?? 10),
    full: toHm(shift?.fullDayMinutes ?? whole), half: toHm(shift?.halfDayMinutes ?? Math.floor(whole / 2)), early: toHm(shift?.earlyWindowMinutes ?? 180), late: toHm(shift?.lateWindowMinutes ?? 240),
    active: shift?.active ?? true,
  }));
  const [breaks, setBreaks] = useState<BreakRule[]>(shift?.breaks ?? []);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const crosses = toMin(f.end) <= toMin(f.start);
  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    const body = { name: f.name.trim(), start: f.start, end: f.end, crossesMidnight: crosses, graceLateMinutes: Number(f.graceLate), graceEarlyMinutes: Number(f.graceEarly),
      fullDayMinutes: toMin(f.full), halfDayMinutes: toMin(f.half), earlyWindowMinutes: toMin(f.early), lateWindowMinutes: toMin(f.late),
      breaks: breaks.map((b) => ({ ...b, id: undefined, start: b.kind === "fixed" ? b.start : null, end: b.kind === "fixed" ? b.end : null,
        minutes: b.kind === "allowance" ? b.minutes : null, afterMinutes: b.mode === "auto" ? b.afterMinutes : null })),
      ...(shift ? { active: f.active } : {}) };
    try {
      if (shift) await api("PUT", `/settings/shifts/${shift.id}`, body); else await api("POST", "/settings/shifts", body);
      onSaved(t(shift ? "shifts.saved" : "shifts.added", { name: body.name }));
    } catch (x) { setError(x); } finally { setBusy(false); }
  }
  const nameTaken = error instanceof ApiError && error.code === "name_taken";
  return (
    <Dialog open onClose={onClose} title={shift ? t("shifts.editTitle", { name: shift.name }) : t("shifts.add")}>
      <form className="form" onSubmit={save} noValidate>
        <Field label={t("shifts.name")} value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} problem={nameTaken ? t("errors.name_taken") : null} />
        <div className="row2">
          <Field label={t("shifts.start")} type="time" value={f.start} onChange={(e) => setF({ ...f, start: e.target.value })} />
          <Field label={t("shifts.end")} type="time" value={f.end} onChange={(e) => setF({ ...f, end: e.target.value })} />
        </div>
        {crosses && <p className="muted small">{t("shifts.crossesNote")}</p>}
        <div className="row2">
          <Field label={t("shifts.graceLate")} hint={t("shifts.minutesHint")} type="number" min={0} max={240} value={f.graceLate} onChange={(e) => setF({ ...f, graceLate: e.target.value })} />
          <Field label={t("shifts.graceEarly")} hint={t("shifts.minutesHint")} type="number" min={0} max={240} value={f.graceEarly} onChange={(e) => setF({ ...f, graceEarly: e.target.value })} />
        </div>
        <div className="row2">
          <Length label={t("shifts.fullDay")} hint={t("shifts.hoursHint")} value={f.full} onChange={(v) => setF({ ...f, full: v })} />
          <Length label={t("shifts.halfDay")} hint={t("shifts.hoursHint")} value={f.half} onChange={(v) => setF({ ...f, half: v })} />
        </div>
        <details className="more">
          <summary>{t("shifts.windows")}</summary>
          <p className="muted small" style={{ margin: "var(--s2) 0 var(--s3)" }}>{t("shifts.windowsHelp")}</p>
          <div className="row2">
            <Length label={t("shifts.earlyWindow")} value={f.early} onChange={(v) => setF({ ...f, early: v })} />
            <Length label={t("shifts.lateWindow")} value={f.late} onChange={(v) => setF({ ...f, late: v })} />
          </div>
        </details>

        <fieldset className="radio-list">
          <legend>{t("shifts.breaks")}</legend>
          {breaks.length === 0 && <p className="muted small">{t("shifts.noBreaks")}</p>}
          {breaks.map((b, i) => <BreakEditor key={i} b={b} onChange={(nb) => setBreaks(breaks.map((x, j) => (j === i ? nb : x)))} onRemove={() => setBreaks(breaks.filter((_, j) => j !== i))} />)}
          {breaks.length < 10 && <div><button type="button" className="btn quiet" onClick={() => setBreaks([...breaks, { ...NEW_BREAK, name: breaks.length ? t("breaks.defaultName2") : t("breaks.defaultName") }])}>{t("breaks.add")}</button></div>}
        </fieldset>
        {shift && <label className="check"><input type="checkbox" checked={!f.active} onChange={(e) => setF({ ...f, active: !e.target.checked })} /><span>{t("shifts.stopUsing")}</span><span className="hint">{t("shifts.stopUsingHint")}</span></label>}
        <ErrorNotice error={nameTaken ? null : error} />
        <div className="actions"><button className="btn" type="submit" disabled={busy || !f.name.trim()}>{t("common.save")}</button>
          <button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button></div>
      </form>
    </Dialog>
  );
}

function BreakEditor({ b, onChange, onRemove }: { b: BreakRule; onChange: (b: BreakRule) => void; onRemove: () => void }) {
  const { t } = useI18n();
  const set = (p: Partial<BreakRule>) => onChange({ ...b, ...p });
  return (
    <div className="break-card">
      <div className="row2">
        <Field label={t("breaks.name")} value={b.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} />
        <div className="field"><label>{t("breaks.kind")}</label>
          <select value={b.kind} onChange={(e) => set({ kind: e.target.value as BreakRule["kind"] })}>
            <option value="fixed">{t("breaks.kind_fixed")}</option><option value="allowance">{t("breaks.kind_allowance")}</option>
          </select></div>
      </div>
      {b.kind === "fixed" ? (
        <div className="row2">
          <Field label={t("breaks.from")} type="time" value={b.start ?? ""} onChange={(e) => set({ start: e.target.value })} />
          <Field label={t("breaks.to")} type="time" value={b.end ?? ""} onChange={(e) => set({ end: e.target.value })} />
        </div>
      ) : <Field label={t("breaks.minutes")} type="number" min={1} max={480} value={String(b.minutes ?? 30)} onChange={(e) => set({ minutes: Number(e.target.value) })} />}
      <div className="row2">
        <div className="field"><label>{t("breaks.how")}</label>
          <select value={b.mode} onChange={(e) => set({ mode: e.target.value as BreakRule["mode"] })}>
            <option value="auto">{t("breaks.mode_auto")}</option><option value="measured">{t("breaks.mode_measured")}</option>
          </select></div>
        <div className="field"><label>{t("breaks.pay")}</label>
          <select value={b.paid ? "paid" : "unpaid"} onChange={(e) => set({ paid: e.target.value === "paid" })}>
            <option value="unpaid">{t("breaks.unpaid")}</option><option value="paid">{t("breaks.paid")}</option>
          </select></div>
      </div>
      {b.mode === "auto"
        ? <Length label={t("breaks.after")} hint={t("breaks.afterHint")} value={toHm(b.afterMinutes ?? 300)} onChange={(v) => set({ afterMinutes: toMin(v) })} />
        : (
          <>
            <p className="muted small">{t("breaks.measuredNote")}</p>
            <div className="row2">
              <Field label={t("breaks.grace")} hint={t("shifts.minutesHint")} type="number" min={0} max={120} value={String(b.graceMinutes)} onChange={(e) => set({ graceMinutes: Number(e.target.value) })} />
              <div className="field"><label>{t("breaks.extra")}</label>
                <select value={b.extra} onChange={(e) => set({ extra: e.target.value as BreakRule["extra"] })}>
                  {(["deduct", "ignore", "exception"] as const).map((x) => <option key={x} value={x}>{t(`breaks.extra_${x}`)}</option>)}
                </select></div>
            </div>
          </>
        )}
      <div><button type="button" className="btn link" onClick={onRemove}>{t("breaks.remove")}</button></div>
    </div>
  );
}

function AssignForm({ shifts, onClose, onSaved }: { shifts: Shift[]; onClose: () => void; onSaved: (m: string) => void }) {
  const { t } = useI18n();
  const [who, setWho] = useState<Who>({ scope: "company", value: "", employee: null });
  const [kind, setKind] = useState<Assignment["kind"]>("fixed");
  const [picked, setPicked] = useState<string[]>(shifts[0] ? [shifts[0].id] : []);
  const [from, setFrom] = useState(today());
  const [rotationStart, setRotationStart] = useState(today());
  const [error, setError] = useState<unknown>(null);
  const toggle = (id: string) => setPicked((p) => (kind === "fixed" ? [id] : p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const need = kind === "fixed" ? 1 : kind === "double" ? 2 : 2;
  const ok = (kind === "fixed" ? picked.length === 1 : kind === "double" ? picked.length === 2 : picked.length >= 2) && whoReady(who);
  return (
    <Dialog open onClose={onClose} title={t("assign.add")}>
      <form className="form" onSubmit={async (e) => {
        e.preventDefault(); setError(null);
        try {
          await api("POST", "/settings/shift-assignments", { scope: who.scope, scopeValue: whoValue(who),
            kind, shiftIds: picked, effectiveFrom: from, rotationStart: kind === "rotation" ? rotationStart : null });
          onSaved(t("assign.saved"));
        } catch (x) { setError(x); }
      }}>
        <WhoFields who={who} setWho={setWho} scopes={["company", "department", "site", "employee"]} />
        <div className="field"><label htmlFor="ak">{t("assign.kind")}</label>
          <select id="ak" value={kind} onChange={(e) => { const k = e.target.value as Assignment["kind"]; setKind(k); if (k === "fixed") setPicked((p) => p.slice(0, 1)); }}>
            {(["fixed", "double", "rotation", "auto"] as const).map((k) => <option key={k} value={k}>{t(`assign.kindName_${k}`)}</option>)}
          </select>
          <span className="hint">{t(`assign.kindHint_${kind}`)}</span></div>
        <fieldset className="radio-list"><legend>{t(kind === "fixed" ? "assign.whichShift" : "assign.whichShifts", { n: need })}</legend>
          {shifts.map((s) => (
            <label className="radio" key={s.id}><input type={kind === "fixed" ? "radio" : "checkbox"} name="shift" checked={picked.includes(s.id)} onChange={() => toggle(s.id)} />
              <span>{s.name}<span className="hint" style={{ display: "block" }}>{t("shifts.fromTo", { start: s.start, end: s.end })}</span></span></label>
          ))}
        </fieldset>
        {kind === "rotation" && <Field label={t("assign.rotationStart")} hint={t("assign.rotationStartHint")} type="date" value={rotationStart} onChange={(e) => setRotationStart(e.target.value)} />}
        <Field label={t("assign.effectiveFrom")} hint={t("assign.effectiveFromHint")} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <ErrorNotice error={error} />
        <div className="actions"><button className="btn" type="submit" disabled={!ok}>{t("assign.save")}</button>
          <button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button></div>
      </form>
    </Dialog>
  );
}

function EndAssignment({ id, onDone }: { id: string; onDone: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [last, setLast] = useState(today());
  const [error, setError] = useState<unknown>(null);
  if (!open) return <button className="btn link small" onClick={() => setOpen(true)}>{t("assign.end")}</button>;
  return (
    <form className="inline-form" onSubmit={async (e) => { e.preventDefault(); try { await api("POST", `/settings/shift-assignments/${id}/end`, { lastDay: last }); onDone(); } catch (x) { setError(x); } }}>
      <label className="small" htmlFor={`end-${id}`}>{t("assign.lastDay")}</label>
      <input id={`end-${id}`} className="cell-input" type="date" value={last} onChange={(e) => setLast(e.target.value)} />
      <button className="btn quiet" type="submit">{t("assign.endConfirm")}</button>
      <button className="btn link" type="button" onClick={() => setOpen(false)}>{t("common.cancel")}</button>
      <ErrorNotice error={error} />
    </form>
  );
}

/* ---------------- Attendance rules and pay groups ---------------- */

export function RulesSettings() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const edit = can("settings.manage");
  const [rules, setRules] = useState<Rules | null>(null);
  const [history, setHistory] = useState<RuleHistory[]>([]);
  const [from, setFrom] = useState(today());
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [groups, setGroups] = useState<(PayGroup & { employees: number; hasLocks: boolean })[]>([]);
  const load = useCallback(() => {
    api<{ rules: Rules; history: RuleHistory[] }>("GET", "/settings/rules").then((r) => { setRules(r.rules); setHistory(r.history); }).catch(setError);
    api<{ payGroups: (PayGroup & { employees: number; hasLocks: boolean })[] }>("GET", "/settings/pay-groups").then((r) => setGroups(r.payGroups)).catch(setError);
  }, []);
  useEffect(load, [load]);
  if (!rules) return <div><ErrorNotice error={error} />{!error && <p className="muted" role="status">{t("app.loading")}</p>}</div>;
  const set = (p: Partial<Rules>) => setRules({ ...rules, ...p });
  const ot = (p: Partial<Rules["overtime"]>) => setRules({ ...rules, overtime: { ...rules.overtime, ...p } });

  async function save(e: FormEvent) {
    e.preventDefault(); setError(null); setMessage(null);
    try { await api("PUT", "/settings/rules", { effectiveFrom: from, rules }); setMessage(t("rules.saved", { from: day(from, loc) })); }
    catch (x) { setError(x); }
  }
  const radio = <K extends keyof Rules>(key: K, options: readonly string[], prefix: string) => (
    <fieldset className="radio-list" disabled={!edit}>
      <legend>{t(`rules.${String(key)}`)}</legend>
      {options.map((o) => (
        <label className="radio" key={o}><input type="radio" name={String(key)} checked={rules[key] === o} onChange={() => set({ [key]: o } as Partial<Rules>)} />
          <span>{t(`${prefix}_${o}`)}</span>{hasKey(`${prefix}_${o}Hint`) && <span className="hint">{t(`${prefix}_${o}Hint`)}</span>}</label>
      ))}
    </fieldset>
  );
  return (
    <div>
      <p className="muted" style={{ maxWidth: "62ch", marginBottom: "var(--s5)" }}>{t("rules.intro")}</p>
      <form className="form wide-form" onSubmit={save}>
        {radio("missingPunch", ["exception", "half_day", "absent"], "rules.missing")}
        <fieldset className="radio-list" disabled={!edit}>
          <legend>{t("rules.weeklyOffDays")}</legend>
          <div className="day-checks">
            {DOW.map((d) => (
              <label className="check" key={d}><input type="checkbox" checked={rules.weeklyOffDays.includes(d)}
                onChange={(e) => set({ weeklyOffDays: e.target.checked ? [...rules.weeklyOffDays, d] : rules.weeklyOffDays.filter((x) => x !== d) })} /><span>{dowName(d, loc)}</span></label>
            ))}
          </div>
        </fieldset>
        {radio("offDayWork", ["overtime", "extra_day"], "rules.work")}
        {radio("holidayWork", ["overtime", "extra_day"], "rules.work")}
        <div className="row2">
          <Field label={t("rules.repeatGap")} hint={t("rules.repeatGapHint")} type="number" min={0} max={60} disabled={!edit} value={String(rules.repeatGapMinutes)} onChange={(e) => set({ repeatGapMinutes: Number(e.target.value) })} />
          <Field label={t("rules.dayChange")} hint={t("rules.dayChangeHint")} type="time" disabled={!edit} value={rules.dayChangeTime} onChange={(e) => set({ dayChangeTime: e.target.value })} />
        </div>
        <div className="row2">
          <Length label={t("rules.noShiftFull")} hint={t("rules.noShiftHint")} disabled={!edit} value={toHm(rules.noShiftFullDayMinutes)} onChange={(v) => set({ noShiftFullDayMinutes: toMin(v) })} />
          <Length label={t("rules.noShiftHalf")} disabled={!edit} value={toHm(rules.noShiftHalfDayMinutes)} onChange={(v) => set({ noShiftHalfDayMinutes: toMin(v) })} />
        </div>
        <Length label={t("rules.longDay")} hint={t("rules.longDayHint")} disabled={!edit} value={toHm(Math.min(rules.longDayMinutes, 1439))} onChange={(v) => set({ longDayMinutes: toMin(v) })} />

        <fieldset className="radio-list" disabled={!edit}>
          <legend>{t("rules.overtime")}</legend>
          <label className="check"><input type="checkbox" checked={rules.overtime.requireApproval} onChange={(e) => ot({ requireApproval: e.target.checked })} /><span>{t("rules.otApproval")}</span></label>
          <div className="row2">
            <Field label={t("rules.otMin")} hint={t("shifts.minutesHint")} type="number" min={0} max={600} value={String(rules.overtime.minMinutes)} onChange={(e) => ot({ minMinutes: Number(e.target.value) })} />
            <Field label={t("rules.otRounding")} hint={t("rules.otRoundingHint")} type="number" min={1} max={120} value={String(rules.overtime.roundingMinutes)} onChange={(e) => ot({ roundingMinutes: Number(e.target.value) })} />
          </div>
          <div className="row2">
            <div className="field"><label htmlFor="otb">{t("rules.otBasis")}</label>
              <select id="otb" value={rules.overtime.basis} onChange={(e) => ot({ basis: e.target.value as "daily" | "weekly" })}>
                <option value="daily">{t("rules.otDaily")}</option><option value="weekly">{t("rules.otWeekly")}</option>
              </select></div>
            {rules.overtime.basis === "weekly" && <Field label={t("rules.otWeeklyHours")} type="number" min={0} max={168} value={String(rules.overtime.weeklyThresholdMinutes / 60)} onChange={(e) => ot({ weeklyThresholdMinutes: Math.round(Number(e.target.value) * 60) })} />}
          </div>
          {rules.overtime.basis === "weekly" && (
            <div className="field"><label htmlFor="ws">{t("rules.weekStart")}</label>
              <select id="ws" value={rules.weekStart} onChange={(e) => set({ weekStart: Number(e.target.value) })}>
                {DOW.map((d) => <option key={d} value={d}>{dowName(d, loc)}</option>)}
              </select></div>
          )}
          <div className="row2">
            <Field label={t("rules.otMaxDay")} hint={t("rules.otMaxHint")} type="number" min={0} max={24} step={0.25} value={rules.overtime.maxDailyMinutes ? String(rules.overtime.maxDailyMinutes / 60) : ""} onChange={(e) => ot({ maxDailyMinutes: Math.round(Number(e.target.value) * 60) || null })} />
            <Field label={t("rules.otMaxWeek")} hint={t("rules.otMaxHint")} type="number" min={0} max={168} step={0.25} value={rules.overtime.maxWeeklyMinutes ? String(rules.overtime.maxWeeklyMinutes / 60) : ""} onChange={(e) => ot({ maxWeeklyMinutes: Math.round(Number(e.target.value) * 60) || null })} />
          </div>
          <p className="muted small">{t("rules.otMaxNote")}</p>
          <p className="muted small">{t("rules.otRatesLater")}</p>
        </fieldset>
        {edit && (
          <div className="sticky-bar">
            <Field label={t("rules.applyFrom")} hint={t("rules.applyFromHint")} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            <button className="btn" type="submit">{t("rules.save")}</button>
          </div>
        )}
        {message && <Notice kind="success">{message}</Notice>}
        <ErrorNotice error={error} />
      </form>

      <RuleExceptions history={history} edit={edit} onSaved={(m) => { setMessage(m); load(); }} />

      <div className="section">
        <h2>{t("groups.title")}</h2>
        <p className="muted small" style={{ maxWidth: "62ch", marginBottom: "var(--s4)" }}>{t("groups.help")}</p>
        <ul className="history">
          {groups.map((g) => <PayGroupRow key={g.id} g={g} edit={edit} onSaved={load} />)}
        </ul>
        {edit && <AddPayGroup onSaved={load} />}
      </div>
    </div>
  );
}

function PayGroupRow({ g, edit, onSaved }: { g: PayGroup & { employees: number; hasLocks: boolean }; edit: boolean; onSaved: () => void }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [open, setOpen] = useState(false);
  const [f, setF] = useState<GroupFields>({ name: g.name, frequency: g.frequency, weekStart: g.weekStart, monthStart: g.monthStart, anchor: g.anchor, payDayOffset: g.payDayOffset, customPeriods: g.customPeriods });
  const [error, setError] = useState<unknown>(null);
  const describe = g.frequency === "weekly" ? t("groups.weekly", { day: dowName(g.weekStart % 7, loc) }) : g.frequency !== "monthly" ? t(`groups.${g.frequency}`) : g.monthStart === 1 ? t("groups.monthly") : t("groups.monthlyFrom", { n: g.monthStart });
  return (
    <li>
      <span><strong>{g.name}</strong>: {describe}</span>
      <span className="sub">{t("groups.employees", { n: g.employees })}{g.isDefault ? `. ${t("groups.default")}` : ""}</span>
      {edit && !open && <button className="btn link small" onClick={() => setOpen(true)}>{t("users.edit")}</button>}
      {open && (
        <form className="form" style={{ marginTop: "var(--s3)" }} onSubmit={async (e) => {
          e.preventDefault(); setError(null);
          try { await api("PATCH", `/settings/pay-groups/${g.id}`, f); setOpen(false); onSaved(); } catch (x) { setError(x); }
        }}>
          <Field label={t("groups.name")} value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <PeriodFields f={f} setF={setF} disabled={g.hasLocks} />
          {g.hasLocks && <p className="muted small">{t("groups.lockedNote")}</p>}
          <ErrorNotice error={error} />
          <div className="actions"><button className="btn" type="submit">{t("common.save")}</button><button className="btn quiet" type="button" onClick={() => setOpen(false)}>{t("common.cancel")}</button></div>
        </form>
      )}
    </li>
  );
}

type GroupFields = Pick<PayGroup, "name" | "frequency" | "weekStart" | "monthStart" | "anchor" | "payDayOffset" | "customPeriods">;
function PeriodFields({ f, setF, disabled }: { f: GroupFields; setF: (f: GroupFields) => void; disabled?: boolean }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const period = (i: number, k: "from" | "to", v: string) => setF({ ...f, customPeriods: f.customPeriods.map((p, n) => (n === i ? { ...p, [k]: v } : p)) });
  return (
    <>
    <div className="row2">
      <label className="field"><span className="label-like">{t("groups.frequency")}</span>
        <select disabled={disabled} value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value as GroupFields["frequency"] })}>
          {["weekly", "biweekly", "semi_monthly", "monthly", "custom"].map((x) => <option key={x} value={x}>{t(`groups.freq_${x}`)}</option>)}
        </select></label>
      {f.frequency === "weekly"
        ? <div className="field"><label>{t("groups.weekStarts")}</label>
            <select disabled={disabled} value={f.weekStart} onChange={(e) => setF({ ...f, weekStart: Number(e.target.value) })}>
              {[1, 2, 3, 4, 5, 6, 7].map((d) => <option key={d} value={d}>{dowName(d % 7, loc)}</option>)}
            </select></div>
        : f.frequency === "biweekly" ? <Field label={t("groups.anchor")} type="date" required disabled={disabled} value={f.anchor ?? ""} onChange={(e) => setF({ ...f, anchor: e.target.value || null })} />
        : f.frequency === "monthly" && <Field label={t("groups.monthStarts")} hint={t("groups.monthStartsHint")} type="number" min={1} max={28} disabled={disabled} value={String(f.monthStart)} onChange={(e) => setF({ ...f, monthStart: Number(e.target.value) })} />}
    </div>
    {f.frequency === "custom" && <fieldset className="radio-list"><legend>{t("groups.periods")}</legend>
      {f.customPeriods.map((p, i) => <div className="row2" key={i}><Field label={t("range.from")} type="date" required value={p.from} onChange={(e) => period(i, "from", e.target.value)} /><Field label={t("range.to")} type="date" required min={p.from} value={p.to} onChange={(e) => period(i, "to", e.target.value)} />
        <button type="button" className="btn link small" onClick={() => setF({ ...f, customPeriods: f.customPeriods.filter((_, n) => n !== i) })}>{t("salary.remove")}</button></div>)}
      <div className="actions"><button type="button" className="btn quiet" onClick={() => setF({ ...f, customPeriods: [...f.customPeriods, { from: "", to: "" }] })}>{t("groups.addPeriod")}</button></div></fieldset>}
    <Field label={t("groups.payDay")} type="number" min={0} max={31} value={String(f.payDayOffset)} onChange={(e) => setF({ ...f, payDayOffset: Number(e.target.value) })} />
    </>
  );
}

function AddPayGroup({ onSaved }: { onSaved: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState<GroupFields>({ name: "", frequency: "monthly", weekStart: 1, monthStart: 1, anchor: null, payDayOffset: 0, customPeriods: [] });
  const [error, setError] = useState<unknown>(null);
  if (!open) return <div className="actions" style={{ marginTop: "var(--s4)" }}><button className="btn quiet" onClick={() => setOpen(true)}>{t("groups.add")}</button></div>;
  return (
    <form className="form" style={{ marginTop: "var(--s4)" }} onSubmit={async (e) => {
      e.preventDefault(); setError(null);
      try { await api("POST", "/settings/pay-groups", { ...f, name: f.name.trim() }); setOpen(false); setF({ ...f, name: "" }); onSaved(); } catch (x) { setError(x); }
    }}>
      <Field label={t("groups.name")} value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} />
      <PeriodFields f={f} setF={setF} />
      <ErrorNotice error={error} />
      <div className="actions"><button className="btn" type="submit" disabled={!f.name.trim()}>{t("groups.add")}</button><button className="btn quiet" type="button" onClick={() => setOpen(false)}>{t("common.cancel")}</button></div>
    </form>
  );
}

/* ---------------- Leave types and holidays ---------------- */

const NEW_TYPE = { name: "", paid: true, halfAllowed: true, yearlyDays: "", monthly: false, carry: false, carryMax: "", balanceFrom: today().slice(0, 4) };
const typeBody = (x: LeaveType) => ({ name: x.name, paid: x.paid, halfAllowed: x.halfAllowed, yearlyDays: x.yearlyDays, accrual: x.accrual, carryMax: x.carryMax, balanceFrom: x.balanceFrom, active: x.active });

export function LeaveSettings() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const edit = can("settings.manage");
  const [types, setTypes] = useState<LeaveType[] | null>(null);
  const [year, setYear] = useState(Number(today().slice(0, 4)));
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [lt, setLt] = useState(NEW_TYPE), [editing, setEditing] = useState<LeaveType | null>(null);
  const [h, setH] = useState({ day: today(), name: "", site: "" });
  const load = useCallback(() => {
    api<{ leaveTypes: LeaveType[] }>("GET", "/settings/leave-types").then((r) => setTypes(r.leaveTypes)).catch(setError);
    api<{ holidays: Holiday[] }>("GET", `/settings/holidays?year=${year}`).then((r) => setHolidays(r.holidays)).catch(setError);
  }, [year]);
  useEffect(load, [load]);
  return (
    <div>
      <h2>{t("leave.typesTitle")}</h2>
      <p className="muted small" style={{ maxWidth: "62ch", margin: "var(--s1) 0 var(--s4)" }}>{types?.length ? t("leave.typesHelp") : t("leave.typesEmpty")}</p>
      <ErrorNotice error={error} />
      {types && types.length > 0 && (
        <ul className="history">
          {types.map((x) => (
            <li key={x.id} data-revoked={!x.active || undefined}>
              <span><strong>{x.name}</strong>: {x.paid ? t("day.paid") : t("day.unpaid")}{x.halfAllowed ? `, ${t("leave.halfOk")}` : ""}</span>
              <span className="sub">{x.yearlyDays === null ? t("leave.noBalance") : [t("leave.perYear", { n: x.yearlyDays }), x.accrual === "monthly" && t("leave.monthlyShort"), x.carryMax !== null && t("leave.carryShort", { n: x.carryMax })].filter(Boolean).join(", ")}</span>
              <span className="actions">{edit && x.active && <button className="btn link small" onClick={() => { setEditing(x); setLt({ name: x.name, paid: x.paid, halfAllowed: x.halfAllowed, yearlyDays: x.yearlyDays === null ? "" : String(x.yearlyDays), monthly: x.accrual === "monthly", carry: x.carryMax !== null, carryMax: x.carryMax === null ? "" : String(x.carryMax), balanceFrom: String(x.balanceFrom ?? today().slice(0, 4)) }); }}>{t("leave.change")}</button>}
              {edit && <button className="btn link small" onClick={async () => { try { await api("PATCH", `/settings/leave-types/${x.id}`, { ...typeBody(x), active: !x.active }); load(); } catch (e) { setError(e); } }}>
                {x.active ? t("leave.stopUsing") : t("leave.useAgain")}</button>}</span>
            </li>
          ))}
        </ul>
      )}
      {edit && (
        <form className="form" style={{ marginTop: "var(--s5)" }} onSubmit={async (e) => {
          e.preventDefault(); setError(null);
          const days = lt.yearlyDays === "" ? null : Number(lt.yearlyDays), carry = days !== null && lt.carry;
          const body = { name: lt.name.trim(), paid: lt.paid, halfAllowed: lt.halfAllowed, yearlyDays: days, accrual: days !== null && lt.monthly ? "monthly" : "yearly", carryMax: carry ? Number(lt.carryMax || 366) : null, balanceFrom: carry ? Number(lt.balanceFrom) : null };
          try { await (editing ? api("PATCH", `/settings/leave-types/${editing.id}`, { ...body, active: editing.active }) : api("POST", "/settings/leave-types", body)); setLt(NEW_TYPE); setEditing(null); load(); }
          catch (x) { setError(x); }
        }}>
          {editing && <h3>{t("leave.changing", { name: editing.name })}</h3>}
          <div className="row2">
            <Field label={t("leave.name")} hint={t("leave.nameHint")} value={lt.name} maxLength={60} onChange={(e) => setLt({ ...lt, name: e.target.value })} />
            <Field label={t("leave.yearly")} hint={t("leave.yearlyHint")} type="number" min={0} max={366} step={0.5} value={lt.yearlyDays} onChange={(e) => setLt({ ...lt, yearlyDays: e.target.value })} />
          </div>
          <label className="check"><input type="checkbox" checked={lt.paid} onChange={(e) => setLt({ ...lt, paid: e.target.checked })} /><span>{t("leave.paid")}</span></label>
          <label className="check"><input type="checkbox" checked={lt.halfAllowed} onChange={(e) => setLt({ ...lt, halfAllowed: e.target.checked })} /><span>{t("leave.halfAllowed")}</span></label>
          {lt.yearlyDays !== "" && <>
            <label className="check"><input type="checkbox" checked={lt.monthly} onChange={(e) => setLt({ ...lt, monthly: e.target.checked })} /><span>{t("leave.monthly")}</span></label>
            <label className="check"><input type="checkbox" checked={lt.carry} onChange={(e) => setLt({ ...lt, carry: e.target.checked })} /><span>{t("leave.carry")}</span></label>
            {lt.carry && <div className="row2">
              <Field label={t("leave.carryMax")} hint={t("leave.carryMaxHint")} type="number" min={0} max={366} step={0.5} value={lt.carryMax} onChange={(e) => setLt({ ...lt, carryMax: e.target.value })} />
              <Field label={t("leave.balanceFrom")} hint={t("leave.balanceFromHint")} type="number" min={2000} max={2100} value={lt.balanceFrom} onChange={(e) => setLt({ ...lt, balanceFrom: e.target.value })} />
            </div>}
          </>}
          <div className="actions"><button className="btn quiet" type="submit" disabled={!lt.name.trim()}>{t(editing ? "leave.saveType" : "leave.addType")}</button>{editing && <button type="button" className="btn quiet" onClick={() => { setEditing(null); setLt(NEW_TYPE); }}>{t("common.cancel")}</button>}</div>
        </form>
      )}

      <div className="section">
        <div className="page-head" style={{ marginBottom: "var(--s3)" }}>
          <h2>{t("leave.holidaysTitle", { year })}</h2>
          <div className="actions"><button className="btn quiet" onClick={() => setYear(year - 1)}>{year - 1}</button><button className="btn quiet" onClick={() => setYear(year + 1)}>{year + 1}</button></div>
        </div>
        {holidays.length === 0 ? <p className="muted small">{t("leave.noHolidays")}</p> : (
          <ul className="history">
            {holidays.map((x) => (
              <li key={x.id}><span><strong>{day(x.day, loc)}</strong>: {x.name}</span><span className="sub">{x.site ? t("leave.siteOnly", { site: x.site }) : t("leave.allSites")}</span>
                {edit && <button className="btn link small" onClick={async () => { try { await api("POST", `/settings/holidays/${x.id}/remove`); load(); } catch (e) { setError(e); } }}>{t("leave.removeHoliday")}</button>}</li>
            ))}
          </ul>
        )}
        {edit && (
          <form className="form" style={{ marginTop: "var(--s5)" }} onSubmit={async (e) => {
            e.preventDefault(); setError(null);
            try { await api("POST", "/settings/holidays", { day: h.day, name: h.name.trim(), site: h.site.trim() || null }); setH({ ...h, name: "" }); if (h.day.slice(0, 4) !== String(year)) setYear(Number(h.day.slice(0, 4))); else load(); }
            catch (x) { setError(x); }
          }}>
            <div className="row2">
              <Field label={t("leave.holidayDay")} type="date" value={h.day} onChange={(e) => setH({ ...h, day: e.target.value })} />
              <Field label={t("leave.holidayName")} value={h.name} maxLength={80} onChange={(e) => setH({ ...h, name: e.target.value })} />
            </div>
            <Field label={t("leave.holidaySite")} hint={t("leave.holidaySiteHint")} value={h.site} maxLength={80} onChange={(e) => setH({ ...h, site: e.target.value })} />
            <div className="actions"><button className="btn quiet" type="submit" disabled={!h.name.trim() || !h.day}>{t("leave.addHoliday")}</button></div>
          </form>
        )}
      </div>
    </div>
  );
}

/* ---------------- "Not confirmed" checklist ---------------- */

const CHECK_LINKS: Record<string, string> = {
  shifts: "/settings/shifts", breaks: "/settings/shifts", night_work: "/settings/shifts", week_start: "/settings/rules", pay_day: "/settings/rules",
  overtime: "/settings/rules", machines: "/machines",
};
export function Checklist() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const [items, setItems] = useState<ChecklistItem[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(() => { api<{ items: ChecklistItem[] }>("GET", "/settings/checklist").then((r) => setItems(r.items)).catch(setError); }, []);
  useEffect(load, [load]);
  const left = items?.filter((i) => !i.confirmed).length ?? 0;
  return (
    <div>
      <p className="muted" style={{ maxWidth: "62ch", marginBottom: "var(--s5)" }}>{left ? t("check.intro", { n: left }) : t("check.allDone")}</p>
      <ErrorNotice error={error} />
      <ul className="checklist">
        {items?.map((i) => (
          <li key={i.item} data-ok={i.confirmed || undefined}>
            <div>
              <strong>{t(`check.item_${i.item}`)}</strong>
              <span className="sub">{i.confirmed ? t("check.confirmedBy", { name: i.byName ?? "", when: i.updatedAt ? instant(i.updatedAt, loc) : "" }) : t("check.notConfirmed")}</span>
              <span className="sub">{t(`check.help_${i.item}`)} <Link to={CHECK_LINKS[i.item] ?? "/settings"}>{t("check.look")}</Link></span>
            </div>
            {can("settings.manage") && (
              <button className={i.confirmed ? "btn quiet" : "btn"} onClick={async () => { try { await api("POST", `/settings/checklist/${i.item}`, { confirmed: !i.confirmed }); load(); } catch (e) { setError(e); } }}>
                {i.confirmed ? t("check.undo") : t("check.confirm")}</button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

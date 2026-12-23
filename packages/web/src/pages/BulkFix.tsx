import { useState, type FormEvent } from "react";
import { api, type DayException, type Shift, type Who } from "../api";
import { LOCALE, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { addDays, clock, weekday } from "../format";
import { minutesOn } from "../components/kit";

export interface BulkDay { employee: Pick<Who, "id" | "code" | "name">; date: string; punches: string[]; shiftIds: string[]; exceptions: DayException[] }
type Kind = "add_punch" | "set_status" | "accept";
interface Guess { time: string; nextDay: boolean; direction: "in" | "out" }
export const keyOf = (i: { employee: { id: string }; date: string }) => `${i.employee.id}|${i.date}`;
const BLOCKING = new Set(["missing_punch", "direction_mismatch", "mixed_pairing", "break_needs_alternate", "leave_with_punches"]);
const mins = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** The other end of the shift from the punch that is there. Only a suggestion: HR sees and can change every one. */
export function guessPunch(i: BulkDay, shifts: Map<string, Shift>): Guess {
  const s = i.shiftIds.length === 1 ? shifts.get(i.shiftIds[0]!) : undefined;
  if (i.punches.length !== 1 || !s) return { time: "", nextDay: false, direction: "out" };
  const at = minutesOn(i.punches[0]!, i.date), start = mins(s.start), end = mins(s.end) + (s.crossesMidnight ? 1440 : 0);
  return Math.abs(at - start) <= Math.abs(at - end) ? { time: s.end, nextDay: s.crossesMidnight, direction: "out" } : { time: s.start, nextDay: false, direction: "in" };
}

/** One change to many days, with one reason. */
export function BulkFix({ items, shifts, onClose, onDone }: { items: BulkDay[]; shifts: Map<string, Shift>; onClose: () => void; onDone: (n: number, ids: string[]) => void }) {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const codes = items.map((i) => i.exceptions.map((x) => x.code as string));
  const kinds: Kind[] = [...(codes.every((c) => c.includes("missing_punch")) ? ["add_punch" as const] : []), "set_status", ...(codes.every((c) => c.length > 0 && !c.some((x) => BLOCKING.has(x))) ? ["accept" as const] : [])];
  const [kind, setKind] = useState<Kind>(kinds.includes("accept") ? "accept" : kinds[0]!), [status, setStatus] = useState<"present" | "half_day" | "absent">("present"), [reason, setReason] = useState("");
  const [times, setTimes] = useState(() => new Map(items.map((i) => [keyOf(i), guessPunch(i, shifts)])));
  const [error, setError] = useState<unknown>(null), [busy, setBusy] = useState(false), [asked, setAsked] = useState(false);
  const ready = kind === "add_punch" ? items.filter((i) => times.get(keyOf(i))?.time) : items;
  const change = (k: string, p: Partial<Guess>) => setTimes((old) => new Map(old).set(k, { ...old.get(k)!, ...p }));

  async function submit(e: FormEvent) {
    e.preventDefault(); setAsked(true);
    if (!reason.trim() || !ready.length) return;
    setBusy(true); setError(null);
    try {
      const r = await api<{ ids: string[] }>("POST", "/corrections/bulk", { kind, reason: reason.trim(), ...(kind === "set_status" ? { status } : {}), items: ready.map((i) => {
        const g = times.get(keyOf(i))!;
        return { employeeId: i.employee.id, day: i.date, ...(kind === "add_punch" ? { punchAt: `${g.nextDay ? addDays(i.date, 1) : i.date} ${g.time}`, direction: g.direction } : {}) };
      }) });
      onDone(ready.length, r.ids);
    } catch (x) { setError(x); } finally { setBusy(false); }
  }
  return (
    <Dialog open onClose={onClose} title={t("bulk.title", { n: items.length })}>
      <form className="form" onSubmit={submit} noValidate>
        {kinds.length > 1 && <fieldset className="radio-list"><legend>{t("bulk.what")}</legend>
          {kinds.map((k) => <label className="radio" key={k}><input type="radio" name="bulk" checked={kind === k} onChange={() => setKind(k)} /><span>{t(`bulk.do_${k}`)}</span></label>)}</fieldset>}
        {kind === "set_status" && <fieldset className="radio-list"><legend>{t("bulk.markAs")}</legend>
          {(["present", "half_day", "absent"] as const).map((x) => <label className="radio" key={x}><input type="radio" name="bst" checked={status === x} onChange={() => setStatus(x)} /><span>{t(`status.${x}`)}</span></label>)}</fieldset>}
        {kind === "add_punch" && <p className="muted">{t("bulk.punchNote")}</p>}
        {kind === "accept" && <p className="muted">{t("bulk.acceptNote")}</p>}
        <ul className="bulk-list">
          {items.map((i) => { const k = keyOf(i), g = times.get(k)!, who = i.employee.name || i.employee.code;
            return <li key={k}>
              <div><strong>{who}</strong> <span className="muted small">{i.employee.code}</span><span className="sub">{weekday(i.date, loc)}{i.punches.length > 0 && `: ${i.punches.map((p) => clock(p, loc, i.date)).join(", ")}`}</span></div>
              {kind === "add_punch" && <div className="guess">
                <select aria-label={`${t("day.direction")} ${who}, ${weekday(i.date, loc)}`} value={g.direction} onChange={(e) => change(k, { direction: e.target.value as "in" | "out" })}><option value="in">{t("day.dir_in")}</option><option value="out">{t("day.dir_out")}</option></select>
                <input type="time" aria-label={`${t("day.punchTime")} ${who}, ${weekday(i.date, loc)}`} value={g.time} onChange={(e) => change(k, { time: e.target.value })} />
                <label className="check"><input type="checkbox" checked={g.nextDay} onChange={(e) => change(k, { nextDay: e.target.checked })} /><span>{t("bulk.nextDay")}</span></label></div>}
            </li>; })}
        </ul>
        {ready.length < items.length && <Notice>{t("bulk.noTime", { n: items.length - ready.length })}</Notice>}
        <Field label={t("day.reason")} hint={t("bulk.reasonHint")} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} problem={asked && !reason.trim() ? t("errors.required") : null} />
        <ErrorNotice error={error} />
        <div className="actions"><button className="btn" disabled={busy || !ready.length}>{t("bulk.save", { n: ready.length })}</button><button type="button" className="btn quiet" onClick={onClose}>{t("common.cancel")}</button></div>
      </form>
    </Dialog>
  );
}

/** What is chosen, the button to change it, and after saving a way to take it all back. */
export function BulkBar({ chosen, shifts, onClear, onChanged }: { chosen: BulkDay[]; shifts: Map<string, Shift>; onClear: () => void; onChanged: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false), [last, setLast] = useState<{ n: number; ids: string[] } | null>(null), [undone, setUndone] = useState(false), [error, setError] = useState<unknown>(null), [busy, setBusy] = useState(false);
  async function undo() {
    setBusy(true); setError(null);
    try { await api("POST", "/corrections/bulk-revoke", { ids: last!.ids, reason: t("bulk.undoReason") }); setLast(null); setUndone(true); onChanged(); } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return (
    <>
      <ErrorNotice error={error} />
      {last && <div className="notice success undo" role="status"><p>{t("bulk.done", { n: last.n })}</p><button type="button" className="btn link" disabled={busy} onClick={() => void undo()}>{t("bulk.undo")}</button></div>}
      {undone && <Notice kind="success">{t("bulk.undone")}</Notice>}
      {chosen.length > 0 && <div className="savebar" role="status"><strong>{t("bulk.chosen", { n: chosen.length })}</strong>
        <button type="button" className="btn" onClick={() => { setLast(null); setUndone(false); setOpen(true); }}>{t("bulk.fix")}</button><button type="button" className="btn quiet" onClick={onClear}>{t("bulk.clear")}</button></div>}
      {open && <BulkFix items={chosen} shifts={shifts} onClose={() => setOpen(false)} onDone={(n, ids) => { setOpen(false); setLast({ n, ids }); onClear(); onChanged(); }} />}
    </>
  );
}

import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { api, type Shift } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { ErrorNotice, Notice } from "../components/ui";
import { GroupFilters, Icon, SearchBox, Stepper, useFilters } from "../components/kit";
import { addDays, day, monday, monthEnd, monthName, monthStart, num, today, weekday } from "../format";
import { useShifts } from "./Attendance";
import { Pager } from "./Punches";

interface Plan { off: boolean; shiftIds: string[] }
export interface RosterDay extends Plan { date: string; employed: boolean; planned: boolean; auto: boolean; corrected: boolean; usual: Plan; holiday: string | null; leave: string | null; locked: boolean }
export interface RosterRow { employee: { id: string; code: string; name: string; department: string | null }; days: RosterDay[] }
interface Cover { date: string; shifts: Record<string, number>; off: number; leave: number; none: number }
interface RosterPage { from: string; to: string; total: number; page: number; pageSize: number; coverage: Cover[]; employees: RosterRow[] }
/** A shift's id, "off", or "usual" (no plan of its own: the shift assignments decide). */
type Brush = string;

/** The plan a cell will have once the brush is saved. */
export function painted(d: RosterDay, brush: Brush | undefined): Plan & { planned: boolean } {
  if (brush === undefined) return { off: d.off, shiftIds: d.shiftIds, planned: d.planned };
  if (brush === "usual") return { ...d.usual, planned: false };
  return brush === "off" ? { off: true, shiftIds: [], planned: true } : { off: false, shiftIds: [brush], planned: true };
}
/** Does the brush change anything here? */
export function changes(d: RosterDay, brush: Brush): boolean {
  if (brush === "usual") return d.planned;
  return !d.planned || (brush === "off" ? !d.off : d.off || d.shiftIds[0] !== brush);
}
const bucket = (d: RosterDay, p: Plan): string[] => (d.leave ? ["leave"] : p.off || d.holiday ? ["off"] : p.shiftIds.length ? p.shiftIds : ["none"]);
/** People per shift on each day, counting the changes not saved yet. */
export function withDraft(cover: Cover[], rows: RosterRow[], draft: Map<string, Brush>): Map<string, Map<string, number>> {
  const out = new Map(cover.map((c) => [c.date, new Map<string, number>([...Object.entries(c.shifts), ["off", c.off], ["leave", c.leave], ["none", c.none]])]));
  for (const r of rows) for (const d of r.days) {
    const b = draft.get(`${r.employee.id}|${d.date}`), c = out.get(d.date);
    if (b === undefined || !c || !d.employed) continue;
    for (const k of bucket(d, d)) c.set(k, (c.get(k) ?? 0) - 1);
    for (const k of bucket(d, painted(d, b))) c.set(k, (c.get(k) ?? 0) + 1);
  }
  return out;
}
/** The shortest letters that tell the shifts apart, for the month view. */
export function shortNames(names: string[]): string[] {
  const parts = names.map((n) => [...new Intl.Segmenter("ta", { granularity: "grapheme" }).segment(n.replace(/\s+/g, ""))].map((s) => s.segment));
  return parts.map((p, i) => {
    for (let n = 1; n <= 3; n++) { const s = p.slice(0, n).join(""); if (parts.every((o, j) => j === i || o.slice(0, n).join("").toLowerCase() !== s.toLowerCase())) return s; }
    return `${p[0] ?? ""}${i + 1}`;
  });
}

/** Changes not saved yet stay while other tabs are looked at. They belong to the person signed in. */
let kept: { who: string; draft: Map<string, Brush> } = { who: "", draft: new Map() };

/** The shift roster: pick a shift, then select days. Plans made here win over the usual shift assignments. */
export function Roster() {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const { can, state } = useAuth();
  const me = state.status === "signedIn" ? state.me.id : "", edit = can("attendance.plan");
  const shifts = useShifts();
  const { get, set } = useFilters();
  const month = get("span") === "month", anchor = get("from") || today();
  const from = month ? monthStart(anchor) : monday(anchor), to = month ? monthEnd(from) : addDays(from, 6);
  const q = get("q"), page = Number(get("page") || 1), department = get("department"), site = get("site");
  const [data, setData] = useState<RosterPage | null>(null), [error, setError] = useState<unknown>(null), [done, setDone] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [brush, setBrush] = useState<Brush>(""), [draft, setDraft] = useState(() => (kept.who === me ? kept.draft : new Map<string, Brush>()));
  useEffect(() => { kept = { who: me, draft }; }, [me, draft]);
  useEffect(() => {
    if (!draft.size) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [draft]);

  const load = useCallback(() => {
    const qs = new URLSearchParams(Object.entries({ from, to, q, department, site, page: String(page), pageSize: "50" }).filter(([, v]) => v));
    let stale = false;
    api<RosterPage>("GET", `/roster?${qs}`).then((r) => { if (!stale) { setData(r); setError(null); } }).catch((e) => { if (!stale) setError(e); });
    return () => { stale = true; };
  }, [from, to, q, department, site, page]);
  useEffect(load, [load]);

  const list = useMemo(() => [...shifts.values()], [shifts]);
  const short = useMemo(() => { const s = shortNames(list.map((x) => x.name)); return new Map(list.map((x, i) => [x.id, s[i]!])); }, [list]);
  const tone = (id: string) => `s${list.findIndex((s) => s.id === id) % 6}`;
  const using = brush || list.find((s) => s.active)?.id || "off";
  const open = (d: RosterDay) => edit && d.employed && !d.locked && !d.corrected;
  function paint(cells: { id: string; d: RosterDay }[]) {
    setDone(null);
    setDraft((old) => {
      const n = new Map(old);
      for (const { id, d } of cells) { if (!open(d)) continue; const k = `${id}|${d.date}`; if (changes(d, using)) n.set(k, using); else n.delete(k); }
      return n;
    });
  }
  async function save() {
    setBusy(true); setError(null);
    try {
      const all = [...draft].map(([k, b]) => { const [employeeId, d] = k.split("|"); return b === "off" || b === "usual" ? { employeeId, day: d, plan: b } : { employeeId, day: d, plan: "shift", shiftId: b }; });
      await api("PUT", "/roster", { changes: all });
      setDraft(new Map()); setDone(t("roster.saved", { n: all.length })); load();
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  async function copy() {
    setBusy(true); setError(null); setDone(null);
    try {
      const r = await api<{ copied: number }>("POST", "/roster/copy", { from: addDays(from, -7), to: addDays(from, -1), target: from, ...(department ? { department } : {}), ...(site ? { site } : {}) });
      setDone(r.copied ? t("roster.copied", { n: r.copied }) : t("roster.copiedNone")); load();
    } catch (e) { setError(e); } finally { setBusy(false); }
  }

  const dates = data?.coverage.length ? data.coverage.map((c) => c.date) : [], cover = data ? withDraft(data.coverage, data.employees, draft) : new Map<string, Map<string, number>>();
  const go = (d: string) => set({ from: d }), prev = month ? monthStart(addDays(from, -1)) : addDays(from, -7), next = addDays(to, 1);
  const say = (p: Plan, d: RosterDay) => d.leave ?? (p.shiftIds.length && !p.off ? p.shiftIds.map((s) => shifts.get(s)?.name).filter(Boolean).join(" + ") : p.off ? t("status.weekly_off") : d.auto ? t("roster.auto") : t("att.noShift"));
  const rows = [...list.filter((s) => dates.some((d) => cover.get(d)?.get(s.id))).map((s) => [s.id, s.name] as const), ["off", t("roster.offCount")] as const, ["leave", t("status.leave")] as const, ["none", t("att.noShift")] as const]
    .filter(([k]) => k !== "leave" && k !== "none" ? true : dates.some((d) => cover.get(d)?.get(k)));
  return (
    <div>
      <h1 className="lead">{month ? t("roster.month", { month: monthName(from, loc) }) : t("roster.week", { from: day(from, loc), to: day(to, loc) })}</h1>
      <p className="lead-help">{t(edit ? "roster.help" : "roster.helpView")}</p>
      <div className="toolbar">
        <div className="segmented" role="group" aria-label={t("att.show")}>
          <button type="button" aria-pressed={!month} onClick={() => set({ span: null })}>{t("att.tabWeek")}</button><button type="button" aria-pressed={month} onClick={() => set({ span: "month" })}>{t("att.tabMonth")}</button></div>
        <Stepper previous={t(month ? "att.previousMonth" : "att.previousWeek")} next={t(month ? "att.nextMonth" : "att.nextWeek")} onPrevious={() => go(prev)} onNext={() => go(next)}>
          {month ? <input type="month" aria-label={t("reports.month")} value={from.slice(0, 7)} onChange={(e) => e.target.value && go(`${e.target.value}-01`)} />
            : <input type="date" aria-label={t("att.tabWeek")} value={from} onChange={(e) => e.target.value && go(monday(e.target.value))} />}</Stepper>
        <SearchBox label={t("employees.search")} value={q} onChange={(v) => set({ q: v })} />
        <GroupFilters department={department} site={site} onChange={set} />
        <div className="actions end">
          {edit && !month && <button type="button" className="btn quiet" disabled={busy || draft.size > 0} title={draft.size ? t("roster.saveFirst") : t("roster.copyHint")} onClick={() => void copy()}>{t("roster.copy")}</button>}
          {can("reports.view") && <Link className="btn quiet" to={`/reports?${new URLSearchParams({ kind: "roster", from, to, ...(department ? { department } : {}), ...(site ? { site } : {}) })}`}>{t("roster.print")}</Link>}
        </div>
      </div>
      {shifts.size === 0 && data && <Notice>{t("roster.noShifts")}</Notice>}
      {edit && shifts.size > 0 && <div className="brushes" role="radiogroup" aria-label={t("roster.choose")}>
        {[...list.filter((s) => s.active).map((s) => ({ id: s.id, name: s.name, sub: `${s.start} – ${s.end}`, cls: tone(s.id) })), { id: "off", name: t("roster.off"), sub: "", cls: "s-off" }, { id: "usual", name: t("roster.usual"), sub: "", cls: "s-usual" }].map((b) => (
          <label key={b.id} className={b.cls}><input type="radio" name="brush" checked={using === b.id} onChange={() => setBrush(b.id)} /><i aria-hidden="true" /><b>{b.name}</b>{b.sub && <small>{b.sub}</small>}</label>))}
      </div>}
      <ErrorNotice error={error} />
      {done && <Notice kind="success">{done}</Notice>}
      {!data && !error && <p className="muted" role="status">{t("app.loading")}</p>}
      {data && data.employees.length === 0 && <p className="muted" style={{ marginTop: "var(--s5)" }}>{t("att.noneMatch")}</p>}
      {data && data.employees.length > 0 && <>
        <div className="register-wrap">
          <table className={`register roster ${month ? "month" : "week"}`}>
            <caption className="visually-hidden">{t("att.tabRoster")}</caption>
            <thead><tr>
              <th scope="col" className="who">{t("att.employee")}</th>
              {dates.map((d, i) => { const x = new Date(`${d}T00:00:00Z`), label = <><span className="dow">{x.toLocaleDateString(loc, { timeZone: "UTC", weekday: month ? "narrow" : "short" })}</span>{x.getUTCDate()}</>;
                return <th scope="col" key={d} className="d" data-sunday={x.getUTCDay() === 0 || undefined} data-today={d === today() || undefined}>
                  {edit && shifts.size > 0 ? <button type="button" aria-label={t("roster.fillDay", { day: weekday(d, loc, true) })} title={t("roster.fillDay", { day: weekday(d, loc, true) })} onClick={() => paint(data.employees.map((r) => ({ id: r.employee.id, d: r.days[i]! })))}>{label}</button> : label}</th>; })}
            </tr></thead>
            <tbody>
              {data.employees.map(({ employee: e, days }) => (
                <tr key={e.id}>
                  <th scope="row" className="who"><Link to={`/people/${e.id}`}>{e.name || t("employees.noName")}</Link><span className="sub">{e.code}{e.department ? `, ${e.department}` : ""}</span>
                    {edit && shifts.size > 0 && <button type="button" className="fill" aria-label={t("roster.fillRow", { name: e.name || e.code })} title={t("roster.fillRow", { name: e.name || e.code })} onClick={() => paint(days.map((d) => ({ id: e.id, d })))}><Icon name="right" size={14} /></button>}</th>
                  {days.map((d) => {
                    if (!d.employed) return <td key={d.date} className="d"><span className="muted" aria-label={t("status.not_employed")}>–</span></td>;
                    const b = draft.get(`${e.id}|${d.date}`), p = painted(d, b), id = p.off ? undefined : p.shiftIds[0], text = say(p, d), s = id ? shifts.get(id) : undefined;
                    const why = d.locked ? t("att.locked") : d.corrected ? t("roster.corrected") : d.holiday ? t("day.sayHoliday", { name: d.holiday }) : p.planned ? "" : t("roster.usualNote");
                    return <td key={d.date} className="d"><button type="button" className={`slot ${d.leave ? "s-leave" : p.off ? "s-off" : id ? tone(id) : "s-none"}`} data-planned={p.planned || undefined} data-new={b !== undefined || undefined}
                      aria-disabled={!open(d) || undefined} aria-label={`${e.name || e.code}, ${weekday(d.date, loc)}: ${text}${why ? `. ${why}` : ""}`} title={[text, s && `${s.start} – ${s.end}`, why].filter(Boolean).join(", ")}
                      onPointerDown={(ev) => { if (ev.pointerType === "mouse" && ev.button === 0) paint([{ id: e.id, d }]); }}
                      onPointerEnter={(ev) => { if (ev.pointerType === "mouse" && ev.buttons === 1) paint([{ id: e.id, d }]); }}
                      onClick={() => paint([{ id: e.id, d }])}>
                      {month ? (d.leave ? t("mark.leave") : p.off ? t("mark.weekly_off") : id ? short.get(id) : "–") : <><b>{text}</b>{s && !d.leave && <small>{s.start} – {s.end}</small>}</>}
                      {d.holiday && <em>{month ? t("mark.holiday") : d.holiday}</em>}</button></td>;
                  })}
                </tr>))}
            </tbody>
            <tfoot>{rows.map(([k, name]) => <tr key={k}><th scope="row" className="who">{name}</th>{dates.map((d) => <td key={d} className="d">{num(cover.get(d)?.get(k) ?? 0, loc)}</td>)}</tr>)}</tfoot>
          </table>
        </div>
        <p className="muted small" style={{ marginTop: "var(--s2)" }}>{t("roster.foot")}{data.total > data.employees.length ? ` ${t("roster.footPages")}` : ""}</p>
        <Pager page={page} pages={Math.max(1, Math.ceil(data.total / data.pageSize))} onPage={(p) => set({ page: String(p) })} />
      </>}
      {draft.size > 0 && <div className="savebar" role="status"><strong>{t("roster.unsaved", { n: draft.size })}</strong>
        <button type="button" className="btn" disabled={busy} onClick={() => void save()}>{t("roster.save")}</button><button type="button" className="btn quiet" disabled={busy} onClick={() => setDraft(new Map())}>{t("roster.discard")}</button></div>}
    </div>
  );
}

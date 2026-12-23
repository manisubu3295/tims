import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { api, type Day, type DayStatus, type Shift } from "../api";
import { LOCALE, useI18n } from "../i18n/i18n";
import { clock, hhmm, weekday } from "../format";

/* The parts every working screen shares: filters in one row, status pills, the day line, sortable headings. */

const PATHS = {
  search: "M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM12 12l3.5 3.5",
  left: "M11 3.5 5.5 9l5.5 5.5", right: "M7 3.5 12.5 9 7 14.5",
  close: "M4 4l10 10M14 4 4 14", star: "m9 2.5 2 4.2 4.5.6-3.3 3.1.8 4.6L9 12.8 5 15l.8-4.6L2.5 7.3 7 6.7z",
} as const;
export function Icon({ name, size = 18 }: { name: keyof typeof PATHS; size?: number }) {
  return <svg className="icon" width={size} height={size} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={PATHS[name]} /></svg>;
}

/** Filters live in the address, so Back works and a list can be reopened exactly. Changing one returns to page 1. */
export function useFilters() {
  const [params, setParams] = useSearchParams();
  const set = useCallback((patch: Record<string, string | null>) => setParams((old) => {
    const n = new URLSearchParams(old);
    if (!("page" in patch)) n.delete("page");
    for (const [k, v] of Object.entries(patch)) v ? n.set(k, v) : n.delete(k);
    return n;
  }), [setParams]);
  return { params, get: (k: string) => params.get(k) ?? "", set };
}

/** Finds as you type; no button to press. */
export function SearchBox({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const { t } = useI18n();
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  useEffect(() => {
    if (text.trim() === value) return;
    const h = setTimeout(() => onChange(text.trim()), 250);
    return () => clearTimeout(h);
    // only typing starts the wait, not a new onChange from the parent
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);
  return (
    <div className="search">
      <Icon name="search" size={16} />
      <input type="text" role="searchbox" aria-label={label} placeholder={label} value={text} onChange={(e) => setText(e.target.value)} />
      {text && <button type="button" aria-label={t("kit.clear")} onClick={() => { setText(""); onChange(""); }}><Icon name="close" size={14} /></button>}
    </div>
  );
}

export function Pick({ label, value, onChange, children }: { label: string; value: string; onChange: (v: string) => void; children: ReactNode }) {
  return <select className="pick-filter" aria-label={label} data-on={value ? true : undefined} value={value} onChange={(e) => onChange(e.target.value)}>{children}</select>;
}

/** Department and site, offered only when employees have them. "-" stands for people with none. */
export function GroupFilters({ department, site, onChange }: { department: string; site: string; onChange: (p: { department?: string; site?: string }) => void }) {
  const { t } = useI18n();
  const [g, setG] = useState<{ departments: string[]; sites: string[] }>({ departments: [], sites: [] });
  useEffect(() => { api<typeof g>("GET", "/settings/people-groups").then(setG).catch(() => {}); }, []);
  return (
    <>
      {g.departments.length > 0 && <Pick label={t("reports.col_department")} value={department} onChange={(v) => onChange({ department: v })}>
        <option value="">{t("kit.allDepartments")}</option>{g.departments.map((d) => <option key={d} value={d}>{d}</option>)}<option value="-">{t("kit.noDepartment")}</option></Pick>}
      {g.sites.length > 0 && <Pick label={t("employees.site")} value={site} onChange={(v) => onChange({ site: v })}>
        <option value="">{t("kit.allSites")}</option>{g.sites.map((d) => <option key={d} value={d}>{d}</option>)}<option value="-">{t("kit.noSite")}</option></Pick>}
    </>
  );
}

/** Back and forward by a day, week or month, around a date control or a name. */
export function Stepper({ previous, next, onPrevious, onNext, nextDisabled, children }:
  { previous: string; next: string; onPrevious: () => void; onNext: () => void; nextDisabled?: boolean; children?: ReactNode }) {
  return (
    <div className="stepper">
      <button type="button" aria-label={previous} title={previous} onClick={onPrevious}><Icon name="left" size={16} /></button>
      {children}
      <button type="button" aria-label={next} title={next} disabled={nextDisabled} onClick={onNext}><Icon name="right" size={16} /></button>
    </div>
  );
}

export type Tone = "present" | "late" | "absent" | "check" | "leave" | "off" | "waiting" | "good";
export const TONE: Record<DayStatus, Tone> = { present: "present", half_day: "present", absent: "absent", exception: "check", waiting: "waiting", weekly_off: "off", holiday: "off", leave: "leave", not_employed: "off" };
export function Pill({ tone, children }: { tone: Tone; children: ReactNode }) { return <span className={`pill t-${tone}`}>{children}</span>; }

/** A heading that sorts. The first press sorts the way that is useful for that column. */
export function SortTh({ by, sort, dir, first = "asc", onSort, className, children }:
  { by: string; sort: string; dir: string; first?: "asc" | "desc"; onSort: (by: string, dir: "asc" | "desc") => void; className?: string; children: ReactNode }) {
  const on = sort === by;
  return (
    <th className={className} aria-sort={on ? (dir === "desc" ? "descending" : "ascending") : "none"}>
      <button type="button" className="sort" onClick={() => onSort(by, on ? (dir === "desc" ? "asc" : "desc") : first)}>
        {children}<span aria-hidden="true" data-dir={on ? dir || "asc" : undefined} />
      </button>
    </th>
  );
}

export function Initials({ name, large }: { name: string; large?: boolean }) {
  // whole letters, so a Tamil consonant keeps its vowel sign
  const first = (w: string) => { for (const s of new Intl.Segmenter("ta", { granularity: "grapheme" }).segment(w)) return s.segment; return ""; };
  const words = name.trim().split(/\s+/).filter(Boolean);
  return <span className={large ? "initials large" : "initials"} aria-hidden="true">{(first(words[0] ?? "") + (words.length > 1 ? first(words.at(-1)!) : "")).toUpperCase() || "–"}</span>;
}

/* ---------- the day line: hours worked, drawn against the shift ---------- */

/** Minutes from midnight of `date`; past 1440 on the next morning. */
export function minutesOn(at: string, date: string): number {
  const days = Math.round((Date.parse(`${at.slice(0, 10)}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
  return days * 1440 + Number(at.slice(11, 13)) * 60 + Number(at.slice(14, 16));
}
const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
export function shiftSpan(d: Day, shifts: Map<string, Shift>): [number, number] | null {
  const list = d.shiftIds.map((i) => shifts.get(i)).filter((s): s is Shift => !!s).map((s): [number, number] => [hm(s.start), hm(s.end) + (s.crossesMidnight ? 1440 : 0)]);
  return list.length ? [Math.min(...list.map((x) => x[0])), Math.max(...list.map((x) => x[1]))] : null;
}
/** One scale for every row on the page, in whole hours, so lines can be compared down the column. */
export function dayScale(days: Day[], shifts: Map<string, Shift>): [number, number] {
  const at: number[] = [];
  for (const d of days) {
    const s = shiftSpan(d, shifts);
    if (s) at.push(...s);
    if (d.firstIn) at.push(minutesOn(d.firstIn, d.date));
    if (d.lastOut) at.push(minutesOn(d.lastOut, d.date));
  }
  if (!at.length) return [360, 1320];
  return [Math.floor((Math.min(...at) - 20) / 60) * 60, Math.ceil((Math.max(...at) + 20) / 60) * 60];
}
export function DayLine({ d, shifts, scale }: { d: Day; shifts: Map<string, Shift>; scale: [number, number] }) {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const [a, b] = scale, pos = (m: number) => `${(Math.min(Math.max((m - a) / (b - a), 0), 1) * 100).toFixed(2)}%`;
  const box = (x: number, y: number) => ({ left: pos(x), width: `${(Math.max(0, Math.min(y, b) - Math.max(x, a)) / (b - a) * 100).toFixed(2)}%` });
  const s = shiftSpan(d, shifts), i = d.firstIn ? minutesOn(d.firstIn, d.date) : null, o = d.lastOut ? minutesOn(d.lastOut, d.date) : null;
  const end = o !== null && s && d.otMinutes > 0 ? Math.min(o, Math.max(s[1], i ?? 0)) : o;
  const words = [i !== null && `${t("att.in")} ${clock(d.firstIn, loc, d.date)}`, o !== null && `${t("att.out")} ${clock(d.lastOut, loc, d.date)}`,
    d.lateMinutes > 0 && `${t("att.late")} ${t("att.minutes", { n: d.lateMinutes })}`, d.otMinutes > 0 && `${t("att.ot")} ${hhmm(d.otMinutes)}`].filter(Boolean).join(", ");
  // the same times are written in the columns beside it
  return (
    <span className="dayline" title={words || undefined} aria-hidden="true">
      {s && <i className="l-shift" style={box(s[0], s[1])} />}
      {s && i !== null && d.lateMinutes > 0 && <i className="l-late" style={box(s[0], i)} />}
      {i !== null && end !== null && <i className="l-work" style={box(i, end)} />}
      {end !== null && o !== null && o > end && <i className="l-ot" style={box(end, o)} />}
      {i !== null && o === null && <i className="l-dot" style={{ left: pos(i) }} />}
      {o !== null && i === null && <i className="l-dot" style={{ left: pos(o) }} />}
    </span>
  );
}
export function DayScale({ scale }: { scale: [number, number] }) {
  const [a, b] = scale, step = b - a > 960 ? 240 : 180, marks: number[] = [];
  for (let m = Math.ceil(a / step) * step; m <= b; m += step) marks.push(m);
  return <span className="dayscale" aria-hidden="true">{marks.map((m) => <i key={m} style={{ left: `${((m - a) / (b - a)) * 100}%` }}>{String((m / 60) % 24).padStart(2, "0")}</i>)}</span>;
}

/* ---------- attendance over the last two weeks ---------- */

export interface DayCount { date: string; employees: number; present: number; late: number; absent: number; leave: number; off: number; exception: number; waiting: number }

/** One column per day, everyone in it: on time, late, absent. Each column opens its day; the same figures are in a hidden table. */
export function Trend({ days }: { days: DayCount[] }) {
  const { t, lang } = useI18n(), loc = LOCALE[lang];
  const [at, setAt] = useState<number | null>(null);
  const most = Math.max(1, ...days.map((d) => d.present + d.absent));
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000].find((s) => most / s <= 4) ?? 10_000, top = Math.ceil(most / step) * step;
  const pct = (n: number) => `${(n / top) * 100}%`;
  const h = at === null ? null : days[at]!;
  return (
    <div className="trend">
      <ul className="key">{(["present", "late", "absent"] as const).map((k) => <li key={k}><i className={`dot t-${k}`} />{t(k === "present" ? "kit.onTime" : `home.${k}`)}</li>)}</ul>
      <div className="plot" onMouseLeave={() => setAt(null)}>
        <div className="grid" aria-hidden="true">{Array.from({ length: Math.round(top / step) + 1 }, (_, i) => <span key={i} style={{ bottom: pct(i * step) }}>{(i * step).toLocaleString(loc)}</span>)}</div>
        <div className="cols">
          {days.map((d, i) => {
            const quiet = d.present + d.absent === 0;
            return (
              <Link key={d.date} to={`/attendance/day?date=${d.date}`} data-on={at === i || undefined} onMouseEnter={() => setAt(i)} onFocus={() => setAt(i)} onBlur={() => setAt(null)}
                aria-label={`${weekday(d.date, loc, true)}: ${quiet ? t(d.off ? "status.weekly_off" : "status.waiting") : `${t("home.present")} ${d.present}, ${t("home.late")} ${d.late}, ${t("home.absent")} ${d.absent}`}`}>
                <span className="col">
                  {d.absent > 0 && <i className="t-absent" style={{ height: pct(d.absent) }} />}
                  {d.late > 0 && <i className="t-late" style={{ height: pct(d.late) }} />}
                  {d.present - d.late > 0 && <i className="t-present" style={{ height: pct(d.present - d.late) }} />}
                </span>
                <span className="day"><b>{Number(d.date.slice(8))}</b>{new Date(`${d.date}T00:00:00Z`).toLocaleDateString(loc, { timeZone: "UTC", weekday: "narrow" })}</span>
              </Link>
            );
          })}
        </div>
        {h && <div className="tip" data-left={at! > days.length / 2 || undefined} style={at! > days.length / 2 ? { right: `${((days.length - at!) / days.length) * 100}%` } : { left: `${((at! + 1) / days.length) * 100}%` }}>
          <strong>{weekday(h.date, loc, true)}</strong>
          {h.present + h.absent === 0 ? <span>{t(h.off ? "status.weekly_off" : "status.waiting")}</span> : ([["present", "kit.onTime", h.present - h.late], ["late", "home.late", h.late], ["absent", "home.absent", h.absent], ["leave", "home.onLeave", h.leave], ["check", "status.exception", h.exception]] as const)
            .filter(([k, , n]) => n > 0 || k === "present" || k === "absent").map(([k, l, n]) => <span key={k}><i className={`dot t-${k}`} />{t(l)}<b>{n.toLocaleString(loc)}</b></span>)}
        </div>}
      </div>
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { api, type EmployeeRow } from "../api";
import { useAuth } from "../auth";
import { useI18n } from "../i18n/i18n";
import { REPORT_KINDS } from "../pages/Reports";
import { Icon, Initials } from "./kit";

interface Hit { to: string; label: string; sub?: string; person?: boolean }

/** Ctrl+K from anywhere: a person, a page or a report, all from the keyboard. */
export function Finder() {
  const { t } = useI18n();
  const { can, simple } = useAuth();
  const go = useNavigate();
  const box = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false), [q, setQ] = useState(""), [people, setPeople] = useState<EmployeeRow[]>([]), [at, setAt] = useState(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); if (!document.querySelector("dialog[open]")) setOpen(true); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    const d = box.current;
    if (open && d && !d.open) { setQ(""); setAt(0); d.showModal(); }
    if (!open && d?.open) d.close();
  }, [open]);
  useEffect(() => {
    const text = q.trim();
    if (!open || !text) { setPeople([]); return; }
    let stale = false;
    const h = setTimeout(() => { api<{ employees: EmployeeRow[] }>("GET", `/employees?pageSize=6&q=${encodeURIComponent(text)}`).then((r) => { if (!stale) setPeople(r.employees); }).catch(() => {}); }, 150);
    return () => { stale = true; clearTimeout(h); };
  }, [q, open]);

  const pages = useMemo<Hit[]>(() => {
    const p = (to: string, label: string, sub?: string): Hit => ({ to, label: t(label), sub: sub && t(sub) });
    const reports = can("reports.view") ? REPORT_KINDS.filter((k) => !simple || k !== "compare").map((k) => p(`/reports?kind=${k}`, `reports.kind_${k}`, "nav.reports")) : [];
    if (simple) return [p("/attendance/check", "nav.corrections"), p("/machines/upload", "machines.upload"), ...reports];
    return [
      p("/attendance/day", "att.tabDay", "nav.attendance"), p("/attendance/week", "att.tabWeek", "nav.attendance"), p("/attendance/month", "att.tabMonth", "nav.attendance"),
      p("/attendance/roster", "att.tabRoster", "nav.attendance"), p("/attendance/check", "att.tabCheck", "nav.attendance"), p("/attendance/approve", "att.tabApprove", "nav.attendance"), p("/attendance/punches", "att.tabPunches", "nav.attendance"),
      p("/machines", "nav.machines"), ...(can("punches.import") ? [p("/machines/upload", "machines.upload", "nav.machines")] : []),
      p("/settings/employees", "settings.employees", "nav.settings"), p("/settings/shifts", "settings.shifts", "nav.settings"), p("/settings/rules", "settings.rules", "nav.settings"), p("/settings/leave", "settings.leave", "nav.settings"),
      ...(can("salary.view") ? [p("/salary", "salary.runs", "nav.salary"), p("/salary/people", "salary.people", "nav.salary"), p("/salary/summary", "summary.title", "nav.salary")] : []),
      ...(can("backup.manage") ? [p("/settings/backup", "settings.backup", "nav.settings")] : []),
      ...reports,
    ];
  }, [t, can, simple]);
  const text = q.trim().toLowerCase();
  const found = text ? pages.filter((p) => `${p.label} ${p.sub ?? ""}`.toLowerCase().includes(text)).slice(0, 7) : pages.slice(0, 7);
  const hits: Hit[] = [...people.map((e) => ({ to: `/people/${e.id}`, label: e.nameMissing ? e.code : e.name, sub: [e.code, e.department].filter(Boolean).join(", "), person: true })), ...found];
  const chosen = Math.min(at, hits.length - 1);
  const choose = (h?: Hit) => { if (h) { setOpen(false); go(h.to); } };

  return (
    <>
      <button type="button" className="finder-open" onClick={() => setOpen(true)}><Icon name="search" size={16} /><span>{t("kit.find")}</span><kbd>Ctrl K</kbd></button>
      <dialog ref={box} className="finder" aria-label={t("kit.find")} onClose={() => setOpen(false)} onClick={(e) => { if (e.target === box.current) setOpen(false); }}>
        {open && <div>
          <div className="finder-box"><Icon name="search" />
            <input autoFocus role="combobox" aria-expanded="true" aria-controls="finder-list" aria-activedescendant={hits[chosen] ? `find-${chosen}` : undefined} aria-label={t("kit.find")} placeholder={t("kit.findHint")}
              value={q} onChange={(e) => { setQ(e.target.value); setAt(0); }} onKeyDown={(e) => {
                if (e.key === "ArrowDown") { e.preventDefault(); setAt(Math.min(chosen + 1, hits.length - 1)); }
                else if (e.key === "ArrowUp") { e.preventDefault(); setAt(Math.max(chosen - 1, 0)); }
                else if (e.key === "Enter") { e.preventDefault(); choose(hits[chosen]); }
              }} />
          </div>
          <ul id="finder-list" role="listbox" aria-label={t("kit.find")}>
            {hits.map((h, i) => (
              <li key={h.to} id={`find-${i}`} role="option" aria-selected={i === chosen} onMouseMove={() => setAt(i)} onClick={() => choose(h)}>
                {h.person ? <Initials name={h.label} /> : <Icon name="right" size={14} />}<span>{h.label}</span>{h.sub && <small>{h.sub}</small>}
              </li>
            ))}
          </ul>
          {!hits.length && <p className="muted finder-none">{t("kit.findNone")}</p>}
        </div>}
      </dialog>
    </>
  );
}

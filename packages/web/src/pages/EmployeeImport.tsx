import { useState } from "react";
import { api, pickerTypes, uploadFile } from "../api";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { download, toXlsx, type Table } from "../export";
import { day, num } from "../format";
import { LOCALE, useI18n } from "../i18n/i18n";

const FIELDS = ["code", "name", "department", "site", "payGroup", "joinedOn", "leftOn"] as const;
type FieldName = (typeof FIELDS)[number];
type Columns = Record<FieldName, number | null>;
interface Look { containers: { name: string; rows: number }[]; container: string | null; width: number; headerRow: number; columns: Columns; dateOrder: "DMY" | "MDY" | "YMD"; rows: string[][]; total: number }
interface Check { add: number; update: number; same: number; problemCount: number; problems: { row: number; code: string; problem: string; value: string }[];
  sample: { row: number; code: string; isNew: boolean; changes: { field: FieldName; from: string | null; to: string }[] }[] }
type Listed = Record<Exclude<FieldName, never>, string | null>;

/** The list as Excel, with the headings the import knows, so it can be filled in and brought back. */
export async function downloadEmployees(t: (k: string) => string) {
  const r = await api<{ employees: Listed[] }>("GET", "/employees/export");
  const table: Table = { title: t("settings.employees"), subtitle: "", plain: true, columns: FIELDS.map((f) => ({ label: t(`employees.${f}`), kind: "text" })),
    rows: r.employees.map((e) => FIELDS.map((f) => e[f] ?? "")) };
  download(toXlsx(table), "employees.xlsx");
}

/** Add and update employees from Excel or CSV: choose the file, match columns, look at what changes, save. */
export function EmployeeImport({ onClose, onDone }: { onClose: () => void; onDone: (message: string) => void }) {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const [file, setFile] = useState<File | null>(null);
  const [id, setId] = useState("");
  const [look, setLook] = useState<Look | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(null); try { await fn(); } catch (e) { setError(e); } finally { setBusy(false); } };
  const body = () => ({ headerRow: look!.headerRow, columns: look!.columns, dateOrder: look!.dateOrder, ...(look!.container ? { container: look!.container } : {}) });
  const heading = (i: number) => (look!.headerRow >= 0 ? look!.rows[look!.headerRow]?.[i]?.trim() : "") || t("employees.columnN", { n: i + 1 });
  const show = (f: FieldName, v: string | null) => (v ? (f === "joinedOn" || f === "leftOn" ? day(v, loc) : v) : t("employees.emptyValue"));

  return (
    <Dialog open onClose={onClose} title={t("employees.importTitle")}>
      {!look && (
        <form className="form" onSubmit={(e) => { e.preventDefault(); if (file) void run(async () => { const r = await uploadFile<Look & { id: string }>("/employees/import", file, () => {}); setId(r.id); setLook(r); }); }}>
          <p>{t("employees.importHelp")}</p>
          <div><button type="button" className="btn link" onClick={() => void run(() => downloadEmployees(t))}>{t("employees.download")}</button></div>
          <div className="field"><label htmlFor="emp-file">{t("upload.file")}</label><span className="hint" id="emp-file-hint">{t("employees.importFileHint")}</span>
            <input id="emp-file" type="file" accept={pickerTypes(".xlsx,.xlsm,.csv,.txt")} aria-describedby="emp-file-hint" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></div>
          <ErrorNotice error={error} />
          <div className="actions"><button className="btn" type="submit" disabled={!file || busy}>{t("common.continue")}</button><button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button></div>
        </form>
      )}
      {look && !check && (
        <form className="form" onSubmit={(e) => { e.preventDefault(); void run(async () => setCheck(await api<Check>("POST", `/employees/import/${id}/check`, body()))); }}>
          <p>{t("employees.matchHelp", { n: num(look.total, loc) })}</p>
          {look.containers.length > 1 && (
            <div className="field"><label htmlFor="emp-sheet">{t("employees.sheet")}</label>
              <select id="emp-sheet" value={look.container ?? ""} disabled={busy} onChange={(e) => { const c = e.target.value; void run(async () => setLook(await api<Look>("POST", `/employees/import/${id}/sheet`, { container: c }))); }}>
                {look.containers.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}</select></div>
          )}
          <Field label={t("employees.headingRow")} hint={t("employees.headingRowHint")} type="number" min={0} max={20} value={String(look.headerRow + 1)}
            onChange={(e) => setLook({ ...look, headerRow: Math.min(20, Math.max(0, Number(e.target.value) || 0)) - 1 })} />
          {FIELDS.map((f) => (
            <div className="field" key={f}><label htmlFor={`emp-col-${f}`}>{t(`employees.${f}`)}</label>
              <select id={`emp-col-${f}`} value={look.columns[f] ?? ""} onChange={(e) => setLook({ ...look, columns: { ...look.columns, [f]: e.target.value === "" ? null : Number(e.target.value) } })}>
                <option value="">{t(f === "code" ? "employees.choose" : "employees.notInFile")}</option>
                {Array.from({ length: look.width }, (_, i) => <option key={i} value={i}>{heading(i)}</option>)}
              </select></div>
          ))}
          {(look.columns.joinedOn !== null || look.columns.leftOn !== null) && (
            <div className="field"><label htmlFor="emp-order">{t("employees.dateOrder")}</label>
              <select id="emp-order" value={look.dateOrder} onChange={(e) => setLook({ ...look, dateOrder: e.target.value as Look["dateOrder"] })}>
                {(["DMY", "MDY", "YMD"] as const).map((o) => <option key={o} value={o}>{t(`employees.order_${o}`)}</option>)}</select></div>
          )}
          <ErrorNotice error={error} />
          <div className="actions"><button className="btn" type="submit" disabled={busy || look.columns.code === null}>{t("common.continue")}</button><button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button></div>
        </form>
      )}
      {look && check && (
        <div className="form">
          <p><strong>{t("employees.importCounts", { add: num(check.add, loc), update: num(check.update, loc), same: num(check.same, loc) })}</strong></p>
          <p className="muted small">{t("employees.importNote")}</p>
          {check.problemCount > 0 && (
            <Notice>{t("employees.importProblems", { n: num(check.problemCount, loc) })}
              <ul className="plain small">{check.problems.slice(0, 20).map((p) => <li key={p.row}>{t("employees.rowN", { n: p.row })}{p.code ? `, ${p.code}` : ""}: {t(`employees.problem_${p.problem}`, { value: p.value })}</li>)}</ul></Notice>
          )}
          {check.sample.length > 0 && (
            <ul className="history">{check.sample.map((c) => (
              <li key={c.row}><span><strong>{c.code}</strong> {c.isNew && <span className="tag">{t("employees.isNew")}</span>}</span>
                {c.changes.map((x) => <span className="sub" key={x.field}>{t(`employees.${x.field}`)}: {c.isNew ? show(x.field, x.to) : t("employees.fromTo", { from: show(x.field, x.from), to: show(x.field, x.to) })}</span>)}</li>
            ))}</ul>
          )}
          {check.sample.length < check.add + check.update && <p className="muted small">{t("employees.sampleOnly", { n: num(check.sample.length, loc) })}</p>}
          <ErrorNotice error={error} />
          <div className="actions">
            <button className="btn" disabled={busy || check.add + check.update === 0} onClick={() => void run(async () => {
              const r = await api<{ added: number; updated: number; leftOut: number }>("POST", `/employees/import/${id}/apply`, body());
              onDone(t("employees.imported", { add: num(r.added, loc), update: num(r.updated, loc) }) + (r.leftOut ? ` ${t("employees.leftOut", { n: num(r.leftOut, loc) })}` : ""));
            })}>{t("employees.importSave")}</button>
            <button className="btn quiet" onClick={() => { setCheck(null); setError(null); }}>{t("common.back")}</button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

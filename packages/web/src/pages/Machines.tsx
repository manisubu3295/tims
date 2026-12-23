import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { api, type ImportRow, type MachineRow } from "../api";
import { useAuth } from "../auth";
import { LOCALE, useI18n } from "../i18n/i18n";
import { Dialog, ErrorNotice, Field, Notice } from "../components/ui";
import { Systems, type ReaderStatus } from "./Reading";
import { Pill } from "../components/kit";
import { addDays, day, instant, num, today, wallClock } from "../format";

/** Machines: every machine with its last punch and count, so a silent one is easy to see; and the upload path. */
export function Machines() {
  const { t, lang } = useI18n();
  const loc = LOCALE[lang];
  const { can } = useAuth();
  const [machines, setMachines] = useState<MachineRow[] | null>(null);
  const [imports, setImports] = useState<ImportRow[]>([]);
  const [status, setStatus] = useState<ReaderStatus | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState<MachineRow | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, i, s] = await Promise.all([api<{ machines: MachineRow[] }>("GET", "/machines"), api<{ imports: ImportRow[] }>("GET", "/imports?pageSize=10"), api<ReaderStatus>("GET", "/sources/status")]);
      setMachines(m.machines); setImports(i.imports); setStatus(s); setError(null);
    } catch (e) { setError(e); }
  }, []);
  useEffect(() => { void load(); const every = setInterval(() => { if (!document.hidden) void load(); }, 15_000); return () => clearInterval(every); }, [load]);

  const upload = can("punches.import") && <Link className="btn" to="/machines/upload">{t("machines.upload")}</Link>;
  if (!machines) return <section><ErrorNotice error={error} />{!error && <p className="muted" role="status">{t("app.loading")}</p>}</section>;

  if (machines.length === 0) {
    return (
      <section>
        <h1 className="lead">{t("machines.emptyLead")}</h1>
        <p className="lead-help">{t("machines.emptyHelp")}</p>
        <div className="actions" style={{ marginTop: "var(--s5)" }}>{upload || <p className="muted">{t("machines.askHr")}</p>}</div>
        {status && (can("machines.manage") || status.sources.length > 0) && <Systems status={status} onChanged={load} />}
      </section>
    );
  }

  const inUse = machines.filter((m) => m.status === "included");
  // quiet while others are punching: more than two days behind the latest punch anywhere
  const quiet = (m: MachineRow) => m.status === "included" && !!latest && (!m.lastPunch || m.lastPunch.slice(0, 10) < addDays(latest.slice(0, 10), -2));
  const latest = machines.reduce<string | null>((a, m) => (m.lastPunch && (!a || m.lastPunch > a) ? m.lastPunch : a), null);
  return (
    <section>
      <div className="page-head">
        <div>
          <h1 className="lead">{t("machines.lead", { n: machines.filter((m) => m.status === "included").length })}</h1>
          <p className="lead-help">{latest ? t("machines.latest", { when: wallClock(latest, loc) }) : t("machines.noPunches")}</p>
        </div>
        {upload}
      </div>
      {message && <Notice kind="success">{message}</Notice>}
      <ErrorNotice error={error} />
      <dl className="strip" style={{ marginBottom: "var(--s4)" }}>
        <div><dt>{t("machines.inUse")}</dt><dd>{num(inUse.length, loc)}</dd></div>
        <div><dt>{t("machines.quiet")}</dt><dd>{num(machines.filter(quiet).length, loc)}</dd></div>
        <div><dt>{t("machines.ignored")}</dt><dd>{num(machines.length - inUse.length, loc)}</dd></div>
        <div><dt>{t("machines.punches")}</dt><dd>{num(machines.reduce((n, m) => n + m.punches, 0), loc)}</dd></div>
      </dl>
      <div className="table-wrap">
        <table className="responsive">
          <thead><tr>
            <th>{t("machines.machine")}</th><th>{t("machines.system")}</th><th>{t("machines.lastPunch")}</th><th>{t("machines.complete")}</th><th className="num">{t("machines.punches")}</th><th>{t("machines.status")}</th>
            {can("machines.manage") && <th><span className="visually-hidden">{t("users.edit")}</span></th>}
          </tr></thead>
          <tbody>
            {machines.map((m) => (
              <tr key={m.id} data-disabled={m.status === "ignored"}>
                <td>{m.name} {!m.reviewed && <span className="tag">{t("reading.newMachine")}</span>}<span className="sub">{m.serial ? t("machines.serial", { serial: m.serial }) : t("machines.noSerial")}{m.site ? `, ${m.site}` : ""}</span></td>
                <td data-label={t("machines.system")}>{m.sourceName}</td>
                <td data-label={t("machines.lastPunch")}>{m.lastPunch ? wallClock(m.lastPunch, loc) : <span className="muted">{t("machines.never")}</span>}</td>
                <td data-label={t("machines.complete")}>{m.completeUntil ? wallClock(m.completeUntil, loc) : <span className="muted">{t("machines.never")}</span>}</td>
                <td className="num" data-label={t("machines.punches")}>{num(m.punches, loc)}</td>
                <td data-label={t("machines.status")}>{m.status === "ignored" ? <Pill tone="off">{t("machines.ignored")}</Pill> : quiet(m) ? <Pill tone="waiting">{t("machines.quiet")}</Pill> : <Pill tone="good">{t("machines.sending")}</Pill>}<span className="sub">{t(`machines.pairing_${m.pairing}`)}</span></td>
                {can("machines.manage") && <td><button className="btn quiet" onClick={() => { setMessage(null); setEditing(m); }} aria-label={`${t("users.edit")}: ${m.name}`}>{t("users.edit")}</button></td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {status && <Systems status={status} onChanged={load} />}
      {imports.length > 0 && (
        <div className="section">
          <h2>{t("machines.recentImports")}</h2>
          <div className="table-wrap">
            <table className="responsive">
              <thead><tr><th>{t("machines.when")}</th><th>{t("machines.file")}</th><th>{t("machines.added")}</th><th>{t("machines.alreadyStored")}</th><th>{t("machines.by")}</th></tr></thead>
              <tbody>
                {imports.map((i) => (
                  <tr key={i.id}>
                    <td>{instant(i.finishedAt, loc)}</td>
                    <td data-label={t("machines.file")}>{i.fileName ?? "—"}<span className="sub">{i.sourceName}{i.firstPunch ? `, ${day(i.firstPunch, loc)} – ${day(i.lastPunch, loc)}` : ""}</span></td>
                    <td data-label={t("machines.added")}>{num(i.added, loc)}</td>
                    <td data-label={t("machines.alreadyStored")}>{num(i.alreadyStored, loc)}</td>
                    <td data-label={t("machines.by")}>{i.byName ?? t("machines.automatic")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {editing && <EditMachine machine={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setMessage(t("machines.saved")); void load(); }} />}
    </section>
  );
}

function EditMachine({ machine, onClose, onSaved }: { machine: MachineRow; onClose: () => void; onSaved: () => void }) {
  const { t, lang } = useI18n();
  const [name, setName] = useState(machine.name);
  const [site, setSite] = useState(machine.site ?? "");
  const [ignored, setIgnored] = useState(machine.status === "ignored");
  const [pairing, setPairing] = useState(machine.pairing);
  const [error, setError] = useState<unknown>(null);
  const [until, setUntil] = useState(today());
  const [reason, setReason] = useState("");
  async function save(e: FormEvent) {
    e.preventDefault();
    try { await api("PATCH", `/machines/${machine.id}`, { name: name.trim(), site: site.trim() || null, status: ignored ? "ignored" : "included", pairing }); onSaved(); }
    catch (err) { setError(err); }
  }
  async function complete() {
    setError(null);
    try { await api("POST", `/machines/${machine.id}/complete`, { until: `${until} 23:59:59`, reason: reason.trim() }); onSaved(); }
    catch (err) { setError(err); }
  }
  return (
    <Dialog open onClose={onClose} title={t("machines.editTitle")}>
      <form className="form" onSubmit={save} noValidate>
        {!machine.reviewed && <p className="muted small">{t("reading.newMachineHelp")}</p>}
        <Field label={t("machines.name")} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} required />
        <Field label={t("machines.site")} hint={t("machines.siteHint")} value={site} maxLength={80} onChange={(e) => setSite(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={ignored} onChange={(e) => setIgnored(e.target.checked)} />
          <span>{t("machines.ignore")}</span>
          <span className="hint small muted">{t("machines.ignoreHelp")}</span>
        </label>
        <fieldset className="radio-list">
          <legend>{t("machines.pairing")}</legend>
          {(["first_last", "alternate", "direction"] as const).map((x) => (
            <label className="radio" key={x}><input type="radio" name="pairing" checked={pairing === x} onChange={() => setPairing(x)} />
              <span>{t(`machines.pairing_${x}`)}</span><span className="hint">{t(`machines.pairingHint_${x}`)}</span></label>
          ))}
        </fieldset>
        <ErrorNotice error={error} />
        <div className="actions"><button className="btn" type="submit" disabled={!name.trim()}>{t("common.save")}</button><button className="btn quiet" type="button" onClick={onClose}>{t("common.cancel")}</button></div>
        <details className="more">
          <summary>{t("machines.completeTitle")}</summary>
          <div className="form" style={{ marginTop: "var(--s3)" }}>
            <p className="muted small">{t("machines.completeHelp", { when: machine.completeUntil ? wallClock(machine.completeUntil, LOCALE[lang]) : t("machines.never") })}</p>
            <Field label={t("machines.completeDay")} type="date" value={until} max={today()} onChange={(e) => setUntil(e.target.value)} />
            <Field label={t("day.reason")} hint={t("machines.completeReasonHint")} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />
            <div className="actions"><button type="button" className="btn quiet" disabled={!reason.trim() || !until} onClick={complete}>{t("machines.completeSave")}</button></div>
          </div>
        </details>
      </form>
    </Dialog>
  );
}

import { useEffect, useId, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { ApiError } from "../api";
import { LANGUAGES, LOCALE, hasKey, useI18n } from "../i18n/i18n";
import { BRAND } from "../brand";

/** Plain-words message for an error code; technical detail stays behind "Show details". */
export function useErrorText() {
  const { t, lang } = useI18n();
  return (e: unknown): string => {
    const err = e instanceof ApiError ? e : new ApiError("unexpected", 0, String(e));
    const d = (err.details ?? {}) as Record<string, unknown>;
    const vars: Record<string, string> = {};
    if (typeof d.until === "string") vars.time = new Date(d.until).toLocaleTimeString(LOCALE[lang], { hour: "2-digit", minute: "2-digit" });
    if (typeof d.reference === "string") vars.reference = d.reference;
    else if (err.code === "unexpected") vars.reference = `HTTP ${err.status}`;   // never an empty {reference}
    const key = `errors.${err.code}`;
    return hasKey(key) ? t(key, vars) : t("errors.unexpected", { reference: err.code });
  };
}

export function ErrorNotice({ error }: { error: unknown }) {
  const { t } = useI18n();
  const text = useErrorText();
  const [open, setOpen] = useState(false);
  if (!error) return null;
  const err = error instanceof ApiError ? error : new ApiError("unexpected", 0, String(error));
  const technical = JSON.stringify({ code: err.code, status: err.status, details: err.details }, null, 2);
  return (
    <div className="notice error" role="alert">
      <p>{text(err)}</p>
      <div className="details">
        <button type="button" className="btn link" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t("common.hideDetails") : t("common.showDetails")}
        </button>
        {open && <pre>{technical}</pre>}
      </div>
    </div>
  );
}

export function Notice({ kind = "info", children }: { kind?: "info" | "success"; children: ReactNode }) {
  return <div className={`notice ${kind === "success" ? "success" : ""}`} role="status">{children}</div>;
}

type FieldProps = InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string; problem?: string | null };
export function Field({ label, hint, problem, id, ...input }: FieldProps) {
  const auto = useId();
  const fid = id ?? auto;
  const hintId = hint ? `${fid}-hint` : undefined;
  const probId = problem ? `${fid}-problem` : undefined;
  return (
    <div className="field" data-invalid={problem ? "true" : undefined}>
      <label htmlFor={fid}>{label}</label>
      {hint && <span className="hint" id={hintId}>{hint}</span>}
      <input id={fid} aria-invalid={problem ? true : undefined}
        aria-describedby={[hintId, probId].filter(Boolean).join(" ") || undefined} {...input} />
      {problem && <span className="problem" id={probId}>{problem}</span>}
    </div>
  );
}

/** Native <dialog>: focus trap, Escape and backdrop come from the browser. */
export function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const { t } = useI18n();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} aria-labelledby={titleId} onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      {open && <div className="dialog-body"><h1 id={titleId}>{title}</h1>{children}
        {/* last in the page order, so opening a form still puts the cursor in its first field */}
        <button type="button" className="sheet-close" aria-label={t("common.close")} onClick={onClose}>
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M3 3l12 12M15 3L3 15" stroke="currentColor" strokeWidth="1.5" /></svg>
        </button>
      </div>}
    </dialog>
  );
}

/** A value shown once (recovery code, temporary password): large, selectable, with copy and print. */
export function SecretBox({ value, label }: { value: string; label: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="field">
      <span className="visually-hidden">{label}</span>
      <div className="secret" aria-label={label}>
        {value.split("-").map((g, i, all) => <span className="group" key={i}>{g}{i < all.length - 1 ? "-" : ""}</span>)}
      </div>
      <div className="actions no-print">
        <button type="button" className="btn quiet" onClick={async () => {
          try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* select by hand */ }
        }}>{copied ? t("common.copied") : t("common.copy")}</button>
        <button type="button" className="btn quiet" onClick={() => window.print()}>{t("common.print")}</button>
      </div>
    </div>
  );
}

export function LangSwitch({ onChange }: { onChange?: (l: "en" | "ta") => void }) {
  const { lang, setLang, t } = useI18n();
  return (
    <div className="lang-switch" role="group" aria-label={t("app.language")}>
      {LANGUAGES.map((l) => (
        <button key={l.code} type="button" lang={l.code} aria-pressed={lang === l.code}
          onClick={() => { setLang(l.code); onChange?.(l.code); }}>{l.name}</button>
      ))}
    </div>
  );
}

export function Solo({ children, steps }: { children: ReactNode; steps?: string }) {
  return (
    <div className="solo">
      <div className="solo-brand">
        <span className="brand"><img src="/logo.svg" alt="" /><span>{BRAND.productName}</span></span>
        <div className="solo-marks" aria-hidden="true">{Array.from({ length: 60 }, (_, i) => <i key={i} />)}</div>
      </div>
      <main className="solo-main" id="main">
        <div className="solo-top"><LangSwitch /></div>
        <div className="solo-inner">
          {steps && <p className="steps">{steps}</p>}
          {children}
        </div>
      </main>
    </div>
  );
}

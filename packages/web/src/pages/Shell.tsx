import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router";
import { api } from "../api";
import { useAuth } from "../auth";
import { useI18n } from "../i18n/i18n";
import { LangSwitch } from "../components/ui";
import { BRAND } from "../brand";

/** One line drawing per menu item, 18 px, in the colour of its text. */
const ICON = {
  home: "M3 8.5 9 3l6 5.5V15H3zM7 15v-4h4v4",
  attendance: "M3 4h12v11H3zM3 7.5h12M6.5 2.5V5M11.5 2.5V5M6.5 11l2 1.8 3.2-3.3",
  salary: "M2.5 4.5h13v9h-13zM9 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM5 9h.01M13 9h.01",
  reports: "M4 2.5h7l3 3v10H4zM11 2.5v3h3M6.5 9h5M6.5 12h5",
  machines: "M5 2.5h8v13H5zM7.5 5h3v2.5h-3zM7.5 10.5h.01M10.5 10.5h.01M7.5 13h.01M10.5 13h.01",
  settings: "M2.5 5h6M12.5 5h3M2.5 13h3M9.5 13h6M10.5 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM7.5 15a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
} as const;

/** Only six menu items. Salary is listed only for people who may see it; the API enforces it regardless. */
const NAV = [
  { to: "/", key: "home", end: true },
  { to: "/attendance", key: "attendance" },
  { to: "/salary", key: "salary", needs: "salary.view" },
  { to: "/reports", key: "reports" },
  { to: "/machines", key: "machines" },
  { to: "/settings", key: "settings" },
] as const;

export function Shell() {
  const { t } = useI18n();
  const { state, signOut, can } = useAuth();
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  const [company, setCompany] = useState("");
  const signedIn = state.status === "signedIn";
  useEffect(() => {
    if (!signedIn) return;
    const read = () => { api<{ name: string }>("GET", "/settings/company").then((c) => setCompany(c.name)).catch(() => {}); };
    read();
    window.addEventListener("tims:company", read);        // sent by Settings, Company
    return () => window.removeEventListener("tims:company", read);
  }, [signedIn]);
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  if (state.status !== "signedIn") return null;
  const me = state.me;
  const language = <LangSwitch onChange={(l) => { void api("PUT", "/auth/me/language", { language: l }).catch(() => {}); }} />;

  return (
    <>
      <a className="skip" href="#main">{t("app.skipToContent")}</a>
      <div className="topbar">
        <span className="brand"><img src="/logo.svg" alt="" /><span>{BRAND.productName}</span></span>
        <button type="button" className="btn quiet" aria-expanded={open} aria-controls="sidebar" onClick={() => setOpen(true)}>{t("app.menu")}</button>
      </div>
      <div className="shell">
        {open && <div className="scrim" onClick={() => setOpen(false)} />}
        <aside className="sidebar" id="sidebar" data-open={open}>
          <div className="brand"><img src="/logo.svg" alt="" /><span>{BRAND.productName}</span></div>
          <nav className="nav" aria-label={t("app.menu")}>
            {NAV.filter((n) => !("needs" in n) || can(n.needs)).map((n) => (
              <NavLink key={n.to} to={n.to} end={"end" in n ? n.end : false}>
                <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={ICON[n.key]} /></svg>
                {t(`nav.${n.key}`)}</NavLink>
            ))}
          </nav>
          <div className="sidebar-foot">
            <span>{t("app.signedInAs", { name: me.displayName })}</span>
            {language}
            <NavLink className="help-link" to="/help">{t("guide.open")}</NavLink>
            <button type="button" className="btn link small" onClick={signOut}>{t("app.signOut")}</button>
            {open && <button type="button" className="btn link" onClick={() => setOpen(false)}>{t("app.closeMenu")}</button>}
          </div>
        </aside>
        <div>
          <header className="appbar">
            <span className="company">{company}</span>
            <div className="account">
              {language}
              <NavLink to="/help">{t("guide.open")}</NavLink>
              <span className="who">{me.displayName}</span>
              <button type="button" className="btn link" onClick={signOut}>{t("app.signOut")}</button>
            </div>
          </header>
          <main className="main" id="main" tabIndex={-1}>
            <div className="page"><Outlet /></div>
          </main>
        </div>
      </div>
    </>
  );
}

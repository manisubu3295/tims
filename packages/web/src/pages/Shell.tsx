import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router";
import { api } from "../api";
import { useAuth } from "../auth";
import { useI18n } from "../i18n/i18n";
import { LangSwitch } from "../components/ui";
import { BRAND } from "../brand";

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
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  if (state.status !== "signedIn") return null;
  const me = state.me;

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
              <NavLink key={n.to} to={n.to} end={"end" in n ? n.end : false}>{t(`nav.${n.key}`)}</NavLink>
            ))}
          </nav>
          <div className="sidebar-foot">
            <span>{t("app.signedInAs", { name: me.displayName })}</span>
            <LangSwitch onChange={(language) => { void api("PUT", "/auth/me/language", { language }).catch(() => {}); }} />
            <NavLink className="help-link" to="/help">{t("guide.open")}</NavLink>
            <button type="button" className="btn quiet" onClick={signOut}>{t("app.signOut")}</button>
            {open && <button type="button" className="btn link" onClick={() => setOpen(false)}>{t("app.closeMenu")}</button>}
          </div>
        </aside>
        <main className="main" id="main" tabIndex={-1}>
          <div className="page"><Outlet /></div>
        </main>
      </div>
    </>
  );
}

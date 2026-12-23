import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
// Bundled font: Latin + Tamil subsets, no network request.
import "@fontsource-variable/anek-tamil/index.css";
import "./styles.css";
import { applyBrand } from "./brand";
import { I18nProvider, useI18n } from "./i18n/i18n";
import { AuthProvider, useAuth } from "./auth";
import { ErrorNotice, Solo } from "./components/ui";
import { Setup } from "./pages/Setup";
import { ForcedPasswordChange, SignIn } from "./pages/SignIn";
import { Shell } from "./pages/Shell";
import { Home } from "./pages/Home";
import { Guide } from "./pages/Guide";
import { Salary } from "./pages/Salary";
import { PrintSummary } from "./pages/SalarySummary";
import { PrintPayslips, PrintRegister } from "./pages/SalaryPrint";
import { Account, Settings } from "./pages/Settings";
import { SystemSetup } from "./pages/Reading";
import { Machines } from "./pages/Machines";
import { Upload } from "./pages/Upload";
import { Attendance, CheckView } from "./pages/Attendance";
import { PrintReport, Reports } from "./pages/Reports";
import { Person } from "./pages/Person";

function App() {
  const { state, refresh } = useAuth();
  const { t } = useI18n();
  switch (state.status) {
    case "loading": return <Solo><p className="muted" role="status">{t("app.loading")}</p></Solo>;
    case "offline": return (
      <Solo>
        <ErrorNotice error={state.error} />
        <div className="actions"><button className="btn" onClick={() => void refresh()}>{t("common.continue")}</button></div>
      </Solo>
    );
    case "needsSetup": return <Setup />;
    case "signedOut": return <SignIn reason={state.reason} />;
    case "signedIn":
      if (state.me.mustChangePassword) return <ForcedPasswordChange />;
      return (
        <Routes>
          {state.me.permissions.includes("reports.view") && <Route path="print/report" element={<PrintReport />} />}
          {state.me.permissions.includes("salary.view") && <Route path="print/payslips" element={<PrintPayslips />} />}
          {state.me.permissions.includes("salary.view") && <Route path="print/register" element={<PrintRegister />} />}
          {state.me.permissions.includes("salary.view") && <Route path="print/summary" element={<PrintSummary />} />}
          {state.me.role === "supervisor" ? <Route element={<Shell />}>
            <Route path="reports" element={<Reports />} />
            <Route path="attendance/check" element={<section><CheckView /></section>} />
            <Route path="machines/upload" element={<Upload />} />
            <Route path="people/:id" element={<Person />} />
            <Route path="help" element={<Guide />} />
            <Route path="settings/account" element={<section><Account /></section>} />
            <Route path="*" element={<Navigate to="/reports" replace />} />
          </Route> : <Route element={<Shell />}>
            <Route index element={<Home />} />
            <Route path="attendance/*" element={<Attendance />} />
            <Route path="people/:id" element={<Person />} />
            {state.me.permissions.includes("salary.view") && <Route path="salary/*" element={<Salary />} />}
            {state.me.permissions.includes("reports.view") && <Route path="reports" element={<Reports />} />}
            <Route path="machines" element={<Machines />} />
            {state.me.permissions.includes("machines.manage") && <Route path="machines/system/:id" element={<SystemSetup />} />}
            {state.me.permissions.includes("punches.import") && <Route path="machines/upload" element={<Upload />} />}
            <Route path="help" element={<Guide />} />
            <Route path="settings/*" element={<Settings />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>}
        </Routes>
      );
  }
}

applyBrand();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <I18nProvider>
        <AuthProvider>
          <App />
        </AuthProvider>
      </I18nProvider>
    </BrowserRouter>
  </StrictMode>,
);

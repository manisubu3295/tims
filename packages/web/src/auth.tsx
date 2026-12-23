import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, onSignedOut, ApiError, type Me } from "./api";
import { useI18n } from "./i18n/i18n";

type State =
  | { status: "loading" }
  | { status: "needsSetup" }
  | { status: "signedOut"; reason?: string }
  | { status: "signedIn"; me: Me }
  | { status: "offline"; error: ApiError };

interface AuthCtx {
  state: State;
  refresh: () => Promise<void>;
  signedIn: (me: Me) => void;
  signOut: () => Promise<void>;
  can: (permission: string) => boolean;
  /** the small app for a Supervisor: reports, corrections, upload */
  simple: boolean;
}
const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ status: "loading" });
  const { setLang } = useI18n();

  const signedIn = useCallback((me: Me) => { setLang(me.language); setState({ status: "signedIn", me }); }, [setLang]);

  const refresh = useCallback(async () => {
    try {
      const s = await api<{ needsSetup: boolean }>("GET", "/setup/status");
      if (s.needsSetup) return setState({ status: "needsSetup" });
      const r = await api<{ user: Me }>("GET", "/auth/me");
      signedIn(r.user);
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 401) setState({ status: "signedOut" });
      else setState({ status: "offline", error: err });
    }
  }, [signedIn]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { const off = onSignedOut(() => setState({ status: "signedOut", reason: "not_signed_in" })); return () => { off(); }; }, []);

  const signOut = useCallback(async () => {
    try { await api("POST", "/auth/logout"); } catch { /* already signed out */ }
    setState({ status: "signedOut" });
  }, []);

  const can = useCallback((p: string) => state.status === "signedIn" && state.me.permissions.includes(p), [state]);

  return <Ctx.Provider value={{ state, refresh, signedIn, signOut, can, simple: state.status === "signedIn" && state.me.role === "supervisor" }}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useAuth outside AuthProvider");
  return c;
}

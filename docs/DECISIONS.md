# Decisions

Each entry: date, decision, reason.

| # | Date | Decision | Reason |
|---|---|---|---|
| 1 | 2026-12-22 | pnpm workspaces monorepo | Approved by owner; fast, strict dependency isolation. |
| 2 | 2026-12-22 | Installer: Inno Setup; services via WinSW | Both free for commercial use; Inno handles services and bundled PostgreSQL more simply than electron-builder NSIS. |
| 3 | 2026-12-22 | Access files read with `mdb-reader` 4.x (MIT) | Verified on the real eSSL file: opens without a password or Microsoft driver. |
| 4 | 2026-12-22 | Access dates read via UTC getters as local wall-clock time | `mdb-reader` labels Access dates as UTC; Access stores no zone. Converting would shift punches by 5 h 30 min (IST). |
| 5 | 2026-12-22 | Two shifts in one day under first-and-last pairing go to exceptions unless shifts are assigned | Owner approved; first-and-last pairing cannot separate two shifts from one long day. |
| 6 | 2026-12-22 | Client data folder outside repository; `*.mdb`, `*.accdb`, `*.bak`, `*.sql` git-ignored | Spec: never commit real client data. |
| 7 | 2026-12-22 | Ship PostgreSQL 19.0 (EDB Windows binaries zip, PostgreSQL licence) | Newest stable major available as binaries; zip is intended for bundling in another installer. |
| 8 | 2026-12-22 | Punch times stored as `timestamp without time zone`; server time zone set explicitly at install | `initdb` defaulted to the PC's zone; wall-clock punches must never depend on it. |
| 9 | 2026-12-22 | SQL Server via `tedious` (MIT) for SQL logins and named Windows logins (NTLM); current-account (integrated) login needs the C# helper | `tedious` has no SSPI; confirm in Phase 0 test 3. |
| 10 | 2026-12-22 | Electron 45 shell: contextIsolation, sandbox, no nodeIntegration, requests outside our origin cancelled | Spec security rules; spike window ready in 1.5 s. |
| 11 | 2026-12-22 | eSSL `AttendanceLogs.InTime/OutTime` are text; `1900-01-01` means empty | Found in the real file; needed only for the comparison report. |
| 12 | 2026-12-22 | Every import idempotent by (machine, enrolled number, punch time) | Crash test showed commits that land after the client loses the reply; a retry must add nothing. |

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
| 13 | 2026-12-22 | TypeScript 7, NestJS 12, React 19, Vite 8, Vitest 5, Drizzle 0.45 | Current stable versions; all MIT or Apache-2.0. TS 7 needs `moduleResolution: nodenext` (node10 removed). |
| 14 | 2026-12-22 | Nest dependencies injected with explicit `@Inject(...)` everywhere; no `emitDecoratorMetadata` | Works identically under tsc, Vitest and any bundler; no reflection surprises. |
| 15 | 2026-12-22 | Passwords hashed with scrypt (N=2^15, r=8, p=1) from Node's crypto | Standard slow algorithm, no native add-on to ship or rebuild. |
| 16 | 2026-12-22 | Sessions: random token in an HttpOnly SameSite=Strict cookie, only its SHA-256 stored; 30 min idle, 12 h absolute | Offline single-PC use; server-side expiry and instant sign-out on role change. |
| 17 | 2026-12-22 | Cross-site protection: state-changing API calls need header `x-tims-request: 1`; Host header must be our loopback address | Blocks forged requests and DNS-rebinding from web pages in the PC's browser. |
| 18 | 2026-12-22 | Admin adds users with a server-made temporary password that must be changed at first sign-in | HR staff never invent or share passwords for others; nothing to type twice. |
| 19 | 2026-12-22 | Database logins stored with DPAPI LocalMachine scope via built-in PowerShell | Installer (admin) and services (NetworkService) are different accounts, so CurrentUser scope cannot work; file ACL limits who can read it; copy to another PC is useless. |
| 20 | 2026-12-22 | Services: PostgreSQL via `pg_ctl register` (`TIMS-Database`), API via WinSW (`TIMS-API`), both NetworkService, restart on failure, API depends on database | Start in the right order after reboot; restart by themselves. |
| 21 | 2026-12-22 | Ports: first free from 55432 (database) and 55480 (application), saved in `C:\ProgramData\TIMS\config\app.json` | Never clash with an existing PostgreSQL or other software. |
| 22 | 2026-12-22 | Font: Hind Madurai (OFL), Latin + Tamil in one family, bundled | Spec: one bundled typeface with Tamil support; no web font requests. |
| 23 | 2026-12-22 | API dependencies staged with pnpm `node-linker=hoisted` | Default pnpm layout uses junctions with absolute paths that would point at the build machine. |

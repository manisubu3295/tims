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
| 24 | 2026-12-22 | (Superseded by #40) Spreadsheets read with `exceljs` 4.4 (MIT); old `.xls` refused with a clear "save as .xlsx or CSV" message | Only maintained MIT reader of `.xlsx`. Its dependency tree includes deprecated packages (fstream, glob 7, inflight, rimraf 2, uuid 8, lodash.isequal) used only for writing; we only read. Revisit if a replacement appears. |
| 25 | 2026-12-22 | File reading runs in a worker thread with a 180 s limit and a 1 GB heap cap; uploads capped at 512 MB and streamed to disk with a SHA-256 | Spec: parsing isolated with time and size limits. A damaged or huge file cannot hang or exhaust the API. |
| 26 | 2026-12-22 | Access password: the client's password is required and compared with the one stored in the file; never shown, logged or kept | `mdb-reader` opens Jet 4 files without the password. Reading without asking would bypass a password, which the spec forbids. |
| 27 | 2026-12-22 | Enrolled numbers: all-digit values lose leading zeros (`0007` = `7`); other values kept as written | eSSL, ZK exports and `attlog.dat` write the same number padded differently. |
| 28 | 2026-12-22 | Enrolled numbers belong to the attendance system ("source") that owns the machine; one machine has one owning source | Spec: never join numbers across systems automatically. A file read under another source still files punches under the machine's owner. |
| 29 | 2026-12-22 | Employees are created from a file's own user list only when exactly one record has the number; codes shared by two records go to HR; codes taken by another source's employee become a suggestion, never a link | Spec: match only when exactly one record fits. |
| 30 | 2026-12-22 | An employee code clash across sources gets a generated code `S{source no}-{number}` | Keeps every employee code unique without guessing they are the same person. |
| 31 | 2026-12-22 | Employees created from a file keep following the file until HR edits them; after an edit the file no longer changes them | HR's corrections are never overwritten by a later import. |
| 32 | 2026-12-22 | A name equal to the code or the number counts as no name | eSSL writes the code in the name field when none was entered (seen in the real file). |
| 33 | 2026-12-22 | Machines are found by serial number first, then by a remembered (source, vendor key) link, then by HR's choice; a chosen machine must belong to the source | Spec: identify the machine, not the file. eSSL devices 1, 2 and 15 have no usable serial. |
| 34 | 2026-12-22 | Raw punches are append-only (database trigger); delete is possible only inside a retention job that sets `tims.retention_delete` | Punches are evidence; Phase 8 retention needs a controlled path. |
| 35 | 2026-12-22 | Imports take a database-wide advisory lock and run in one transaction | Two people importing at once cannot interleave; a failure leaves nothing behind. |
| 36 | 2026-12-22 | Date ranges: week starts Monday; "current pay period" preset deferred to Phase 4 (pay periods); custom range checked against what the file covers | Indian workplaces mostly count Monday–Saturday; pay periods do not exist yet. |
| 37 | 2026-12-22 | `.sql` (MySQL dumps) and `.bak` (SQL Server backups) recognised but refused with "later update, export CSV for now"; planned for Phase 6 | Spec puts database connectors in Phase 6; the user is told what to do instead. |
| 38 | 2026-12-22 | eSSL `AttendanceLogs` not imported in Phase 2; the comparison report comes with timesheets (Phase 3) | Spec: never a source, only a comparison. Comparison needs our own timesheet first. |
| 39 | 2026-12-22 | Interface strings use a `key_one` variant when the count is exactly 1 | Avoids "1 people"/"1 punches" in English; Tamil keys mirror them so both files stay in step. |
| 40 | 2026-12-22 | RESOLVED (owner approved): `exceljs` replaced by an own `.xlsx` reader (`connectors/src/xlsx.ts`) on `fflate` 0.8 (MIT, no dependencies); supersedes #24 | `buffers` 0.1.1 (via exceljs → unzipper → binary) had no stated licence. Shipped API packages fell from 314 to 99. Cross-checked once against workbooks written by exceljs (both date systems: same values); 200,000 rows read in 2.7 s vs 9 s; parts over 400 MB refused (zip bombs). |
| 41 | 2026-12-23 | Salary formulas run in our own small language (`packages/formula`) on exact fractions; no `eval`, `Function` or `vm` | Spec. Money never passes through floating point, in the calculation, the screens or the files. |
| 42 | 2026-12-23 | A pay period is cut where a salary changes, and each part is priced at its own rate. Amounts that do not follow attendance use the last rate and raise a warning | Mid-period changes must be right for wages; for fixed amounts only HR knows what is right. |
| 43 | 2026-12-23 | Late changes are repriced from the saved input of the old payslip; only the difference is carried to the next run | The old rules and rates must apply to the old day, and an approved payslip never changes. |
| 44 | 2026-12-23 | Approval recalculates and compares with the net total the user saw | Nobody can approve figures they did not see. |
| 45 | 2026-12-23 | Weekly overtime is approved once per run | It belongs to a week, so there is no day on which to approve it. |
| 46 | 2026-12-23 | (Superseded by #50) Negative pay blocks approval | HR must skip an advance or change a line; TIMS never silently pays zero or carries a debt. |
| 47 | 2026-12-23 | The calendar-month split shares each payslip by paid days; the last month takes the rounding, so shares add up exactly | Spec: the run keeps the week whole, reports may split it. |
| 48 | 2026-12-23 | PDFs in the desktop app: a hidden window prints only our own `/print/` pages, reached through one preload function | Tamil needs Chromium's shaping; the page gets no other access to the PC. |
| 49 | 2026-12-23 | eSSL `AttendanceLogs` stored in its own table (`vendor_day`) and read only by the comparison report; numbers shared by two employees are left out | Spec: never a source. A separate table makes it impossible for timesheets to use it by accident. |
| 50 | 2026-12-23 | Owner's decision: pay never goes below zero and does not block approval. Deductions are cut to fit: advances first (balance kept), then one-offs, structure deductions, corrections. HR sees a warning with the amount not taken | Supersedes #46. Only a formula giving a negative earning still blocks, because that is a mistake in the setup. |
| 51 | 2026-12-23 | The reader is a separate process and service (`TIMS-Reader`) but lives in the `api` package (`agent-main.js`) | Spec suggests an `agent` package. Sharing the installed files avoids shipping every library twice; the processes are still independent. |
| 52 | 2026-12-23 | Tests of a source run in the reader through a job table, not in the API | Only the service's own access counts, not the user's window. |
| 53 | 2026-12-23 | A smaller file is refused twice and accepted the third time it is identical | Guards against damaged copies without blocking a real clean-up by the vendor for ever. |
| 54 | 2026-12-23 | A machine first seen by the reader is included at once and marked New for the Admin | Leaving its punches out until someone looks would show people as absent. |
| 55 | 2026-12-23 | SQL Server through `tedious` (MIT). Encryption is on; only the Admin can switch it off for an old server | Never falls back silently. |
| 56 | 2026-12-23 | Phase 6 (MySQL, dump files, SQL Server backups) skipped for now; Phase 7 first. Phase 9 (licence) not required now | Owner's decision. |
| 57 | 2026-12-23 | Backups are made by the application process. Their settings and state are files in the data folder, not rows in the database | They must survive a restore and be readable when the database is not. |
| 58 | 2026-12-23 | Backup file: `pg_dump` inside AES-256-GCM, key from the Admin's password by scrypt. It gets its final name only after the seal and a full read by `pg_restore` pass | A backup nobody has opened is not a backup. |
| 59 | 2026-12-23 | 14 nightly backups are kept, and separately the last 14 others (by hand, before a restore) | Pressing "Back up now" often must not push out the nightly ones. |
| 60 | 2026-12-23 | The second copy must be on another disk; a folder on the same disk is refused | It would be lost with the first copy. |
| 61 | 2026-12-23 | A restore loads beside the live database and swaps names at the end; the old database stays 7 days | A failed or cut-off restore leaves the working data as it was. |
| 62 | 2026-12-23 | Setup saves the database and moves the old program aside before copying new files; if the new version does not start, both come back | Spec: roll back if an upgrade fails. |
| 63 | 2026-12-23 | After a hard stop, the reader ends database helper processes left over from our own folder whose parent is gone | Found by the crash test: they can block every restart of the database until the PC is rebooted. |
| 64 | 2026-12-23 | Signing uses a certificate from the Windows store, named by `TIMS_SIGN_THUMBPRINT`; without one the build says NOT SIGNED | No key or password is ever in the repository or a log. |
| 65 | 2026-12-23 | The 72-hour and other stress runs are postponed; functions first | Owner's decision. |
| 66 | 2026-12-23 | Overtime limits warn and ask for approval; they never cut hours. The weekly limit is shown before approval and does not block it | Hours worked must stay visible; HR decides what is paid. |
| 67 | 2026-12-23 | Employee import matches by employee code only; empty cells change nothing; bad rows are left out and listed | A partly filled list must not wipe data. |
| 68 | 2026-12-23 | Suggested shifts are never saved by themselves | The spec asks for suggestions the Admin confirms. |
| 69 | 2026-12-23 | Rules for a department, site or person replace that group's earlier ones whole; an empty set from a date means back to everyone's rules | History stays, and stopping needs no deletion. |
| 70 | 2026-12-23 | Redesign as a business application: navy side menu, top bar, framed tables with fixed headings, side panels instead of pop-ups, grouped settings list. See docs/DESIGN.md | Owner's request: rich, enterprise, minimal. The spec's colours and limits (no gradients, no heavy shadows) are kept. |
| 71 | 2026-12-23 | Font: Anek Tamil (OFL), bundled, Latin + Tamil in one variable file | Supersedes #22. More weights than Hind Madurai, and its figures line up in columns. |
| 72 | 2026-12-23 | Every working screen redone: filters, sorting, Ctrl+K, employee page, four more reports. Kept reports are stored on the PC, with relative dates only | Owner's request after comparing with leading attendance products. The six menu items and the no-gradient rule stay. |
| 73 | 2026-12-23 | New role Supervisor with its own three-item menu; the Admin role is shown as IT Admin. HR and Viewer stay | Owner's request: the client sees only reports, corrections and upload. |
| 74 | 2026-12-23 | Roster and leave balances need their own permission (`attendance.plan`); approving overtime always needs `attendance.approve`, also as a single correction | A Supervisor corrects days but does not decide pay. |
| 75 | 2026-12-23 | A bulk correction is all or nothing, needs one reason, and only suggests times from the shift | Punches are never guessed without a person checking them. |
| 76 | 2026-12-23 | A planned roster day wins over shift assignments; a shift corrected for one day wins over the roster | The most specific choice by a person counts. |
| 77 | 2026-12-23 | Leave year is January to December; unused days are carried from a chosen first year | Without a first year, old empty years would create leave nobody earned. |

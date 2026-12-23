# Phase 1: Foundation

Pass mark: **installs on a clean offline Windows PC; admin can add an HR user.**

## What was built

| Part | Where | Notes |
|---|---|---|
| Repository | pnpm workspace, TypeScript 7 | `packages/domain`, `db`, `api`, `web`, `desktop`, `installer` |
| Brand in one file | `config/brand.json`, `config/logo.svg` | Name, colours, logo, publisher (blank until you fill it) |
| Built-in PostgreSQL 19 | `packages/installer/runtime/pg.mjs` | Own service `TIMS-Database`, localhost only, private port (first free from 55432), random passwords, data in `C:\ProgramData\TIMS` |
| Logins stored safely | `runtime/secret.mjs`, `db/src/connection.ts` | Windows data protection (machine scope); file readable only by SYSTEM, Administrators, NetworkService |
| Migrations | `packages/db/migrations/*.sql` | Plain SQL, each in a transaction, checksum-locked, run by the API on start |
| API | `packages/api` | NestJS 12 on Fastify, `/api/v1`, permission checked on every route, audit log |
| Sign-in and roles | `domain/src/auth.ts` | Admin / HR / Viewer, separate salary switch (never for Viewer), scrypt hashing, 5 failures → 15 min lock, 30 min idle / 12 h absolute sessions, one-time recovery code |
| Interface | `packages/web` | React 19 + Vite 8, English and Tamil, six menu items, 360 px and up, bundled Anek Tamil font |
| Window | `packages/desktop` | Electron 45: context isolation, sandbox, no Node, every request outside the local address cancelled |
| Installer | `packages/installer` | One offline `tims-setup.exe` (Inno Setup 7): checks 64-bit Windows 10/11 and 8 GB, installs services, asks before deleting data on uninstall |

## Tests run by me (this PC, no admin rights)

| Test | Result |
|---|---|
| Domain rules (roles, passwords, lockout, sessions, recovery code) | 11/11 pass |
| Migrations (apply once, refuse edited file, full rollback, append-only audit, viewer-no-salary in DB) | 6/6 pass |
| API end to end (setup, sign-in, forced password change, permissions in API, lockout, reset, disable, idle expiry, recovery, audit without secrets) | 18/18 pass |
| Language files (same keys, placeholders, no untranslated text, every code covered) | 5/5 pass |
| Screens checked by screenshot: setup, sign-in error, users, add user, temporary password, activity log, account, Tamil, 360 px | Checked by eye; problems found were fixed |
| Staged program, configured without services into a fresh data folder, API on bundled Node | Admin created, HR user added, HR forced to change password, HR refused `/users` (403) |
| Configurator run twice | Second run keeps data |
| Request with a foreign Host header | Refused (421) |
| Packaged window starts | Yes |
| Idle memory (PostgreSQL + API + window, no agent yet) | 249 MB private, 558 MB working set |

## Not tested yet: needs you (Administrator, clean offline PC)

These are the pass-mark steps. I cannot run them without admin rights and a second PC.

1. Copy `packages\installer\output\dist\tims-setup.exe` to a **clean** Windows 10 or 11 PC (64-bit, 8 GB). Disconnect the network.
2. Run `tims-setup.exe`. Expected: no internet prompts; finishes in a few minutes; the window opens.
3. In the window: choose language, enter company, create the Admin, keep the recovery code, finish.
4. Settings → Users → **Add user**: name, username, role **HR**. Note the temporary password.
5. Sign out. Sign in as the HR user with the temporary password. Expected: asked to choose a new password, then sees Home without Salary in the menu, and Settings shows only "My account".
6. Check services: `services.msc` shows **TIMS-Database** and **TIMS application**, both Automatic and Running.
7. Reboot. Open TIMS from the Start menu. Expected: sign-in page within a few seconds (or "TIMS is starting" first).
8. Close the window. Both services keep running.
9. Run `tims-setup.exe` again (upgrade/repair). Expected: data kept, users still there.
10. Uninstall from Settings → Apps. Expected: asks whether to delete data; answer **No** and check `C:\ProgramData\TIMS` still exists. Reinstall: the old users are back.
11. Test with another PostgreSQL already installed (like this PC's PostgreSQL 18): TIMS picks its own port and leaves the other one alone.
12. Try `tims-setup.exe` on a 4 GB PC or VM: it should refuse with a plain explanation.

If anything fails, send `C:\ProgramData\TIMS\logs\install.log` (contains no passwords).

## Known limits in this phase

- Setup wizard covers language, company, Admin and recovery code. "Connect or upload, match employees, first report" join the wizard in Phases 2 and 3.
- No application icon yet (default Electron icon). Code signing is Phase 7, so Windows SmartScreen will warn.
- LAN access with HTTPS is not built; the app listens on `127.0.0.1` only.
- Data retention setting exists (5 years, not confirmed) but nothing is deleted yet.
- The window is the largest part of the installer (358 MB unpacked). Trimming unused Electron language packs is planned for Phase 7.
- Tamil text was written by me and needs review by a native speaker (planned for Phase 7).
- Reading the database password uses PowerShell, adding about 1 s to API start-up. Acceptable for a background service; can move to the C# helper later.

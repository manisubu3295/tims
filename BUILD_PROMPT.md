# Build prompt: TIMS, offline attendance, timesheet and salary product

You are the lead engineer on a commercial Windows product. Working name: **TIMS** (Timesheet, Integration, Machine, Salary). Do not put the company name in the product name, screens, code, database or service names. Keep the publisher name for the installer and licence as a blank setting that I will fill in. Keep the name, logo and colours in one config file, because the name may change. Build it from an empty folder, one phase at a time.

**Before writing any code:** read this whole file, then reply with (1) your understanding in ten lines, (2) the folder structure, (3) anything unclear or risky. Wait for my approval. At the end of every phase, stop, show the test results and wait again.

## 1. What it does

It reads punches from biometric attendance software (100+ machines, several brands), turns them into correct timesheets, and calculates salary from rules and formulas the client can edit. It works with no internet.

Users are HR staff and business owners who are not technical. If a screen needs training, redesign it.

**First client:** 100+ machines from a few brands, HR working on one PC, and staff paid weekly. Design the screens and tests around this, and keep everything else configurable.

**In scope:** punch collection, manual upload, employee and shift setup, timesheets, breaks, corrections, approval, salary calculation, payslips, reports, users, backup, and licensing as the last phase.

**Out of scope for version 1:** filing statutory returns, bank payments, cloud sync, mobile app, enrolling fingerprints, controlling machines.

## 2. Technology

TypeScript everywhere, in one repository. This choice is final unless a phase 0 test fails.

Minimum system: 64-bit Windows 10 or 11, 8 GB memory. The installer checks this and explains clearly if the PC does not qualify.

| Part | Choice |
|---|---|
| Backend | Node.js current LTS, NestJS on Fastify |
| Frontend | React, TypeScript, Vite; served by the backend as static files |
| Database | PostgreSQL, current stable major version, shipped inside our installer |
| Data access | Drizzle with plain SQL migrations |
| Reader agent | Separate Node process from the API, sharing the same code packages |
| Heavy work | Worker threads for file parsing, timesheet rebuilds and salary runs, so screens never freeze |
| Desktop window | Thin Electron shell that opens the local site |
| Installer | One `Setup.exe` that works offline and includes Node, PostgreSQL and everything else |

**Built-in PostgreSQL**

- Install it as our own Windows service, on a private port, listening on `localhost` only, with a random password created at install.
- Never touch a PostgreSQL that is already on the PC.
- Keep the data folder outside the program folder. Uninstall asks before deleting it.
- Minor upgrades are automatic after a backup. Major upgrades use dump and restore with rollback.

**Rules that keep the web and mobile versions possible later**

- The interface talks to the backend only through a versioned HTTP API (`/api/v1`). No business logic in Electron or React.
- Put a `tenant_id` on business tables now, with one default tenant.
- Every screen works from 360 px wide upwards.
- No CDN, web font or other internet request at runtime. Bundle everything.
- If a vendor offers only a Windows DLL or COM SDK, or SQL Server accepts only Windows login and the Node driver cannot handle it, write one small C# helper program for that connector. Do not move the main app.
- Electron: context isolation on, Node integration off, only our local address allowed.

Suggested packages: `domain` (rules, no dependencies), `formula`, `db`, `connectors`, `api`, `agent`, `desktop`, `web`, `installer`, and later `licensing` and `license-tool` (internal, never shipped).

## 3. Reader agent and data sources

All sources implement one interface: `Test`, `ListTables`, `Preview`, `ReadSince`. They all feed the same import pipeline.

**Automatic sources**

1. **SQL Server login:** read-only query on a schedule.
2. **Access file (`.mdb`, `.accdb`):** copy the file, read the copy with the `mdb-reader` package, delete the copy. It needs no Microsoft driver.
3. **MySQL or MariaDB login:** `mysql2` package.
4. **Watched folder:** pick up CSV, Excel, `.dat`, Access or MySQL `.sql` dump files.
5. **MySQL dump (`.sql`):** stream the file and read only the chosen tables' `CREATE TABLE` and `INSERT` statements into our import pipeline. Never execute the dump. Handle multi-row inserts, escapes, character sets and files over 1 GB.
6. **SQL Server backup (`.bak`):** restore to a SQL Server instance the client authorises. SQL Server cannot be embedded in our exe, so check for an instance and explain clearly if there is none.

Raw MySQL data files (`.ibd`, `.frm`, `.MYD`) are not supported. Show how to export a `.sql` dump or CSV instead.

These databases are only sources. Our own data always lives in PostgreSQL.

**Reading files safely**

- The agent runs as a service, so it cannot see a user's mapped drives. Use full network paths (`\\PC\folder`) with a stored login, and test access from the service, not from the user's window.
- File names can change daily, as with `eTimeTrackLite_2026_12_04_1.mdb`. Match by folder and pattern, and take the newest complete file.
- A file copied while the vendor writes to it can be damaged. Check that it opens and that punch counts have not dropped; if so, retry and keep the last good read.
- If the vendor database is compacted, replaced or restored, IDs can restart. Detect this and re-read the look-back period.

**Adding machines and files**

- Admin can add any number of sources in Settings, each with its own type, location, login, schedule and on/off switch. One source can hold many machines.
- New machines found in a source appear in a list for the Admin to name, assign to a site, and include or ignore. Nothing about a machine is fixed in code.
- Show each machine's last punch and punch count, so missing machines are easy to see.

**Dates to fetch**

- Automatic reading uses the default range in Settings: new punches plus the look-back period.
- "Read now" and "Upload file" let the user choose: default, today, this week, last week, this month, last month, current pay period, or custom from and to dates.
- Before importing, show how many punches and employees were found in the range, and the first and last punch dates in the source. Say clearly when the source does not cover the whole range.
- Reports use the same date picker and open on the current pay period.
- Fetching a range again never doubles punches. If the range includes a locked period, new punches become adjustments.

**Manual source, always available**

Upload page for CSV, Excel, `.txt`, `.dat`, `.mdb`, `.accdb` and MySQL `.sql`. Steps: choose file, match columns, preview 50 rows, import, open the report. It must work with every automatic source switched off or broken. Remember column matching for next time.

**Profiles**

Each source is a JSON profile: driver, table pattern, column map, direction values, time zone, polling interval, look-back days (default 45). Ship starting profiles for eSSL and ZKTeco, marked "verify on real data":

- eSSL eTimeTrackLite, Access: **checked against a real client file.** See "What the real eSSL file showed" below.
- eSSL eTimeTrackLite, SQL Server: may also have `DeviceLogs_Processed`. Not checked yet.
- ZKTeco (`att2000.mdb`): `CHECKINOUT` joined to `USERINFO` on `USERID`; the enrolled number is `BadgeNumber`.

List the real tables and columns before querying. Never assume a name exists.

**What the real eSSL file showed**

- No password. `mdb-reader` opened it (38 MB, 97 tables).
- Punches are in monthly tables named `DeviceLogs_{M}_{yyyy}`, such as `DeviceLogs_11_2026`. Each has its own `DeviceLogId` sequence starting at 1, so the ID is unique only together with the table name. The plain `DeviceLogs` table is empty. Single-digit months were not seen, so detect names from the file.
- Join punches to staff on `UserId` = `Employees.EmployeeCodeInDevice`, not `EmployeeId`. All punches matched.
- `Direction` is always empty and `C1` always says `in`. Direction is unusable here, so default to first and last punch.
- Punches arrived up to 15 days late, and 14% arrived more than 7 days late. `DeviceLogId` order is not time order. For each monthly table, read by new `DeviceLogId`, and also re-check the last 45 days. When an old punch arrives, rebuild that day.
- About half of all punches are repeats within 2 minutes. Keep them in the raw store and ignore them only when pairing.
- Do not use eSSL's `AttendanceLogs` as a source. It showed nothing for 284 of 983 employee days that had punches, most likely because it was not recalculated after late downloads. Import it only for a comparison report.
- Many employees have a code instead of a name, and a few unused records share one device code. Provide an "add missing names" screen and a list of duplicate codes. Match an employee only when exactly one record fits.
- Some resigned employees still punch. Show this as a warning.
- About a quarter of employee days had only one punch. The exceptions screen must allow fast bulk correction.
- The file also holds fingerprint and face templates (`EmployeesBio`), and columns for Aadhaar numbers and passwords. Read only a fixed allow-list: `DeviceLogs_*`, `Devices`, `Shifts`, `Categories`, `Departments`, and from `Employees` only ID, code, device code, name, status, department, joining and leaving dates.
- Never put this file, or anything taken from it, in the repository. Build invented test data with the same faults.

**Rules that must never be broken**

- Never write to a vendor database. Never clear logs on a machine.
- Re-read the look-back period on each run, because machines can deliver old punches late.
- Importing the same data twice adds nothing. Unique key: machine, enrolled number, punch time. Do not include direction, because vendors can change it later.
- **Identify the machine, not the file.** The same punch can arrive by automatic reading and by a manual upload. Use the machine's serial number where the source has it; otherwise the user chooses the machine during upload. The source file is kept only as history.
- **Enrolled numbers belong to a source.** Number 5 in two branch files may be two people. Never join them automatically; let HR link them.
- Never import fingerprint or face templates.
- Use only logins and passwords the client supplies. Do not write code to break or bypass a password.
- Treat punch times as the machine's local wall-clock time. `mdb-reader` returns dates labelled as UTC although Access stores no time zone; converting them would shift every punch by 5 hours 30 minutes in India. Add a test for this.
- Parameterise all values. Accept table and column names only if they match the database's own list.

## 4. Punch to timesheet

Raw punches are append-only. Timesheets are always rebuilt from raw punches plus corrections.

1. Match device and enrolled number to an employee. Unmatched numbers go to a queue.
2. Ignore repeat punches inside a set gap (default 2 minutes).
3. Assign the work day by shift window, so a 10 pm to 6 am shift is one day.
4. Pair punches by one of three methods, set per device: use direction, first and last, or alternate in and out.
5. Apply grace, late, early exit, half day, overtime, weekly off, holidays and leave.
6. Create a row for every working day of every active employee, including days with no punch.
7. Send unclear days to an exceptions list. Never guess a missing punch.
8. HR corrects with a reason, approves, and locks the pay period. Later punches become adjustments in the next period.

**No data is not the same as absent**

- Track, for each machine, the latest time up to which its data is known to be complete. A day after that time shows "Waiting for data", never "Absent".
- Warn when a machine or a day has far fewer punches than usual.
- A pay period cannot be approved while any included machine is waiting for data, unless the Admin overrides it with a reason. The real file had days with almost no punches between busy days, so this will happen.

**Late punches after a lock:** recalculate the locked period with its own saved rules, and carry only the difference into the next period as a separate line showing the original date.

**Pairing and breaks must agree.** First-and-last pairing cannot see breaks, so it allows only automatic break deduction. Measuring breaks from punches needs the alternate in and out method, and an odd number of punches goes to exceptions. Settings must block any other combination.

**Breaks are fully editable.** Each shift can have any number of breaks, each one:

- fixed time (1:00 to 1:30 pm), or a daily allowance in minutes
- paid or unpaid
- measured from punches, or deducted automatically after a set number of worked hours
- with a grace period, and a choice for extra time: ignore, deduct, or send to exceptions

**Shift settings, all editable**

- Any number of shifts: name, start, end, grace for late and early, minimum hours for full and half day, and how early or late a punch still belongs to the shift.
- Assign shifts by employee, department or site, with effective dates, weekly rotation, or automatic choice by the nearest first punch.
- **Night work:** a "crosses midnight" switch per shift, plus a day-change time for the company (default 4:00 am) for staff with no shift.
- **Missing punch:** choose per company to send to HR (default), count as half day, or count as absent. Never invent a time.
- The app may suggest shift times from the punches it has read. The Admin must accept them.

**Overtime:** minimum minutes, rounding, daily or weekly basis, separate rates for normal days, weekly offs and holidays, and whether HR must approve it before it is paid (default yes).

**Leave and holidays:** editable leave types (paid, unpaid, half day), simple yearly balances, leave entry by HR, holiday lists by site, and a choice of how work on a holiday or weekly off is treated.

**Employees:** import and update from Excel, including missing names. Keep joining and leaving dates, so nobody is marked absent before joining or after leaving.

**Settings check before salary**

Start with sample defaults, each marked "Not confirmed". A checklist shows what is still unconfirmed: shifts, breaks, night work, week start, pay day, overtime, machines. Attendance and reports work with defaults, but a salary run cannot be approved until the Admin confirms the checklist.

Rules are settings with effective dates, so an old period always recalculates by its own rules. Settings can differ by company, site, department and employee; the most specific one wins. Ship overtime values as editable defaults and label them "confirm with your payroll adviser".

## 5. Salary calculation

Nothing about salary is hard-coded. Everything comes from settings the Admin can edit.

**Setup**

- **Salary types:** monthly, daily, hourly, and piece amount entered by HR.
- **Components:** any number of earnings and deductions, such as Basic, HRA, overtime, late deduction, advance, PF and ESI. Each has a name, type, formula, order, rounding and a show-on-payslip choice.
- **Structures:** a reusable group of components, assigned to employees with an effective date. A value can be overridden for one employee.
- **Pay groups:** employees belong to a pay group, and each group has its own pay frequency, period, approval and lock. One company can run several groups at once.
- **Pay frequency:** weekly (the default for the first client), every two weeks, twice a month, monthly (including 26th to 25th), or custom dates. Frequency and salary type are separate settings, so a daily-wage employee can be paid weekly.
- **Weekly settings:** which day the week starts, which day is pay day, paid or unpaid weekly off, and the overtime limit per day and per week.
- **Week crossing two months:** the pay run keeps the whole week together. Reports can still split it by calendar month.
- **Monthly items in a weekly run:** each component chooses to be taken every run, split across the runs in the month, or taken in the first or last run of the month.
- **Day basis:** days in the period, a fixed number, or actual working days.

**Formulas**

Examples: `ROUND(daily_rate * paid_days, 0)` for a weekly run, and `ROUND(basic / month_days * paid_days, 0)` for a monthly run.

- Allow numbers, brackets, `+ - * /`, comparisons, `IF`, `MIN`, `MAX`, `ROUND`, approved variables and earlier components only.
- Write a small parser in the `formula` package. Never use `eval`, `Function` or `vm`.
- Variables come from the approved timesheet: `paid_days`, `period_days`, `month_days`, `worked_hours`, `ot_hours`, `late_minutes`, `break_minutes`, `leave_days`, and so on, plus custom fields.
- The editor offers simple choices first (fixed amount, percentage, per day, per hour) and a formula box under Advanced.
- Check a formula before saving: unknown names, circular references, division by zero. Show a live result for a sample employee.

**Salary run**

1. Choose the period. Only approved timesheets are used.
2. Calculate a draft and list warnings, such as negative pay or a missing structure.
3. HR reviews. Each amount shows how it was worked out, with the formula and the values used.
4. One-off additions or deductions need a reason.
5. Approve and lock. Save a copy of every rule and input used, so the run can always be explained.
6. Corrections after locking go into the next period or an Admin-only reopened run, with history kept.

Use exact decimal arithmetic for money and store it as `numeric`; never use floating point. Provide PF, ESI and overtime as sample templates, switched off, with no claim that the rates are current. The client's payroll adviser confirms them.

**Advances and loans:** record the amount, date and recovery plan (amount per run). Show the balance, never recover more than is left, and allow HR to skip a run with a reason.

**Payment record:** mark each payslip paid, with date and method (cash, bank, UPI). Print a wage register with a signature column for cash wages. TIMS does not move money.

## 6. Interface

**Feel:** quiet, premium, minimal. White background, navy `#0B1E3F` for text and main actions, gold `#C9A227` only as a small accent. One bundled typeface with Tamil support. Generous space, thin borders, no gradients, no heavy shadows. Motion under 200 ms and only to explain a change; respect reduced-motion settings.

**Only six menu items**

| Item | Purpose |
|---|---|
| Home | Present, absent, late, problems to fix, last successful read |
| Attendance | Daily, weekly and monthly view, exceptions, corrections, approve and lock |
| Salary | Salary runs, review, payslips |
| Reports | Choose, preview, export |
| Machines | Sources, status, Test, Read now, Upload file |
| Settings | Employees, shifts, breaks, salary setup, users, backup |

**Usability rules**

- One main action per screen. Advanced options stay closed until asked for.
- Every empty screen says what to do next and has the button for it.
- Errors say what happened and what to do, in plain words. Technical detail goes behind "Show details".
- English and Tamil from the first release, with all text in language files.
- Full keyboard use, visible focus and WCAG AA contrast.
- First run is a short wizard: create admin, company, connect or upload, match employees, see the first report.

## 7. Users and security

- No default password. The first run creates the admin.
- Roles: Admin (everything), HR (attendance and reports), Viewer (read only). Seeing and running salary is a separate permission, off for Viewer. Admin can add, disable and reset users.
- Hash passwords with a standard slow algorithm. Lock out after repeated failures. Expire idle sessions.
- Give the admin a one-time recovery code at setup, because there is no email reset offline.
- Check permission in the API, not only in the interface.
- Encrypt stored database logins with Windows data protection.
- Listen on `localhost` only. LAN access is off by default; when an Admin turns it on, use HTTPS.
- Keep attendance and wage records for a period set by the Admin (default 5 years). Deleting older or former-employee data needs Admin confirmation and is logged.
- Audit log for logins, corrections, approvals, locks, salary runs, formulas and settings.

## 8. Licence tied to the computer (last phase only)

Do not build any of this until every other phase has passed. Until then, keep one `canImport()` check that always returns true, so the licence can be added in one place.

1. The app builds a machine code from several identifiers (Windows machine ID, motherboard or BIOS ID, system disk serial), hashed. Two of three must match, so one part replacement does not break it.
2. The customer sends us the machine code.
3. Our internal `LicenseTool` signs a licence file with a private key: customer, machine code, edition, employee and device limits, expiry or perpetual.
4. The app checks the signature offline with the public key only.

- 30-day trial on first install.
- Notice a clock moved backwards and ask for correction; do not lock out at once.
- When a licence expires, stop new imports only. Viewing, exporting and backing up always keep working.
- Support moving to a new computer through a fresh licence file.
- Never put the private key in this repository, the installer or a log.

## 9. Reliability

- The agent runs as a Windows service that restarts by itself. Closing the window does not stop reading. The API and PostgreSQL are supervised the same way, and start in the right order after a reboot.
- A failing source never affects another source or the interface. File parsing runs isolated, with time and size limits.
- Every import is one transaction: all of it lands or none of it does. After a power cut it resumes safely.
- Retry with increasing delays, then show the problem on Home with a "Read now" and an "Upload file" button.
- Nightly `pg_dump` backup with the last 14 kept, a check that each backup opens, and one-click restore.
- Keep a second copy on another disk, USB or network folder. Show a warning on Home if there has been no second copy for 7 days. Encrypt backups with a password the Admin sets, and explain that we cannot recover it.
- Test restoring on a different PC. Windows-protected logins cannot move between PCs, so ask for the source logins again after such a restore.
- Back up before every upgrade and roll back if the upgrade fails.
- Rolling logs with no passwords or personal data, and one button to export a support file.

**Performance targets** on a 4-core PC with 8 GB memory: window ready in 3 seconds; import 100,000 punches in 30 seconds; monthly report for 1,000 employees in 5 seconds; salary run for 1,000 employees in 10 seconds; idle memory under 600 MB with the window open. Page all long lists on the server.

## 10. Reports

Daily attendance, weekly timesheet, monthly muster, late and early, overtime, missing punches, employee timesheet, salary register, payslip and payroll summary. Export to Excel, CSV and PDF. Make PDFs with the bundled Chromium, because many PDF libraries break Tamil letters; check Tamil payslips by eye. HR can choose, rename and order the payroll file's columns and save the layout.

## 11. Phases

Finish and test each phase before the next.

| Phase | Build | Pass mark |
|---|---|---|
| 0. Proof on Windows | Throwaway tests on a real office-type PC, listed below | Every test passes, or we change the choice before building |
| 1. Foundation | Repository, built-in PostgreSQL, API, login and roles, app window, design system, first basic installer | Installs on a clean offline Windows PC; admin can add an HR user |
| 2. Manual path | Upload, column matching, raw store, employee matching | A CSV and an Access file become punches; importing again adds none |
| 3. Timesheet | Shifts, breaks, rules, exceptions, corrections, lock, reports | All test cases match results worked out by hand |
| 4. Salary | Components, structures, formula editor, salary run, payslips | A sample week and a sample month match hand-worked salary to the paisa |
| 5. Automatic path | Agent, Access, SQL Server, watched folder, status | Unplug the network mid-read, reconnect, nothing lost or doubled |
| 6. More sources | MySQL login, MySQL dump, SQL Server backup | Same tests as phase 5 for each source |
| 7. Hardening | Code signing, backup, restore, upgrade, load, power-cut and long-run tests, Tamil review, user guide | Runs 72 hours of continuous reading without a crash or memory growth |
| 8. Pilot | At least four real weekly pay runs beside their current method | Client's HR signs off timesheets and salary |
| 9. Licence | Machine code, internal licence tool, trial, final installer | Licence fails on a second PC; expired copy still exports |

**Phase 0 tests**

1. Install PostgreSQL silently as our own service on a PC that already has another PostgreSQL, with antivirus on. Reboot, cut the power during writes, and confirm it recovers.
2. Read one real client Access file with `mdb-reader` and match the vendor report punch for punch.
3. Read SQL Server with a SQL login and with a Windows login.
4. Run the Node agent as a Windows service for 24 hours. Kill it and confirm it restarts.
5. Measure memory with everything running on 8 GB.
6. Read an Access file from another PC's shared folder while running as a service.

**Test cases required in phase 3:** normal day, night shift, missing out-punch, double punch, employee with no punches, machine with no data for two days, same punches from automatic reading and manual upload, same number in two sources, paid and unpaid leave, two shifts in one day, work on a weekly off, holiday, late punch after lock, the same enrolled number on two machines, shift crossing midnight, punch just before and after the day-change time, automatic shift choice, employee joining mid-month, month-end night shift, unpaid break, long break, automatic break deduction.

**Test cases required in phase 4:** each salary type with weekly and monthly pay, a week crossing two months, a night shift crossing the week end, weekly overtime, a monthly deduction split across weeks, a month with five pay days, an employee changing pay group, mid-month joining, mid-month salary change, unpaid leave, overtime, negative pay, custom pay period, formula error, circular formula, change after lock, late punch adjustment, advance recovered over several weeks.

Generate realistic sample data for eSSL and ZKTeco layouts. Never commit real employee data.

## 12. How to work

- Save this file as `docs/SPEC.md`. Commit after each phase, and re-read the relevant section before starting the next.
- Write tests with the code. Rules in `domain` need the strongest coverage.
- Keep `docs/DECISIONS.md` with each important choice and its reason.
- Check library licences before adding any; the product is sold commercially.
- If something cannot work as written, say so and propose an alternative. Do not fake a result or leave a silent stub.
- Report honestly what was tested and what was not.

Start now with the reply described at the top. Do not write code yet.

# Phase 2: Manual path

Pass mark: **a CSV and an Access file become punches; importing again adds none.**

## What was built

- **Upload** (Machines → Upload file). Steps: choose the system and file → match columns (CSV, Excel and text only) → check → done.
  - CSV, `.txt`/`.dat` (including ZKTeco `attlog.dat`), Excel `.xlsx`, Access `.mdb`/`.accdb`.
  - eSSL eTimeTrackLite and ZKTeco Access files are recognised. They skip column matching and also bring the employee list.
  - Each file is identified by its bytes, not its name. Old `.xls`, MySQL raw files, `.sql` and `.bak` each get a plain message saying what to do instead.
  - Access files with a password ask for it. The client's password must match the one in the file (decision 26).
  - The file is read in an isolated worker, limited to 180 s and 1 GB. Uploads are limited to 512 MB.
- **Column matching:**
  - TIMS guesses columns from their names and values, and shows sample rows with the chosen columns highlighted.
  - Date and time can be one column or two. Day/month order is guessed, defaulting to day first.
  - Optional columns: employee code, name, machine, in/out.
  - The choices are remembered for the next file with the same columns.
- **Check before import:**
  - Date range presets (everything, today, this/last week, this/last month, chosen dates), with a warning when the file doesn't cover the dates chosen.
  - Counts of new punches, already stored, repeated inside the file, outside the dates, from ignored machines, employees to add, numbers to match, and unreadable lines (with the reasons).
  - Leavers who are still punching, and the first 50 punches.
  - When the file has no serial number for a machine, TIMS asks which machine it is and remembers the answer.
- **Import** is one transaction under a lock. Every punch is stored exactly as read. The unique key is (machine, enrolled number, time), so importing again adds nothing. Raw punches can't be changed or deleted (database trigger).
- **Employees** (Settings → Employees):
  - All employees: search, add, change.
  - Numbers to match: link to an employee, link to TIMS's suggestion, or add the selected numbers as new employees.
  - Missing names: fill in many at once.
  - Left but punching.
- **Machines:** a list with the last punch and punch count, recent files, and changing a machine's name, site or ignore setting.
- **Attendance:** a raw punch list by date, employee or number. Timesheets arrive in Phase 3.
- **Home:** last read, latest punch, things to fix, totals.
- **Test data:** `tools/sample-data/generate.mjs` makes invented files with the same faults as the real eSSL file. It's never real data.
  - Repeats within 2 minutes, late downloads and single punches.
  - Night shift, a mid-month joiner, and two people marked as left who are still punching.
  - Number 99 shared by two employees, and number 77 with no employee.
  - Devices without serial numbers, a password-protected file, bad CSV rows, and fake fingerprint, ID number and password columns that must never be read.

## Tests run by me (this PC)

| Package | Tests | Result |
|---|---|---|
| domain (permissions, matching, date ranges) | 24 | pass |
| connectors (file readers) | 22 | pass |
| db (migrations) | 6 | pass |
| api (Phase 1 + 16 import tests against real PostgreSQL 19) | 34 | pass |
| web (language files, singular wording) | 7 | pass |

Key results:

- **Pass mark:**
  - The eSSL Access file gives 3,069 punches. It has 3,070 rows, one of them an identical duplicate. This matches the generator's expected counts.
  - Importing the same file again adds 0.
  - A CSV export of the same punches, with the machine chosen, adds 0 and reports 532 already stored.
  - Also shown in the interface walkthrough (screenshots p2-04, p2-09).
- **Wall clock:** punch times are the same with the PC set to India, UTC, New York and Chatham (+13:45) time.
- **Privacy:**
  - No fake ID numbers, passwords, phone numbers or fingerprint data reach TIMS.
  - Fingerprint and photo tables are blocked by name, and binary columns by type.
- **Password:**
  - A protected file is refused without its password and refused with a wrong one.
  - It opens with the right one, and the password isn't kept.
- **Unreadable files:** binary rubbish, `.xls`, `.sql`, `.bak` and an empty file each give their own message.
- **Limits:** a parse over the time or memory limit is stopped, and the API keeps running.
- **Rollback:** a failure in the middle of an import leaves no punches, employees or links behind. Tested by forcing an error in the last step.
- **Numbers and people:**
  - The same number in two systems stays two separate people.
  - HR's edits survive a later import.
  - A name equal to the code is shown as "No name".
- **Speed** (100,000-punch CSV, full import including matching): 6.1, 7.7, 7.8, 9.8, 11.9 and 13.4 s in the logged runs. **One earlier run took 32.2 s**, before the timing log existed. The test fails above 30 s. I couldn't reproduce the slow run; profiling showed the time is in the punch insert (5–8 s typically). Treat 30 s on a busy PC as possible until measured on the client's hardware.
- **Interface walkthrough:**
  - 22 screens checked in English and Tamil, at desktop and 390 px phone width, using the real API and database.
  - Fixed after review: "1 people" wording, an unstyled machine dropdown, spacing on Home and the done screen, the Settings tabs cut off on a phone, and a nameless person in a file shown as "Not matched".

## Not tested yet: needs you

Add to the end-of-project admin list:

1. **Real eSSL file through the installed app.** Import `eTimeTrackLite_2026_12_04_1.mdb`, keeping it outside the project folder:
   - Compare the punch count with the vendor's report (Phase 0 test 2).
   - Import it again and check that 0 punches are added.
2. **The client's real exports:** a CSV and an Excel export from their attendance software, and a ZKTeco `attlog.dat` if they have one. Column guessing was tested on my invented files only.
3. **A real password-protected Access file** with the client's own password.
4. **A large real file** (a year of punches) on the client's PC, to check speed and memory.

## Licences (staged program, 314 packages)

267 MIT, 18 ISC, 7 BlueOak-1.0.0, 6 BSD-3-Clause, 5 Apache-2.0, and a few MIT+Zlib, 0BSD, Unlicense and MIT/X11. `jszip` is "MIT OR GPL-3.0"; we use it under MIT.

**Open item: `buffers` 0.1.1 has no licence.**

- It comes in through `exceljs` → `unzipper` → `binary` → `buffers`, and is used to open `.xlsx` files.
- Its package states no licence, and its source repository is gone (404), so it can't be confirmed.
- **Recommended fix:** replace `exceljs` with a small `.xlsx` reader of our own on top of `fflate` (MIT, no dependencies). It reads cell values and dates only. This also removes the deprecated packages in decision 24.
- Until then, Setup.exe ships a package with no stated licence. Don't distribute this build commercially.

## Known limits in this phase

- **Timesheets:** none yet. Present, absent and late arrive in Phase 3, with shifts.
- **Comparison report:** the eSSL `AttendanceLogs` table isn't read yet; the comparison report comes in Phase 3.
- **Database connectors:** `.sql` and `.bak` files, and live database connections, arrive in Phase 6.
- **Old Excel:** `.xls` isn't supported. Users are asked to save it as `.xlsx` or CSV.
- **Excel dependencies:** `exceljs` brings deprecated helper packages (decision 24). They're used only for writing, which TIMS doesn't do.
- **Memory:** the file reader can use up to 1 GB of memory while reading a very large file. This adds to the Phase 1 memory concern; to be measured in Phase 7.
- **Tamil text:** the new Tamil strings still need a native speaker's review (Phase 7).

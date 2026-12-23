# Missing functions, added after Phase 7

The owner asked for functions first; the 72-hour run is postponed. The specification was compared with the code, and these gaps were closed.

- **Employees from Excel or CSV** (Settings, Employees): add and update by employee code. Columns are guessed and can be changed, title rows are skipped, and every change is shown before saving. Rows with a problem are listed and left out. **Download the list** gives an Excel file that can be filled in and brought back.
- **Suggested shift times** (Settings, Shifts): start and end times seen in the last 45 days of punches, including night shifts. "Use these times" fills the shift form; nothing is saved by itself.
- **Different rules for some people** (Settings, Attendance rules): for a department, a site or one person, from a date until stopped.
- **Overtime limits** per day and per week. Hours are never cut. A day over its limit needs HR's approval, even where approval is off. People over the weekly limit are listed before a period is approved.
- **Company name and address** can be changed (Settings, Company).
- **Reports** points to the payslips, wage register and payroll summary.

Faults fixed: a new employee's site and pay group were not saved; lengths of time such as "full day" were shown as clock times (8:00 am); the overtime rules ran off the edge of a phone in Tamil.

## Tests

261 automated tests pass (15 are new) and the type checks are clean. Main new screens were looked at on desktop in English, and the rules and import screens at phone width in Tamil. All data was invented.

Not tested: a client's real employee list, and opening the downloaded list in Excel itself (it was read back by TIMS).

## Known limits

- Old `.xls` files must be saved as `.xlsx` first. A list holds up to 20,000 rows.
- An empty cell never clears a value; clear it on the employee's own page.
- The company address is stored but not yet printed.

## In the specification, still not built

- Deleting data after the retention period.
- Use from other PCs on the office network (HTTPS).
- Phase 6: MySQL, dump files and SQL Server backups. Phase 9: licence.

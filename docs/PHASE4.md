# Phase 4: Salary

## What was built

- **Salary runs** (Salary → Salary runs):
  - Only an approved, locked timesheet can be paid. HR checks a draft, then approves it.
  - Every amount opens to show its formula, the values it used and the result.
  - One-off amounts, piece-work amounts, skipped advances and weekly overtime are entered in the draft. One-offs and skips need a reason.
  - Approval needs the settings checklist confirmed, nothing blocking, warnings ticked as checked, and the same net total the user saw. If anything changed meanwhile, the new figures are shown and nothing is approved.
  - Reopening is for the Admin only, with a reason. The approved payslips are kept in the history.
  - Payment is a record only (cash, bank or UPI). TIMS moves no money.
- **Who is paid what:** monthly, daily, hourly or piece work, for one person or many at once, from a chosen date. Also own amounts per person, salary history, and advances with a balance.
- **Salary setup** (Settings → Salary setup): earnings, deductions, structures and custom numbers. Seven ways to work out an amount, including a formula. "Try it" shows a live result, or the mistake in plain words.
- **Pay periods:** weekly, every two weeks, twice a month, monthly, and dates the user enters.
- **Late punches:** the old day is priced by the old period's own rules, and only the difference goes on the next payslip, with the original date.
- **Pay stops at zero** (owner's decision): deductions are cut to fit the earnings, and approval is not blocked. Advances give way first and keep their balance. HR sees what was not taken; amounts cut from other deductions are not carried forward.
- **Printing and files:**
  - Payslips, two to an A4 page. Wage register with a signature column.
  - Payroll summary by run, or shared between calendar months by paid days.
  - Payroll file: HR chooses, renames and orders the columns, and TIMS remembers them.
  - Excel, CSV and PDF. The desktop app makes PDFs with its own Chromium. This also makes "Save as PDF" work for the Phase 3 reports, which had no desktop side before.
- **"Current pay period"** is a date choice in Upload, and the default for reports (daily opens on today, muster on last month).

## Tests run by me (this PC)

All suites were run together on 2026-12-23 and passed: formula 9, domain 93, web 7, database 6, connectors 29, API 16 + 18 + 16 + 18. Total 212.

- **Every case the spec lists for Phase 4** is in `packages/domain/test/salary.test.ts` or `packages/api/test/salary.test.ts`, with amounts worked out by hand.
- **Speed:** salary for 1,000 employees took 1.08 s in the run whose time I recorded. The test fails above 10 s.
- **By eye:** salary screens in English and Tamil, at desktop width and some at 390 px, using invented people. Payslip and register PDFs; Tamil letters are shaped correctly.
  - Fixed after looking: payslips said "Default" instead of the company's name, two register columns were both called "Overtime", an internal word appeared in a formula error, and wrapped names were centred on phones.

## Not tested yet

1. **PDF saving inside the installed app.** The PDF maker was run through Electron directly; the save dialog and the installed copy were not.
2. **Payslips and register on the client's printer.**
3. **Opening the Excel files in Excel itself.**
4. **Real salaries.** Every amount so far is invented. Phase 8 compares four real weeks.

## Needs a decision from people

- **PF and ESI** are switched-off samples with a rate of 0. A payroll adviser must give the current rates and rules.
- **Overtime rates** start at 2 times the hourly rate as a sample. Confirm them.

## Known limits

- The calendar-month split shares amounts by paid days. It is for reporting, not a second calculation. A late change counts in the period that pays it.
- Names the Admin types (such as "Basic") appear as typed in both languages.
- New Tamil wording needs a native speaker's review (Phase 7).

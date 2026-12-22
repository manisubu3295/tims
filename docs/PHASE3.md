# Phase 3: Timesheet

## What was built

- **Timesheet engine** (`packages/domain/src/timesheet`): repeats ignored within a set gap, work day by shift window, three pairing methods, breaks, grace, late, early, half day, overtime, weekly off, holidays and leave. Always rebuilt from raw punches plus corrections.
- **No data is not absent:** each machine has a "complete until" time. Later days show "Waiting for data". Days with far fewer punches than usual are listed.
- **Screens:** day, week and month views, days to check, corrections with a reason, approve and lock, raw punches. Settings for shifts, rules, leave, holidays, pay groups and the checklist.
- **Late punches after a lock** become adjustments in the next period, with the original date.
- **Reports:** daily, weekly, muster, late and early, overtime, missing punches, one employee. Excel, CSV and PDF.
- **Compare with eSSL** (moved here from Phase 2): eSSL's own day results are read from `AttendanceLogs` when an eSSL Access file is imported, and stored apart from punches. The report lists only the days that differ from TIMS. They never feed a timesheet or salary.

## Tests run by me (this PC)

- The timesheet rules the spec requires are in `packages/domain/test/timesheet.test.ts` and `packages/api/test/timesheet.test.ts`.
- The comparison is tested with an invented eSSL file holding the faults seen in the real one (empty times, missing row), plus a wrong time.
- **By eye:** week, days to check, approval, shifts, leave and reports, on desktop, on a 390 px phone and in Tamil, with invented people.
  - Fixed after looking: an unknown address under Attendance or Settings redirected to itself forever, the last Settings tabs were cut off on Tamil desktop, and some day details sat on the right on phones.

## Not tested yet

1. **The comparison on the real eSSL file.** Phase 0 counted 284 of 983 employee days with nothing in eSSL, and 105 with different times. TIMS's counts can differ a little, because it ignores repeats and uses its own day-change time.
2. **Automatic reading and manual upload of the same punches.** Only simulated by importing twice; the automatic reader is Phase 5.

## Known limits

- The comparison covers eSSL Access files only.
- New Tamil wording needs a native speaker's review (Phase 7).

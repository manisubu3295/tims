# Phase 7: Hardening

## What was built

- **Backup:** every night (8 pm unless changed; made at the next start if the PC was off), encrypted with a password the Admin sets. Each one is opened and read through before it counts. The last 14 nightly ones are kept, and the last 14 others.
- **Second copy** on another disk, a USB disk or a shared folder. A folder on the same disk is refused. Home warns after 7 days without one.
- **Restore** from Settings, or on the first screen of a new PC. Today's data is saved first, and the old database is kept for 7 days. Logins of attendance systems must be typed again on a new PC.
- **Upgrade:** Setup saves the database and the old program first. If the new version does not start, both are put back. This also covers a new PostgreSQL main version.
- **After a hard stop:** the reader ends leftover database processes that would otherwise block the database until the next reboot. The crash test found this problem.
- **Support file:** versions, counts and technical logs, without names, attendance, salaries or passwords.
- **Help:** a user guide inside TIMS, in English and Tamil, which can be printed.
- **Installer:** TIMS icon, only the needed language files, and signing when a certificate is present.

## Pass mark: 72 hours of continuous reading without a crash or memory growth

**Not yet met: the 72-hour run has not been done.** In its place, a shortened run did 863 rounds of reading in 58.6 minutes (72 hours at one every 5 minutes is 864). After every round all punches were stored once, 172,610 at the end. Memory did not grow: application 112 to 100 MB, reader 194 to 189 MB (second quarter of the run against the last). Windows ran low on memory and the run was stopped 1.4 minutes early, so its closing checks did not run. It cannot show faults that depend on days passing.

The real run, on a PC that stays on and awake:

    node packages/installer/test/endurance.mjs soak --hours 72 --every 300 --out .dev/soak-72h

## Tests run by me (this PC, invented data)

- **All automated tests:** 246 pass, and the type checks are clean.
- **Sudden stops:** the database, application and reader were killed 8 times during a 20,000-punch import, 7 of them while it was being written. Nothing was half-saved, every punch was stored once, and `pg_amcheck` found the database files sound. TIMS worked again after about 6 seconds, or just under a minute when a leftover process was in the way (3 of 8 here, 6 of 8 in an earlier run). This kills programs; it does not cut the power.
- **Upgrade:** 32 checks pass, including a broken update, one cut off half-way, and PostgreSQL 18 to 19. Run without real services or tims-setup.exe. The test needs an older build once: `git worktree add .dev/old-src c438cac`, then install and build the packages there.
- **Signing:** tims-setup.exe, TIMS.exe and the service program were signed with a temporary certificate, since deleted.
- **Screens by eye:** backup, restore and Help in English; Backup in Tamil at phone width.

Speed, with 1,000 employees and 107,325 punches (`packages/installer/test/speed.mjs`). This PC has 8 threads and 16 GB; the targets are for 4 cores and 8 GB, so they still need checking on such a PC.

| Target | Measured |
|---|---|
| 100,000 punches imported in 30 s | 6.2 s |
| Monthly report in 5 s | 2.6 s |
| Salary run in 10 s | about 1 s |
| Window ready in 3 s | 1.3 to 1.7 s; the very first start of a new build took 3.8 s |
| Idle memory under 600 MB, window open | 568 MB, close to the limit. Private memory only; the database's shared memory is not counted |

## Not tested yet

1. The real 72-hour run.
2. A real power cut.
3. tims-setup.exe itself: install, upgrade, a failed upgrade and uninstall, with the real Windows services.
4. Restore on a second PC.
5. The second copy on a USB disk and on a shared folder, written by the installed service.
6. Speed and memory on a 4-core, 8 GB PC.

## Needed from people

- **A code-signing certificate.** Until then Windows warns whoever runs tims-setup.exe. With one, set `TIMS_SIGN_THUMBPRINT` and run `packages/installer/scripts/build.mjs`.
- **A Tamil reader's review.** `node tools/tamil-review.mjs export tamil-review.csv` makes the sheet (1,615 texts); `apply` puts the corrections back.

## Not built

- Deleting old data after 5 years, and use from other PCs over HTTPS. Both are in the spec but in no phase's list.
- Phase 6 (MySQL, dump files, SQL Server backups), skipped for now.

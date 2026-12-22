# Phase 5: Automatic reading

## What was built

- **Reading service** (`TIMS-Reader`): its own Windows service and process, separate from the application. It restarts by itself, waits for the database after a reboot, and starts cut-off work again.
- **Sources:**
  - **Access file:** the newest complete file matching a name such as `eTimeTrackLite_*.mdb`. It is copied, the copy is read, and the copy is deleted.
  - **SQL Server:** SELECT statements only, with the login the client gives. If the login can also change data, the Admin is told.
  - **Watched folder:** every new or changed CSV, Excel, text or Access file, once. One bad file does not stop the others.
- **One import path:** automatic reading and manual upload use the same code, so the same punch is stored once whichever way it came.
- **Late punches:** each run reads new record numbers and the look-back period again (45 days unless changed).
- **Trouble in the source:** a damaged or half-written file, a file with fewer punches than before, and restarted record numbers are noticed. The last good read is kept.
- **Retries:** after 1, 2, 5, 10, 30, then every 60 minutes. Home shows the problem after three failures in a row.
- **Screens:** Machines lists every system with its last run, "Read now" with date choices, and a set-up page with "Save and test". The test runs in the service, so it proves what the service can reach.
- **Passwords** are stored with Windows data protection, never shown again, and never sent to a server or share other than the one they were typed for.
- **Profiles** for eSSL and ZKTeco are JSON files in `packages/connectors/src/profiles`. For other systems the Admin picks the table and columns.

## Pass mark: unplug the network mid-read, reconnect, nothing lost or doubled

**Passed for the reading logic over a real network connection, but not yet with SQL Server or a shared folder.** The line was cut after 400 KB of a 20,000-punch read: nothing was stored. After reconnecting, all 20,000 punches were stored once with their times unchanged, and another run added none.

## Tests run by me (this PC)

- `packages/api/test/reader.test.ts`: 18 tests, including the one above, late punches, restarted numbers, damaged and shrunk files, a password-protected file, the watched folder, and the same file read automatically and uploaded by hand.
- The SQL tests run against PostgreSQL holding invented eSSL tables, because there is no SQL Server on this PC.
- The real reader process was started before its database was ready, killed at the start of a read and started again: 3,069 of 3,069 punches, none doubled. It used about 128 MB of memory.
- Screens by eye in English, and the set-up and Machines pages in Tamil at 390 px.

## Not tested yet

1. **SQL Server itself:** the driver, SQL and Windows logins, and SQL Server's own date functions. Only "server not reachable" was seen for real.
2. **A shared folder on another PC,** with and without a login, read by the installed service.
3. **`TIMS-Reader` as an installed Windows service:** install, reboot, restart after a crash, upgrade and uninstall. The installer scripts were changed but Setup.exe was not rebuilt or run.
4. **The service account's access** to the folder where eSSL keeps its file. The service runs as Network Service, so the folder may need read permission.
5. **A real ZKTeco database** and a real eSSL SQL Server database.

## Known limits

- A Windows login needs a name and password. Signing in as the service's own Windows account is not supported.
- A CSV or Excel layout must be matched once by hand on the Upload page before the watched folder can read it.
- MySQL, MySQL dumps and SQL Server backups are Phase 6.
- New Tamil wording needs a native speaker's review (Phase 7).

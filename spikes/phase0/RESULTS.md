# Phase 0 results

PC used: Windows 11 Home (build 26320), 8 logical cores, 15.8 GB memory, Node 26.15.1, **no admin rights in the build session**.
Existing PostgreSQL 18 service (`postgresql-x64-18`, port 5432) present and left untouched.

| # | Test | Status | Evidence |
|---|---|---|---|
| 1a | Private PostgreSQL 19.0 beside an existing PostgreSQL 18 | **PASS** | Port 55432, listens on `127.0.0.1` and `::1` only; PG 18 still on 5432; random 43-char password; scram-sha-256; data in `C:\ProgramData\TIMS-Spike` (outside program folder) |
| 1b | Hard kill of PostgreSQL during writes (5 cycles) | **PASS** | 0 acknowledged batches lost, 0 partial batches; recovery 2.4–3.8 s each time |
| 1c | As a Windows service, reboot, antivirus on, real power cut | **Needs you** (admin + hardware) | `t4-service/service.ps1 -Action install` registers it; then pull the plug during `node t1-postgres/crash-loop.mjs` style writes |
| 2a | Read the real eSSL file with `mdb-reader` | **PASS** | 97 tables, 4,767 punches, read in 154 ms, matches every fact in SPEC "What the real eSSL file showed" (see below) |
| 2b | Wall-clock times, no time-zone shift | **PASS** (unit) | `t2-mdb/timezone.test.mjs` passes under Asia/Kolkata, UTC, America/New_York, Asia/Kuala_Lumpur. Real-file check needs the first punch time as eSSL shows it on screen (`TIMS_REAL_FIRST_PUNCH`) |
| 2c | Match the vendor's report punch for punch | **Needs you** | Export eSSL daily report as CSV, run `node t2-mdb/read-mdb.mjs <file> --vendor <csv>` |
| 3 | SQL Server with SQL login and Windows login | **Not run** – no SQL Server on this PC | `t3-mssql/test.mjs` ready |
| 4 | Node agent as a Windows service 24 h, kill, restart | **Needs you** (admin) | `t4-service/service.ps1` install / killtest / report |
| 5 | Memory with everything running | **PASS (stand-in)** | 572 MB working set, 265 MB private, target 600 MB. Window ready in 1.5 s |
| 6 | Access file from another PC's share, as a service | **Needs you** (second PC + admin) | `t6-share/share-test.ps1` |

## Test 2 detail (real file, counts only)

| Spec says | Measured |
|---|---|
| No password, 38 MB, 97 tables | Yes, 97 tables |
| Punches in `DeviceLogs_{M}_{yyyy}`, plain `DeviceLogs` empty | `DeviceLogs_11_2026` (3,854), `DeviceLogs_12_2026` (913); `DeviceLogs` 0 rows |
| Join on `UserId` = `EmployeeCodeInDevice`, all punches match | 0 unmatched punches |
| Direction empty, `C1` = `in` | Yes |
| Up to 15 days late, 14% over 7 days | Max 14.9 days, 14.0% over 7 days |
| `DeviceLogId` order is not time order | 65 punches out of time order |
| About half are repeats within 2 minutes | 46.6% |
| `AttendanceLogs` showed nothing for 284 of 983 employee days | **284 of 983** (69 missing rows + 215 with empty times). 105 more show different times |
| About a quarter of days have one punch | 26.1% after ignoring 2-minute repeats (10.0% counting raw punches) |
| Resigned employees still punch | 9 resigned employees punched |
| A few records share one device code | 1 duplicated device code |

Other findings:
- `AttendanceLogs.InTime/OutTime` are **text**, not dates; `1900-01-01 00:00:00` means empty.
- `Devices.SerialNumber`: 13-character serials on devices 14 and 16 (the ones with punches); device 15 has a 1-character value; devices 1 and 2 have none. Serial cannot always identify the machine; the Admin must confirm.
- Device `Timezone` = 330 (minutes, i.e. IST). Can be shown as a check, never used to convert.
- `initdb` picked the PC's zone (`Asia/Kuala_Lumpur`) as the server default. The product will store punches as `timestamp without time zone` and set the server zone explicitly.

## Test 1b detail
Two of five cycles show one more batch in the database than the writer saw confirmed: the COMMIT reached disk but the reply was lost in the kill. Expected, and it is why every import must be safe to repeat (unique key machine + enrolled number + punch time).

An early, discarded run showed `0xC0000142` (DLL init failure) in server processes after the console that started PostgreSQL was closed. It did not recur in later runs. Must be confirmed absent when running as a service (1c).

## Test 5 detail
| Part | Processes | Working set MB | Private MB |
|---|---|---|---|
| PostgreSQL 19 (shared_buffers 128 MB) | 8 | 156 | 29 |
| API (NestJS + Fastify, stand-in) | 1 | 67 | 71 |
| Agent (Node, stand-in) | 1 | 48 | 55 |
| Electron window | 4 | 301 | 110 |
| **Total** | | **572** | **265** |

Working set double-counts PostgreSQL shared memory. The real React bundle, API and worker threads will add memory: re-measure at the end of Phase 1. Electron is the biggest part.

## What you need to run (admin PowerShell, in `spikes\phase0`)
```powershell
# 1c + 4: services, 24 h, kill test, reboot
.\t4-service\service.ps1 -Action install
.\t4-service\service.ps1 -Action killtest
# ... reboot once, leave 24 h ...
.\t4-service\service.ps1 -Action report
# 1c power cut: start writing, pull the plug (not a normal shutdown), boot, then verify
node t1-postgres\crash-loop.mjs power-write
node t1-postgres\crash-loop.mjs power-verify
# 2c vendor report
node t2-mdb\read-mdb.mjs <path-to.mdb> --vendor <vendor-report.csv>
# 3 SQL Server
node t3-mssql\test.mjs sql  <server> 0 <db> <sqlUser> <password>
node t3-mssql\test.mjs ntlm <server> 0 <db> <DOMAIN-or-PC> <winUser> <password>
# 6 share
.\t6-share\share-test.ps1 -Unc '\\OTHERPC\share' -User 'OTHERPC\user'
# clean up
.\t4-service\service.ps1 -Action uninstall
```

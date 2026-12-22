// Run under several process time zones: the result must never change.
//   TZ=Asia/Kolkata node --test ...   TZ=UTC node --test ...   TZ=America/New_York node --test ...
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import MDBReader from "mdb-reader";
import { accessDateToWallClock } from "./wallclock.mjs";

test("wall clock is read from UTC fields, not converted", () => {
  // what mdb-reader hands us for a stored 2026-11-05 08:12:44
  const fromReader = new Date(Date.UTC(2026, 10, 5, 8, 12, 44));
  assert.equal(accessDateToWallClock(fromReader), "2026-11-05 08:12:44");
});

test("local getters would shift by the PC offset (the bug we must avoid)", () => {
  const fromReader = new Date(Date.UTC(2026, 10, 5, 8, 12, 44));
  const offsetMin = -fromReader.getTimezoneOffset();
  if (offsetMin === 0) return; // cannot show the shift on a UTC machine
  assert.notEqual(fromReader.getHours(), 8, "local getters shift the punch");
});

test("midnight and day-change edges keep their date", () => {
  assert.equal(accessDateToWallClock(new Date(Date.UTC(2026, 10, 30, 23, 59, 59))), "2026-11-30 23:59:59");
  assert.equal(accessDateToWallClock(new Date(Date.UTC(2026, 11, 1, 0, 0, 0))), "2026-12-01 00:00:00");
  assert.equal(accessDateToWallClock(new Date(Date.UTC(2026, 11, 1, 3, 59, 0))), "2026-12-01 03:59:00");
});

// Real-file check: value comes from the environment, never from the repository.
//   TIMS_REAL_MDB=<path>  TIMS_REAL_FIRST_PUNCH="yyyy-mm-dd HH:MM:SS" (as eSSL shows it on screen)
const real = process.env.TIMS_REAL_MDB, expected = process.env.TIMS_REAL_FIRST_PUNCH;
test("real file: first punch matches what eSSL shows", { skip: !real || !expected || !existsSync(real) }, () => {
  const r = new MDBReader(readFileSync(real));
  const rows = r.getTable("DeviceLogs_11_2026").getData({ columns: ["LogDate"], rowOffset: 0, rowLimit: 1 });
  assert.equal(accessDateToWallClock(rows[0].LogDate), expected);
});

// Access stores no time zone. mdb-reader returns a JS Date whose UTC fields hold the stored wall-clock value.
// Read the UTC fields and never convert: "2026-11-05 08:12:44" stays "2026-11-05 08:12:44" on any PC time zone.
const p = (n, w = 2) => String(n).padStart(w, "0");
export function accessDateToWallClock(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  return `${p(d.getUTCFullYear(), 4)}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
         `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

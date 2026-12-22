import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { combineDateTime, dateToWallClock, guessDateOrder, parseDatePart, parseDateTime, parseTimePart } from "../src/wallclock";
import { samples } from "./samples";

describe("date and time text", () => {
  const ok = (s: string, order: "DMY" | "MDY" | "YMD" = "DMY") => { const r = parseDateTime(s, order, 2030); return r.ok ? r.value : r.problem; };
  it("reads the common export formats as wall-clock time", () => {
    expect(ok("05-11-2026 08:12:44")).toBe("2026-11-05 08:12:44");
    expect(ok("2026-11-05 08:12:44")).toBe("2026-11-05 08:12:44");
    expect(ok("2026/11/05 08:12")).toBe("2026-11-05 08:12:00");
    expect(ok("05/11/26 8:12")).toBe("2026-11-05 08:12:00");
    expect(ok("05 Nov 2026 08:12:44")).toBe("2026-11-05 08:12:44");
    expect(ok("05-Nov-2026 8:12 PM")).toBe("2026-11-05 20:12:00");
    expect(ok("Nov 5, 2026 12:05 AM")).toBe("2026-11-05 00:05:00");
    expect(ok("11/05/2026 08:12:44", "MDY")).toBe("2026-11-05 08:12:44");
    expect(ok("2026-11-05T08:12:44")).toBe("2026-11-05 08:12:44");
    expect(ok("05.11.2026 08.12.44")).toBe("2026-11-05 08:12:44");
  });
  it("rejects impossible or ambiguous values instead of guessing", () => {
    expect(ok("31-11-2026 09:00:00")).toBe("date_invalid");
    expect(ok("29-02-2026 09:00")).toBe("date_invalid");
    expect(ok("29-02-2028 09:00")).toBe("2028-02-29 09:00:00");
    expect(ok("05-11-2026 24:00")).toBe("time_invalid");
    expect(ok("05-11-2026")).toBe("time_missing");
    expect(ok("")).toBe("date_missing");
    expect(ok("hello")).toBe("date_invalid");
    expect(ok("2026-11-05T08:12:44Z")).toBe("date_invalid"); // time-zone suffix: never converted, never guessed
    expect(ok("01-01-1999 08:00")).toBe("date_out_of_range"); // reset machine clock
    expect(ok("01-01-2155 08:00")).toBe("date_out_of_range");
  });
  it("combines separate date and time columns", () => {
    const c = (d: string, t: string) => { const r = combineDateTime(d, t, "DMY", 2030); return r.ok ? r.value : r.problem; };
    expect(c("2026-11-24", "08:12:44")).toBe("2026-11-24 08:12:44");
    expect(c("24/11/2026 00:00:00", "1899-12-30 08:12:44")).toBe("2026-11-24 08:12:44");
    expect(c("24/11/2026", "")).toBe("time_missing");
  });
  it("guesses day-first unless the data proves month-first", () => {
    expect(guessDateOrder(["05-11-2026", "13-11-2026"])).toBe("DMY");
    expect(guessDateOrder(["11/13/2026", "11/05/2026"])).toBe("MDY");
    expect(guessDateOrder(["05/11/2026"])).toBe("DMY");
    expect(guessDateOrder(["2026-11-05"])).toBe("YMD");
  });
  it("parses date and time parts on their own", () => {
    expect(parseDatePart("5-11-2026", "DMY")).toEqual({ y: 2026, m: 11, d: 5 });
    expect(parseTimePart("12:30 PM")).toEqual({ h: 12, mi: 30, s: 0 });
    expect(parseTimePart("13:30 PM")).toBeNull();
  });
});

describe("Access dates are wall-clock time on every PC time zone", () => {
  it("dateToWallClock reads UTC fields", () => {
    expect(dateToWallClock(new Date(Date.UTC(2026, 10, 5, 8, 12, 44)))).toBe("2026-11-05 08:12:44");
    expect(dateToWallClock(new Date("x"))).toBeNull();
  });
  it("reads the same first punch from the sample .mdb under four time zones", () => {
    const s = samples();
    const script = join(__dirname, "..", "dist", "index.js").replace(/\\/g, "/");
    const file = s.file("essl-etimetracklite.mdb").replace(/\\/g, "/");
    const code = `require('${script}').parseFile('${file}','x.mdb').then(r=>{let m=r.punches[0].at;for(const p of r.punches)if(p.at<m)m=p.at;console.log(m)})`;
    const seen = new Set<string>();
    for (const tz of ["Asia/Kolkata", "UTC", "America/New_York", "Pacific/Chatham"]) {
      seen.add(execFileSync(process.execPath, ["-e", code], { env: { ...process.env, TZ: tz } }).toString().trim());
    }
    expect([...seen]).toEqual([s.expected.essl.firstPunch]);
  });
});

// "Far fewer punches than usual" must stay quiet on days the whole company is off. 2026-11-29 is a Sunday.
import { describe, it, expect } from "vitest";
import { addDays } from "@tims/domain";
import { TimesheetService } from "../src/timesheet/timesheet.service";

const service = Object.create(TimesheetService.prototype) as TimesheetService;
function fake(rules: unknown[], holidays: unknown[], quiet: string[]) {
  const punches: unknown[] = [];
  for (let d = "2026-10-25"; d <= "2026-12-05"; d = addDays(d, 1)) {
    if (new Date(`${d}T00:00:00Z`).getUTCDay() !== 0 && !quiet.includes(d)) punches.push({ id: "m", name: "Gate", cu: "2026-12-31 00:00:00", d, n: 60 });
  }
  return { query: async (sql: string) => ({ rows: sql.includes("raw_punch") ? punches : sql.includes("FROM rule_setting") ? rules : sql.includes("FROM holiday") ? holidays : [] }) } as never;
}
const sunday = { scope: "company", scope_value: "", ef: "2026-01-01", rules: { weeklyOffDays: [0] } };
const days = async (db: never) => (await service.lowPunchWarnings(db, "2026-11-28", "2026-12-04")).map((x) => x.day);

describe("machines with far fewer punches than usual", () => {
  it("a working day with no punches is reported; the weekly off is not", async () => {
    expect(await days(fake([sunday], [], ["2026-12-02"]))).toEqual(["2026-12-02"]);
  });
  it("a company holiday is not reported; a holiday at one site only still is", async () => {
    expect(await days(fake([sunday], [{ d: "2026-12-02", name: "Festival", site: null }], ["2026-12-02"]))).toEqual([]);
    expect(await days(fake([sunday], [{ d: "2026-12-02", name: "Festival", site: "Unit 2" }], ["2026-12-02"]))).toEqual(["2026-12-02"]);
  });
  it("a department that works on the weekly off keeps the warning", async () => {
    const packing = { scope: "department", scope_value: "Packing", ef: "2026-01-01", rules: { weeklyOffDays: [1] } };
    expect(await days(fake([sunday, packing], [], []))).toEqual(["2026-11-29"]);
  });
});

// A leave balance for one person, one leave type and one calendar year. Pure, so it is tested without a database.

export interface LeaveTerms {
  yearlyDays: number | null;            // null: no balance is kept
  accrual: "yearly" | "monthly";        // all of it in January, or a twelfth each month
  carryMax: number | null;              // unused days that move to the next year; null: none
  balanceFrom: number | null;           // the first year whose unused days may be carried
}
export interface LeaveYear { taken: number; adjusted: number }
export interface LeaveBalance { carried: number; credited: number; adjusted: number; taken: number; left: number | null }

const round = (n: number) => Math.round(n * 100) / 100;
const two = (n: number) => String(n).padStart(2, "0");

/** Days credited in `year` up to `today`. A month counts when the person is employed on its 15th. */
export function leaveCredit(t: LeaveTerms, who: { joinedOn: string | null; leftOn: string | null }, year: number, today: string): number {
  if (t.yearlyDays === null || (who.joinedOn && who.joinedOn > `${year}-12-31`) || (who.leftOn && who.leftOn < `${year}-01-01`)) return 0;
  if (t.accrual === "yearly") return t.yearlyDays;
  let months = 0;
  for (let m = 1; m <= 12; m++) {
    const mid = `${year}-${two(m)}-15`;
    if (mid.slice(0, 7) <= today.slice(0, 7) && (!who.joinedOn || who.joinedOn <= mid) && (!who.leftOn || who.leftOn >= mid)) months++;
  }
  return round((t.yearlyDays * months) / 12);
}

export function leaveBalance(t: LeaveTerms, who: { joinedOn: string | null; leftOn: string | null }, years: Map<number, LeaveYear>, year: number, today: string): LeaveBalance {
  const carries = t.yearlyDays !== null && t.carryMax !== null && t.balanceFrom !== null && t.balanceFrom < year;
  let carried = 0, b!: LeaveBalance;
  for (let y = carries ? t.balanceFrom! : year; y <= year; y++) {
    const { taken, adjusted } = years.get(y) ?? { taken: 0, adjusted: 0 }, credited = leaveCredit(t, who, y, today);
    const left = round(carried + credited + adjusted - taken);
    b = { carried, credited, adjusted, taken, left: t.yearlyDays === null ? null : left };
    carried = carries ? Math.min(t.carryMax!, Math.max(0, left)) : 0;          // days overdrawn are not a debt next year
  }
  return b;
}

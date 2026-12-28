import type { Tables } from "@/lib/utils";
import { addDays, istDay } from "@/components/attendance/attendanceUtils";

/** A company holiday (0104). One row per date; the database derives "not absent" from it. */
export type CompanyHoliday = Pick<Tables<"company_holidays">, "id" | "day" | "name" | "description">;

/** `holiday_change_impact(day)` — counts only, what saving a change to that date touches. */
export type HolidayImpact = {
  error?: string;
  day: string;
  in_past: boolean;
  already_holiday: boolean;
  people: number;
  worked: number;
  reported_absent: number;
  leaves: number;
};

/** A typo (2026 → 2062) must not be able to create decades of holidays in one save. */
export const MAX_RANGE_DAYS = 31;

/** Every date from `from` to `to`, inclusive. Empty when the range is missing or backwards. */
export function datesBetween(from: string, to: string): string[] {
  if (!from || !to || to < from) return [];
  const out: string[] = [];
  for (let d = from; d <= to && out.length <= MAX_RANGE_DAYS; d = addDays(d, 1)) out.push(d);
  return out;
}

export function summariseImpact(list: HolidayImpact[]) {
  return {
    days: list.length,
    people: list[0]?.people ?? 0,
    worked: list.reduce((a, r) => a + r.worked, 0),
    reportedAbsent: list.reduce((a, r) => a + r.reported_absent, 0),
    leaves: list.reduce((a, r) => a + r.leaves, 0),
    past: list.some((r) => r.in_past),
    alreadyHoliday: list.filter((r) => r.already_holiday).length,
  };
}

/** "Today", "Tomorrow", "In 9 days" or "Passed". */
export function untilLabel(day: string, today = istDay()) {
  if (day === today) return "Today";
  if (day < today) return "Passed";
  const n = Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
  return n === 1 ? "Tomorrow" : `In ${n} days`;
}

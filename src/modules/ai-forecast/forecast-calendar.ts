import { addDays } from "../ai-insights/snapshot/build-snapshot";

/**
 * The dates of the retail events the forecast model knows (abc-ml `vn_calendar.py`), so a product's own past sales can be
 * read around them even before any forecast saw them. Lunar dates come from the same table as the model, valid 2018-2029.
 */
const FIXED: Record<string, [number, number]> = {
  valentine: [2, 14], womens_day_intl: [3, 8], back_to_school: [9, 5], double_9_9: [9, 9], double_10_10: [10, 10],
  womens_day_vn: [10, 20], singles_day: [11, 11], teachers_day: [11, 20], double_12_12: [12, 12], christmas: [12, 24],
};

const LUNAR: Record<number, { tet: string; trung_thu: string }> = {
  2018: { tet: "2018-02-16", trung_thu: "2018-09-24" }, 2019: { tet: "2019-02-05", trung_thu: "2019-09-13" },
  2020: { tet: "2020-01-25", trung_thu: "2020-10-01" }, 2021: { tet: "2021-02-12", trung_thu: "2021-09-21" },
  2022: { tet: "2022-02-01", trung_thu: "2022-09-10" }, 2023: { tet: "2023-01-22", trung_thu: "2023-09-29" },
  2024: { tet: "2024-02-10", trung_thu: "2024-09-17" }, 2025: { tet: "2025-01-29", trung_thu: "2025-10-06" },
  2026: { tet: "2026-02-17", trung_thu: "2026-09-25" }, 2027: { tet: "2027-02-06", trung_thu: "2027-09-15" },
  2028: { tet: "2028-01-26", trung_thu: "2028-10-03" }, 2029: { tet: "2029-02-13", trung_thu: "2029-09-22" },
};

const iso = (year: number, month: number, day: number) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/** The `nth` given weekday (0 Sunday … 6 Saturday) of a month. */
function nthWeekday(year: number, month: number, weekday: number, nth: number) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  return iso(year, month, 1 + ((weekday - first + 7) % 7) + 7 * (nth - 1));
}

/** Every event of the year, by id. Years outside the lunar table have no Tết or mid-autumn. */
export function eventDates(year: number): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [id, [month, day]] of Object.entries(FIXED)) result[id] = iso(year, month, day);
  result.mothers_day = nthWeekday(year, 5, 0, 2);
  // The day after the fourth Thursday of November.
  result.black_friday = addDays(nthWeekday(year, 11, 4, 4), 1);
  if (LUNAR[year]) Object.assign(result, LUNAR[year]);
  return result;
}

/** Events whose date falls between the two days (inclusive), oldest first. */
export function calendarEvents(from: string, to: string): Array<{ id: string; date: string }> {
  const events: Array<{ id: string; date: string }> = [];
  for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year++) {
    for (const [id, date] of Object.entries(eventDates(year))) if (date >= from && date <= to) events.push({ id, date });
  }
  return events.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

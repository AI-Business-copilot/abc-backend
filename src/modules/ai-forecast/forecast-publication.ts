/**
 * Whether a forecast came out in time for the first day it forecasts. The nightly analysis runs at 2 in the morning; a forecast
 * published before 6 (shop time) counts that day whole, a later one has lost it, whatever sold before or after.
 *
 * The rule depends only on the time, never on the sales: deciding by whether the day had already sold something would keep the
 * first days that sold nothing and drop the ones that sold, so the comparison would see too few sales on every late forecast's
 * first day (a run that happened after the shop opened found exactly that).
 */
export const FIRST_DAY_CUTOFF_HOUR = 6;

/** Whether a forecast published at `published` missed the start of `day` (shop time, UTC+7). */
export function publishedTooLateFor(day: string, published: Date): boolean {
  return published.getTime() >= Date.parse(`${day}T00:00:00+07:00`) + FIRST_DAY_CUTOFF_HOUR * 3_600_000;
}

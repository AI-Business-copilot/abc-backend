/**
 * Selling one lot down day by day, with and without a discount on it.
 *
 * Stock is sold first-expired-first-out, so a lot only sells once the lots that expire before it are gone (or have
 * expired themselves). A discount on the lot lifts demand only while that lot is the one being sold: until then
 * shoppers are served from the earlier lots at the normal price. The lift comes from the price-response model, which
 * says how many units the product sells over its next 7, 14 and 28 days at each discount; those are turned into a daily
 * rate for days 1-7, 8-14 and 15 onwards of a promotion.
 */

/** Units a day on days 1-7, 8-14 and 15 onwards (of a promotion, or counted from tomorrow for the normal pace). */
export type SegmentRates = readonly [number, number, number];

export interface CumulativeUnits { d7: number; d14: number; d28: number }

export const rateAt = (rates: SegmentRates, day: number) => (day <= 7 ? rates[0] : day <= 14 ? rates[1] : rates[2]);

/** The daily pace of each segment from the units expected over 7, 14 and 28 days; a segment never goes below zero. */
export function segmentRates(units: CumulativeUnits): SegmentRates {
  return [units.d7 / 7, Math.max(0, (units.d14 - units.d7) / 7), Math.max(0, (units.d28 - units.d14) / 14)];
}

export type Case = "low" | "mid" | "high";

export interface DiscountLevel {
  discountPercent: number;
  low: SegmentRates;
  mid: SegmentRates;
  high: SegmentRates;
}

export interface SimLot { id: string; quantity: number; /** Days from today to its expiry day; it can be sold up to and including that day. */ expiresInDays: number }

export interface LotSimInput {
  /** Days left to sell, counting tomorrow through the expiry day of the lot. */
  daysToExpiry: number;
  lots: readonly SimLot[];
  targetId: string;
  baseline: SegmentRates;
  levels: readonly DiscountLevel[];
}

export interface Outcome {
  /** Units of the lot sold at the full price and at the discount. */
  fullPriceUnits: number;
  discountedUnits: number;
  /** Units still in the lot when the simulated period ends: the expiry day for doing nothing, the handling mark for a promotion. */
  leftover: number;
}

export interface LotScenario {
  id: string;
  discountPercent: number;
  /** The day the discount starts, counting tomorrow as day 1, and how many days it runs, to the handling mark. */
  startDay: number;
  windowDays: number;
  /** The promotion runs longer than the 28 days the model looked at, so the pace of days 15-28 is carried on. */
  extrapolated: boolean;
  low: Outcome;
  mid: Outcome;
  high: Outcome;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/** Sells the lot day by day up to `endDay` (the expiry day by default). `level` null means no discount. */
export function simulateLot(input: LotSimInput, level: DiscountLevel | null, startDay: number, which: Case, endDay: number = input.daysToExpiry): Outcome {
  const target = input.lots.find((lot) => lot.id === input.targetId);
  if (!target || target.quantity <= 0) return { fullPriceUnits: 0, discountedUnits: 0, leftover: 0 };
  const queue = input.lots
    .filter((lot) => lot.quantity > 0)
    .map((lot) => ({ ...lot }))
    .sort((a, b) => a.expiresInDays - b.expiresInDays || a.id.localeCompare(b.id));
  let full = 0;
  let discounted = 0;

  for (let day = 1; day <= Math.min(endDay, input.daysToExpiry); day += 1) {
    const active = queue.filter((lot) => lot.quantity > 1e-9 && lot.expiresInDays >= day);
    if (!active.length) break;
    const promoDay = level !== null && day >= startDay;
    // The lift only happens when the discounted lot is the one shoppers are being sold.
    const rate = promoDay && active[0].id === input.targetId ? rateAt(level[which], day - startDay + 1) : rateAt(input.baseline, day);
    let demand = rate;
    for (const lot of active) {
      if (demand <= 1e-9) break;
      const take = Math.min(demand, lot.quantity);
      lot.quantity -= take;
      demand -= take;
      if (lot.id === input.targetId) {
        if (promoDay) discounted += take;
        else full += take;
      }
    }
  }
  const sold = full + discounted;
  return { fullPriceUnits: round1(full), discountedUnits: round1(discounted), leftover: round1(Math.max(0, target.quantity - sold)) };
}

/** The last day of the promotion: the day the lot has `clearanceDays` left. Below 1 the lot is already past the mark and has no promotion phase. */
export const markDayOf = (daysToExpiry: number, clearanceDays: number) => daysToExpiry - clearanceDays;

/** The shortest promotion worth simulating. */
const MIN_WINDOW_DAYS = 7;

/**
 * When a discount could start: tomorrow, or once the lot has `discountDays` left, if that leaves at least a week before
 * the handling mark. Nothing when the lot is already past the mark.
 */
export function startDays(daysToExpiry: number, discountDays: number, clearanceDays: number): number[] {
  const mark = markDayOf(daysToExpiry, clearanceDays);
  if (mark < 1) return [];
  const later = daysToExpiry - discountDays;
  return later >= 2 && mark - later + 1 >= MIN_WINDOW_DAYS ? [1, later] : [1];
}

export interface LotSimOptions extends LotSimInput { discountDays: number; clearanceDays: number }

/**
 * Doing nothing (selling normally to the expiry day), then the promotion phase up to the handling mark: no discount at
 * all, and every discount level at every start day. What is left at the mark is handled in the second phase, which the
 * owner decides; a promotion is not simulated past the mark.
 */
export function buildLotScenarios(input: LotSimOptions): { baseline: LotScenario; markDay: number; noPromotion: LotScenario | null; scenarios: LotScenario[] } {
  const markDay = markDayOf(input.daysToExpiry, input.clearanceDays);
  const run = (level: DiscountLevel | null, start: number, end: number) => ({
    low: simulateLot(input, level, start, "low", end), mid: simulateLot(input, level, start, "mid", end), high: simulateLot(input, level, start, "high", end),
  });
  const baseline: LotScenario = { id: "none", discountPercent: 0, startDay: 1, windowDays: 0, extrapolated: false, ...run(null, 1, input.daysToExpiry) };
  if (markDay < 1) return { baseline, markDay, noPromotion: null, scenarios: [] };
  const noPromotion: LotScenario = { id: "none-mark", discountPercent: 0, startDay: 1, windowDays: 0, extrapolated: false, ...run(null, 1, markDay) };
  const scenarios = startDays(input.daysToExpiry, input.discountDays, input.clearanceDays).flatMap((start) => input.levels.map((level): LotScenario => {
    const windowDays = markDay - start + 1;
    return { id: `d${level.discountPercent}-s${start}`, discountPercent: level.discountPercent, startDay: start, windowDays, extrapolated: windowDays > 28, ...run(level, start, markDay) };
  }));
  return { baseline, markDay, noPromotion, scenarios };
}

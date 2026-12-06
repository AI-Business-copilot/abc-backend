/**
 * Selling one lot down day by day, with and without a discount on it.
 *
 * Stock is sold first-expired-first-out, so a lot only sells once the lots that expire before it are gone (or have
 * expired themselves). A discount on the lot lifts demand only while that lot is the one being sold: until then
 * shoppers are served from the earlier lots at the normal price. The lift comes from the price-response model, which
 * says how many units the product sells over its next 7, 14 and 28 days at each discount; those are turned into a daily
 * rate for days 1-7, 8-14 and 15 onwards of a promotion.
 *
 * The shop stops selling a lot at its handling mark (`clearanceDays` before expiry): what is left then goes back to the
 * supplier when the lot was bought on near-expiry return terms, otherwise it is quarantined and scrapped once expired.
 * So every lot, the earlier ones included, leaves the shelf at its own mark, and a lot is only simulated up to its mark.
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
  /** Days before its expiry at which a lot leaves the shelf. 0 (the default) sells every lot to its expiry day. */
  clearanceDays?: number;
}

export interface Outcome {
  /** Units of the lot sold at the full price and at the discount. */
  fullPriceUnits: number;
  discountedUnits: number;
  /** Units still in the lot when the simulated period ends: the handling mark. */
  leftover: number;
}

/** What a way of selling the lot comes to in money, the handling of what is left at the mark included. */
export interface LotMoney {
  /** Takings from the units sold, at the full price and at the discount. */
  revenue: number;
  /** What the discount takes off the price of the units sold during it. */
  discountGiven: number;
  /** What the supplier pays back for the units returned at the mark; 0 when the lot is quarantined. */
  refund: number;
  /** Units the supplier takes back at the mark: what is left, within its return cap for the cycle; 0 when quarantined. */
  returnedUnits: number;
  /** The cost of what is left at the mark that is not got back: all of it when quarantined, the unrefunded part when returned. */
  writeOff: number;
  /** Everything got back for the lot (takings and refund) less what the whole lot cost. */
  result: number;
}

export type CaseResult = Outcome & LotMoney;

export interface LotScenario {
  id: string;
  discountPercent: number;
  /** The day the discount starts, counting tomorrow as day 1, and how many days it runs, to the handling mark. */
  startDay: number;
  windowDays: number;
  /** The promotion runs longer than the 28 days the model looked at, so the pace of days 15-28 is carried on. */
  extrapolated: boolean;
  low: CaseResult;
  mid: CaseResult;
  high: CaseResult;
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

  const offShelf = input.clearanceDays ?? 0;
  for (let day = 1; day <= Math.min(endDay, input.daysToExpiry); day += 1) {
    // A lot sells up to and including the day it reaches its handling mark (its expiry day when there is no mark).
    const active = queue.filter((lot) => lot.quantity > 1e-9 && lot.expiresInDays - offShelf >= day);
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

export interface LotSimOptions extends LotSimInput {
  discountDays: number;
  clearanceDays: number;
  /** The lot's price, cost and units, to turn the units into money. */
  price: number;
  cost: number;
  quantity: number;
  /** The share of the cost the supplier pays back for what is returned at the mark, 0-100; null when it does not take the lot back. */
  refundPct: number | null;
  /**
   * The most units the supplier still takes back at the mark under its return cap for that cycle; null or left out when
   * it has no cap. What is left beyond it is quarantined and written off like a lot that cannot go back.
   */
  refundCap?: number | null;
}

const round0 = (value: number) => Math.round(value);

/** The money of one case: the units sold, then what is left at the mark returned for `refundPct`% of its cost or written off. */
export function moneyOf(outcome: Outcome, discountPercent: number, lot: Pick<LotSimOptions, "price" | "cost" | "quantity" | "refundPct" | "refundCap">): LotMoney {
  const full = outcome.fullPriceUnits * lot.price;
  const discounted = outcome.discountedUnits * lot.price * (1 - discountPercent / 100);
  const leftCost = outcome.leftover * lot.cost;
  // Only what the supplier's cap still allows goes back; the rest is written off.
  const returnedUnits = lot.refundPct === null ? 0 : lot.refundCap == null ? outcome.leftover : Math.min(outcome.leftover, Math.max(0, lot.refundCap));
  const refund = lot.refundPct === null ? 0 : returnedUnits * lot.cost * (lot.refundPct / 100);
  return {
    revenue: round0(full + discounted),
    discountGiven: round0(outcome.discountedUnits * lot.price * (discountPercent / 100)),
    refund: round0(refund),
    returnedUnits: Math.round(returnedUnits * 10) / 10,
    writeOff: round0(leftCost - refund),
    result: round0(full + discounted + refund - lot.quantity * lot.cost),
  };
}

/** Below this many dong a discount is not counted as better than keeping the price. */
const MIN_GAIN = 1;

/**
 * The discount to advise: the one whose expected result beats keeping the price to the mark by the most. None when the
 * model does not lift sales as the price falls (only the cost of a discount would show) or when no discount beats it.
 * A tie goes to the smaller discount, then the later start.
 */
export function pickRecommended(noPromotion: LotScenario | null, scenarios: readonly LotScenario[], responsive: boolean): string | null {
  if (!responsive || !noPromotion) return null;
  let best: LotScenario | null = null;
  for (const scenario of scenarios) {
    if (scenario.mid.result <= noPromotion.mid.result + MIN_GAIN) continue;
    if (!best || scenario.mid.result > best.mid.result + MIN_GAIN
      || (Math.abs(scenario.mid.result - best.mid.result) <= MIN_GAIN && (scenario.discountPercent < best.discountPercent || (scenario.discountPercent === best.discountPercent && scenario.startDay > best.startDay)))) best = scenario;
  }
  return best?.id ?? null;
}

/**
 * The promotion phase up to the handling mark: keeping the price (the one baseline: sell normally, then return or
 * quarantine what is left at the mark), and every discount level at every start day, each with its money. Nothing when
 * the lot is already at or past the mark.
 */
export function buildLotScenarios(input: LotSimOptions): { markDay: number; noPromotion: LotScenario | null; scenarios: LotScenario[] } {
  const markDay = markDayOf(input.daysToExpiry, input.clearanceDays);
  if (markDay < 1) return { markDay, noPromotion: null, scenarios: [] };
  const sim: LotSimInput = { ...input, clearanceDays: input.clearanceDays };
  const run = (level: DiscountLevel | null, start: number) => {
    const discount = level?.discountPercent ?? 0;
    const one = (which: Case): CaseResult => {
      const outcome = simulateLot(sim, level, start, which, markDay);
      return { ...outcome, ...moneyOf(outcome, discount, input) };
    };
    return { low: one("low"), mid: one("mid"), high: one("high") };
  };
  const noPromotion: LotScenario = { id: "none", discountPercent: 0, startDay: 1, windowDays: 0, extrapolated: false, ...run(null, 1) };
  const scenarios = startDays(input.daysToExpiry, input.discountDays, input.clearanceDays).flatMap((start) => input.levels.map((level): LotScenario => {
    const windowDays = markDay - start + 1;
    return { id: `d${level.discountPercent}-s${start}`, discountPercent: level.discountPercent, startDay: start, windowDays, extrapolated: windowDays > 28, ...run(level, start) };
  }));
  return { markDay, noPromotion, scenarios };
}

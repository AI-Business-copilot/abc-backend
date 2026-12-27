import { arrivalOffset, arrivalsFrom, PROJECTION_DAYS } from "../ai-forecast/stockout";
import { openingStock, projectSellableLevels } from "../ai-forecast/sellable-stock";
import type { ReplenishmentSuggestion } from "../ai-forecast/replenishment";
import { computeSafetyStock } from "../ai-forecast/safety-stock";
import { addDays } from "./snapshot/build-snapshot";
import type { InsightSettings, VariantSnapshot } from "./types";

/** A run of days without enough stock: from and to are the first and last such day (dates, both included). */
export interface ShortagePeriod {
  fromOffset: number;
  toOffset: number;
  from: string;
  to: string;
  /** Days in the run on which some sales could not be met (a day with no expected sales is not counted). */
  days: number;
  /** Units of expected sales the stock could not meet in the run. */
  units: number;
}

export interface ShortageSummary {
  periods: ShortagePeriod[];
  days: number;
  units: number;
  /** The last projected day is still short: the shortage goes on past the horizon. */
  beyondHorizon: boolean;
}

/** How the sales pace behind a projection was worked out. */
export type ProjectionBasis = "FORECAST" | "AVERAGE";

export interface StockProjection {
  basis: ProjectionBasis;
  /**
   * Stock that can be sold at the end of each day from today (day 0), if sales follow the forecast and the orders arrive on
   * their dates; lots stop at their handling mark.
   */
  stock: number[];
  /** What can be sold today: the walk's starting point. */
  sellableStart: number;
  /**
   * Units taken out at the start of each day because their lot reached its mark. Goods ordered now have no known date and
   * sell after the lots, so these stay the same whatever is ordered: a walk for another quantity reuses them.
   */
  writeOff: number[];
  /** Expected sales on each of those days. */
  demand: number[];
  /** The same days if the suggested quantity were ordered today and arrived after the lead time; null without a suggestion. */
  withOrder: { qty: number; arrivalOffset: number; stock: number[]; shortage: ShortageSummary } | null;
  /** The days without enough stock if nothing more is ordered (only the orders on the way arrive). */
  shortage: ShortageSummary;
  /** Orders on the way, by the day they are counted as arriving (a late one counts as tomorrow). */
  arrivals: Array<{ offset: number; poCode: string; qty: number; overdue: boolean }>;
  /** First day (0 = today) the stock would run out; null when it lasts through the horizon. */
  stockoutOffset: number | null;
  safetyStock: number | null;
  /** The days the lead time covers: when goods could arrive if an order were placed today. */
  leadTimeDays: number;
}

const round = (value: number) => Math.round(value * 10) / 10;
const SHORT = 1e-6;

/**
 * Groups the days on which sales go unmet into runs. A day with no expected sales (a closed day, say) while the shelf
 * is still empty does not break a run; it is only not counted as a day of missed sales.
 */
export function summarizeShortage(unmet: readonly number[], levels: readonly number[], demand: readonly number[], today: string): ShortageSummary {
  const periods: ShortagePeriod[] = [];
  let open: ShortagePeriod | null = null;
  for (let day = 0; day < unmet.length; day++) {
    const short = unmet[day] > SHORT;
    const bridges = !short && open !== null && (demand[day] ?? 0) <= SHORT && levels[day] <= SHORT;
    if (short) {
      if (!open) {
        open = { fromOffset: day, toOffset: day, from: addDays(today, day), to: addDays(today, day), days: 0, units: 0 };
        periods.push(open);
      }
      open.toOffset = day;
      open.to = addDays(today, day);
      open.days += 1;
      open.units += unmet[day];
    } else if (!bridges) open = null;
  }
  for (const period of periods) period.units = round(period.units);
  const last = unmet.length - 1;
  return {
    periods,
    days: periods.reduce((sum, period) => sum + period.days, 0),
    units: round(periods.reduce((sum, period) => sum + period.units, 0)),
    beyondHorizon: last >= 0 && periods.length > 0 && periods[periods.length - 1].toOffset === last,
  };
}

/**
 * The stock over the next days for one product, from the same walk of the stock that can be sold the stock-out alert and
 * the suggestion use, so the day it reaches zero is the day the alert names. Null when there is neither a usable forecast
 * nor a sales average to walk with.
 */
/**
 * The reserve the stock is kept above: the one the suggestion was counted with, or, with nothing to order, the same
 * calculation for the product as it stands, so the next order can still be dated; the owner's minimum as a last resort.
 */
function reserveFor(variant: VariantSnapshot, suggestion: ReplenishmentSuggestion | null, settings: InsightSettings | undefined): number | null {
  const details = (suggestion?.details ?? {}) as Record<string, unknown>;
  if (typeof details.safetyStock === "number") return details.safetyStock;
  const forecast = variant.forecast?.status === "OK" ? variant.forecast : null;
  const supply = variant.supply;
  if (settings && forecast && supply) {
    return computeSafetyStock({
      forecast, leadTimeDays: supply.leadTimeDays, reviewPeriodDays: supply.reviewPeriodDays, baseServiceLevelPct: settings.forecast.serviceLevelPct,
      importance: variant.importance ?? "B", leadTimeSpreadDays: supply.leadTimeSpreadDays ?? null, leadTimeReceipts: supply.leadTimeReceipts ?? 0,
      manualMin: variant.safetyStockQty,
    }).value;
  }
  return variant.safetyStockQty > 0 ? variant.safetyStockQty : null;
}

export function buildStockProjection(variant: VariantSnapshot, today: string, suggestion: ReplenishmentSuggestion | null, settings?: InsightSettings): StockProjection | null {
  const forecast = variant.forecast?.status === "OK" ? variant.forecast : null;
  const demandRates = forecast ? forecast.dailyRates.slice(0, PROJECTION_DAYS) : variant.avgDaily30 > 0 ? Array<number>(PROJECTION_DAYS).fill(variant.avgDaily30) : null;
  if (!demandRates || demandRates.length === 0) return null;

  const incoming = variant.incoming ?? [];
  const leadTimeDays = variant.supply?.leadTimeDays ?? variant.leadTimeDays;
  const opening = openingStock(variant, today, settings);
  const arrivals = arrivalsFrom(incoming, today);
  const base = projectSellableLevels(opening, demandRates, arrivals);

  let withOrder: StockProjection["withOrder"] = null;
  if (suggestion && suggestion.suggestedQty > 0) {
    const offset = Math.max(1, leadTimeDays);
    const walk = projectSellableLevels(opening, demandRates, [...arrivals, { offset, qty: suggestion.suggestedQty }].sort((a, b) => a.offset - b.offset));
    const full = summarizeShortage(walk.unmet, walk.levels, demandRates, today);
    // Only the shortage before the order lands is what ordering today cannot prevent; a later one is for the next order.
    const periods = full.periods.filter((period) => period.fromOffset < offset);
    withOrder = {
      qty: suggestion.suggestedQty, arrivalOffset: offset, stock: walk.levels.map(round),
      shortage: {
        periods,
        days: periods.reduce((sum, period) => sum + period.days, 0),
        units: round(periods.reduce((sum, period) => sum + period.units, 0)),
        beyondHorizon: full.beyondHorizon && periods.length === full.periods.length,
      },
    };
  }

  const safety = reserveFor(variant, suggestion, settings);
  return {
    basis: forecast ? "FORECAST" : "AVERAGE",
    stock: base.levels.map(round),
    sellableStart: round(opening.sellableNow),
    writeOff: base.writeOff.map((value) => Math.round(value * 1000) / 1000),
    demand: demandRates.map(round),
    withOrder,
    shortage: summarizeShortage(base.unmet, base.levels, demandRates, today),
    arrivals: incoming
      .filter((po) => po.qty > 0)
      .map((po) => ({ offset: arrivalOffset(po.arrivalDate, today), poCode: po.poCode, qty: po.qty, overdue: po.overdue }))
      .sort((a, b) => a.offset - b.offset),
    stockoutOffset: base.stockoutOffset,
    safetyStock: safety === null ? null : round(safety),
    leadTimeDays,
  };
}

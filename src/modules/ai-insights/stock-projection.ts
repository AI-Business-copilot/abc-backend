import { arrivalOffset, arrivalsFrom, projectStockLevels, PROJECTION_DAYS } from "../ai-forecast/stockout";
import type { ReplenishmentSuggestion } from "../ai-forecast/replenishment";
import type { VariantSnapshot } from "./types";

/** How the sales pace behind a projection was worked out. */
export type ProjectionBasis = "FORECAST" | "AVERAGE";

export interface StockProjection {
  basis: ProjectionBasis;
  /** Stock at the end of each day from today (day 0), if sales follow the forecast and the orders arrive on their dates. */
  stock: number[];
  /** Expected sales on each of those days. */
  demand: number[];
  /** The same days if the suggested quantity were ordered today and arrived after the lead time; null without a suggestion. */
  withOrder: { qty: number; arrivalOffset: number; stock: number[] } | null;
  /** Orders on the way, by the day they are counted as arriving (a late one counts as tomorrow). */
  arrivals: Array<{ offset: number; poCode: string; qty: number; overdue: boolean }>;
  /** First day (0 = today) the stock would run out; null when it lasts through the horizon. */
  stockoutOffset: number | null;
  safetyStock: number | null;
  /** The days the lead time covers: when goods could arrive if an order were placed today. */
  leadTimeDays: number;
}

const round = (value: number) => Math.round(value * 10) / 10;

/**
 * The stock over the next days for one product, from the same walk the stock-out alert uses, so the day it reaches zero
 * is the day the alert names. It counts all stock (what the alert counts); the suggested quantity separately leaves out
 * what may not sell before its date. Null when there is neither a usable forecast nor a sales average to walk with.
 */
export function buildStockProjection(variant: VariantSnapshot, today: string, suggestion: ReplenishmentSuggestion | null): StockProjection | null {
  const forecast = variant.forecast?.status === "OK" ? variant.forecast : null;
  const demandRates = forecast ? forecast.dailyRates.slice(0, PROJECTION_DAYS) : variant.avgDaily30 > 0 ? Array<number>(PROJECTION_DAYS).fill(variant.avgDaily30) : null;
  if (!demandRates || demandRates.length === 0) return null;

  const incoming = variant.incoming ?? [];
  const leadTimeDays = variant.supply?.leadTimeDays ?? variant.leadTimeDays;
  const stock = Math.max(0, variant.stockAvailable);
  const arrivals = arrivalsFrom(incoming, today);
  const base = projectStockLevels(stock, demandRates, arrivals);

  let withOrder: StockProjection["withOrder"] = null;
  if (suggestion && suggestion.suggestedQty > 0) {
    const offset = Math.max(1, leadTimeDays);
    const levels = projectStockLevels(stock, demandRates, [...arrivals, { offset, qty: suggestion.suggestedQty }].sort((a, b) => a.offset - b.offset)).levels;
    withOrder = { qty: suggestion.suggestedQty, arrivalOffset: offset, stock: levels.map(round) };
  }

  const details = (suggestion?.details ?? {}) as Record<string, unknown>;
  const safety = typeof details.safetyStock === "number" ? details.safetyStock : variant.safetyStockQty > 0 ? variant.safetyStockQty : null;
  return {
    basis: forecast ? "FORECAST" : "AVERAGE",
    stock: base.levels.map(round),
    demand: demandRates.map(round),
    withOrder,
    arrivals: incoming
      .filter((po) => po.qty > 0)
      .map((po) => ({ offset: arrivalOffset(po.arrivalDate, today), poCode: po.poCode, qty: po.qty, overdue: po.overdue }))
      .sort((a, b) => a.offset - b.offset),
    stockoutOffset: base.stockoutOffset,
    safetyStock: safety === null ? null : round(safety),
    leadTimeDays,
  };
}

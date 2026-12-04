import { SERVICE_LEVELS, SERVICE_LEVEL_Z } from "../ai-insights/settings";
import type { ForecastResult, QuantileBand } from "./forecast";

/** How much a product matters to the shop's profit: A is the best sellers, C the ones that earn little or nothing. */
export type Importance = "A" | "B" | "C";

/** Receipts from a supplier needed before its delivery delays are measured; fewer than this and nothing is added for late goods. */
export const MIN_SPREAD_RECEIPTS = 5;
/** Products share the profit of the shop 70% / 20% / 10% between A, B and C. */
export const IMPORTANCE_CUTS = { a: 0.7, b: 0.9 };
/** With fewer profitable products than this a ranking says little, so every product stays B. */
export const MIN_RANKED_PRODUCTS = 5;
/** A product younger than this has no sales record to rank by. */
export const IMPORTANCE_MIN_AGE_DAYS = 28;

const BAND_LEVELS: Array<[key: keyof QuantileBand, level: number]> = [
  ["p05", 0.05], ["p10", 0.1], ["p25", 0.25], ["p50", 0.5], ["p75", 0.75], ["p90", 0.9], ["p95", 0.95],
];
const MAX_BAND_LEVEL_PCT = 95;

const round = (value: number, digits = 1) => Number(value.toFixed(digits));

/** Interpolates a window's demand quantile at the requested service level; null above the largest published level. */
function bandAt(band: QuantileBand, level: number): number | null {
  if (level > BAND_LEVELS[BAND_LEVELS.length - 1][1] || level < BAND_LEVELS[0][1]) return null;
  for (let index = 1; index < BAND_LEVELS.length; index++) {
    const [lowKey, low] = BAND_LEVELS[index - 1];
    const [highKey, high] = BAND_LEVELS[index];
    if (level <= high) return band[lowKey] + (band[highKey] - band[lowKey]) * ((level - low) / (high - low));
  }
  return null;
}

/**
 * Safety stock from the calibrated demand distribution: the service-level quantile of the demand over `windowDays` minus its mean.
 * The 7/14/28-day windows are interpolated on sqrt(days), the scaling of independent daily demand.
 */
export function quantileSafetyStock(forecast: ForecastResult, windowDays: number, serviceLevelPct: number): number | null {
  const quantiles = forecast.details?.quantiles;
  if (!quantiles || forecast.details?.selectionReason !== "MODEL") return null;
  const level = serviceLevelPct / 100;
  const points: Array<[days: number, extra: number]> = [];
  for (const [window, days] of [["d7", 7], ["d14", 14], ["d28", 28]] as const) {
    const quantile = bandAt(quantiles[window], level);
    if (quantile === null) return null;
    points.push([days, Math.max(0, quantile - forecast.totals[window])]);
  }
  if (windowDays <= 7) return points[0][1] * Math.sqrt(Math.max(windowDays, 0) / 7);
  if (windowDays >= 28) return points[2][1] * Math.sqrt(windowDays / 28);
  const [[d0, e0], [d1, e1]] = windowDays <= 14 ? [points[0], points[1]] : [points[1], points[2]];
  const share = (Math.sqrt(windowDays) - Math.sqrt(d0)) / (Math.sqrt(d1) - Math.sqrt(d0));
  return e0 + (e1 - e0) * share;
}

/** The shop's service level moved one step up for a product of class A and one step down for class C, within the levels it offers. */
export function serviceLevelFor(basePct: number, importance: Importance): number {
  const levels = [...SERVICE_LEVELS].sort((a, b) => a - b);
  let index = levels.findIndex((level) => level >= basePct);
  if (index < 0) index = levels.length - 1;
  const shift = importance === "A" ? 1 : importance === "C" ? -1 : 0;
  return levels[Math.min(levels.length - 1, Math.max(0, index + shift))];
}

export interface SafetyStockInput {
  forecast: ForecastResult;
  leadTimeDays: number;
  reviewPeriodDays: number;
  /** The shop's service level; the product's own is worked out from it and its importance. */
  baseServiceLevelPct: number;
  importance: Importance;
  /** Standard deviation of past delivery times of the supplier, in days; null when it has not been measured. */
  leadTimeSpreadDays: number | null;
  leadTimeReceipts: number;
  /** The minimum the owner asked to keep; 0 when none. */
  manualMin: number;
}

export interface SafetyStock {
  /** What the replenishment keeps in reserve: the larger of the owner's minimum and the calculated amount. */
  value: number;
  /** Calculated amount, before the owner's minimum is applied. */
  auto: number;
  /** For demand that may run above the forecast over the days the order has to cover. */
  demandPart: number;
  /** For goods that may arrive later than usual; 0 when the supplier's delays are not known. */
  leadTimePart: number;
  manualMin: number;
  /** The owner's minimum is what is used. */
  usedManual: boolean;
  /** The days the demand part covers: delivery time plus the ordering cycle. */
  windowDays: number;
  serviceLevelPct: number;
  baseServiceLevelPct: number;
  importance: Importance;
  /** How the demand part was worked out: from the forecast's own range, or from the day-to-day spread of sales. */
  method: "RANGE" | "SPREAD";
  /** Delays of the supplier were measured from enough receipts. */
  leadTimeMeasured: boolean;
  leadTimeSpreadDays: number | null;
  leadTimeReceipts: number;
}

const zOf = (level: number) => SERVICE_LEVEL_Z[level] ?? SERVICE_LEVEL_Z[90];

/**
 * The reserve kept on top of the expected demand so a product does not run out when sales run above the forecast or goods
 * come late. It is worked out again for every product from its own forecast, supplier and importance, and never goes below
 * the minimum the owner set:
 *   demand part  = what demand over (delivery time + ordering cycle) may exceed its forecast by, at the product's service level
 *   delay part   = service-level factor x spread of delivery times x daily demand (only with enough receipts)
 *   calculated   = sqrt(demand part^2 + delay part^2)
 */
export function computeSafetyStock(input: SafetyStockInput): SafetyStock {
  const { forecast, leadTimeDays, reviewPeriodDays, baseServiceLevelPct, importance, leadTimeSpreadDays, leadTimeReceipts, manualMin } = input;
  const windowDays = Math.max(1, leadTimeDays + reviewPeriodDays);
  const serviceLevelPct = serviceLevelFor(baseServiceLevelPct, importance);
  const z = zOf(serviceLevelPct);

  // The published range stops at 95%; above it the 95% figure is scaled by the service-level factors.
  const within = Math.min(serviceLevelPct, MAX_BAND_LEVEL_PCT);
  const fromRange = quantileSafetyStock(forecast, windowDays, within);
  const demandPart = fromRange === null
    ? z * forecast.dailySigma * Math.sqrt(windowDays)
    : serviceLevelPct > within ? fromRange * (z / zOf(within)) : fromRange;

  const leadTimeMeasured = leadTimeSpreadDays !== null && leadTimeReceipts >= MIN_SPREAD_RECEIPTS;
  const leadTimePart = leadTimeMeasured ? z * (leadTimeSpreadDays as number) * Math.max(0, forecast.dailyRate) : 0;
  const auto = Math.sqrt(demandPart ** 2 + leadTimePart ** 2);
  const minimum = Math.max(0, manualMin);

  return {
    value: round(Math.max(minimum, auto)),
    auto: round(auto), demandPart: round(demandPart), leadTimePart: round(leadTimePart),
    manualMin: minimum, usedManual: minimum > auto, windowDays, serviceLevelPct, baseServiceLevelPct, importance,
    method: fromRange === null ? "SPREAD" : "RANGE", leadTimeMeasured, leadTimeSpreadDays, leadTimeReceipts,
  };
}

/** The numbers of a safety stock as flat fields, so they can be stored with a suggestion and shown to the owner. */
export function safetyDetails(safety: SafetyStock): Record<string, number | string | boolean | null> {
  return {
    safetyStock: safety.value,
    safetyAuto: safety.auto,
    safetyDemandPart: safety.demandPart,
    safetyLeadTimePart: safety.leadTimePart,
    safetyManualMin: safety.manualMin,
    safetyUsedManual: safety.usedManual,
    safetyWindowDays: safety.windowDays,
    safetyMethod: safety.method,
    serviceLevelPct: safety.serviceLevelPct,
    baseServiceLevelPct: safety.baseServiceLevelPct,
    importance: safety.importance,
    leadTimeMeasured: safety.leadTimeMeasured,
    leadTimeSpreadDays: safety.leadTimeSpreadDays === null ? null : round(safety.leadTimeSpreadDays),
    leadTimeReceipts: safety.leadTimeReceipts,
  };
}

/**
 * Ranks the products of a shop by the profit they made lately and gives each a class: the first products making 70% of the
 * profit are A, those up to 90% are B, the rest are C. A product that sells but earns nothing is C. With too few profitable
 * products to rank, every one of them stays B.
 */
export function classifyImportance(rows: ReadonlyArray<{ variantId: string; profit: number; units: number }>): Map<string, Importance> {
  const result = new Map<string, Importance>();
  for (const row of rows) if (row.profit <= 0 && row.units > 0) result.set(row.variantId, "C");
  const ranked = rows.filter((row) => row.profit > 0).sort((a, b) => b.profit - a.profit);
  if (ranked.length < MIN_RANKED_PRODUCTS) {
    for (const row of ranked) result.set(row.variantId, "B");
    return result;
  }
  const total = ranked.reduce((sum, row) => sum + row.profit, 0);
  let before = 0;
  for (const row of ranked) {
    const share = before / total;
    result.set(row.variantId, share < IMPORTANCE_CUTS.a ? "A" : share < IMPORTANCE_CUTS.b ? "B" : "C");
    before += row.profit;
  }
  return result;
}

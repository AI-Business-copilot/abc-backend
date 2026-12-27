import { addDays } from "../ai-insights/snapshot/build-snapshot";
import type { InsightSettings, Severity, VariantSnapshot } from "../ai-insights/types";
import { computeSafetyStock, safetyDetails } from "./safety-stock";
import { arrivalsFrom, assessRisk } from "./stockout";
import { sellableStockOf, sumBetween } from "./sellable-stock";

export { quantileSafetyStock } from "./safety-stock";

export interface ReplenishmentSuggestion {
  variantId: string;
  supplierId: string | null;
  supplierName: string | null;
  suggestedQty: number;
  unitCost: number;
  amount: number;
  urgency: Severity;
  confidence: "HIGH" | "MEDIUM" | "LOW" | null;
  orderByDate: string | null;
  stockoutDate: string | null;
  details: Record<string, unknown>;
}

const round = (value: number, digits = 2) => Number(value.toFixed(digits));

/** Rounds up to at least the minimum order and to a whole multiple (supplier multiple / pack size). */
export function roundOrderQty(raw: number, minOrderQty: number, orderMultiple: number): number {
  const needed = Math.max(Math.ceil(raw), Math.max(1, minOrderQty));
  const step = Math.max(1, orderMultiple);
  return Math.ceil(needed / step) * step;
}

/**
 * II03: order-up-to replenishment, counted from the day the order would land.
 *   An order placed today lands after the lead time (day `a`). Orders are repeated every review period, so what it has to
 *   cover is the demand from day `a` to the day the next order lands, plus the safety stock:
 *     target   = forecast demand over the review period after it lands + safety stock
 *     on hand  = stock that can be sold projected for day `a` (sales that stock cannot meet are lost), less what reaches its
 *                handling mark unsold within that period, + goods landing in that period
 *     quantity = target - on hand, rounded to the supplier's minimum and multiple.
 *   While stock lasts until the order lands this equals "demand over (lead time + review period) + safety - (stock + on order)";
 *   it differs only when stock runs out first, where the sales lost meanwhile are not ordered again.
 * Only products whose position (stock + on order) is at or below the reorder point (demand over the lead time + safety stock),
 * or that are at stockout risk, get a suggestion.
 */
export function suggestReplenishment(v: VariantSnapshot, today: string, settings: InsightSettings): ReplenishmentSuggestion | null {
  const forecast = v.forecast;
  const supply = v.supply;
  if (!forecast || forecast.status !== "OK" || !supply || !(forecast.dailyRate > 0)) return null;

  const rate = forecast.dailyRate;
  const leadTime = supply.leadTimeDays;
  const review = supply.reviewPeriodDays;
  const protectionDays = leadTime + review;
  const lands = Math.max(1, leadTime);
  if (lands + review > forecast.dailyRates.length) return null;

  const safety = computeSafetyStock({
    forecast, leadTimeDays: leadTime, reviewPeriodDays: review, baseServiceLevelPct: settings.forecast.serviceLevelPct,
    importance: v.importance ?? "B", leadTimeSpreadDays: supply.leadTimeSpreadDays ?? null, leadTimeReceipts: supply.leadTimeReceipts ?? 0,
    manualMin: v.safetyStockQty,
  });

  // One walk of the stock that can be sold (lots stop at their handling mark): the position, the risk and the stock on the
  // day the order lands all come from it, so nothing that will not sell is counted, and nothing is taken out twice.
  const incoming = v.incoming ?? [];
  const incomingQty = incoming.reduce((sum, po) => sum + po.qty, 0);
  const arrivals = arrivalsFrom(incoming, today);
  const { opening, walk, unsellableLotUnits, sellableStock } = sellableStockOf(v, today, settings, forecast.dailyRates, arrivals);
  const position = sellableStock + incomingQty;

  const demandBetween = (from: number, to: number) => forecast.dailyRates.slice(from, to).reduce((sum, value) => sum + value, 0);
  const reorderPoint = demandBetween(0, leadTime) + safety.value;
  const risk = assessRisk(walk!, arrivals, leadTime, settings.stockout);
  if (position > reorderPoint && !risk.level) return null;

  const levels = walk!.levels;
  const stockWhenLands = levels[lands - 1] ?? opening.sellableNow;
  // Lots still on hand when the order lands but reaching their mark before the next one: they will not meet that demand.
  const lotWriteOffInPeriod = sumBetween(walk!.writeOff, lands, lands + review);
  const landingInPeriod = arrivals.filter((arrival) => arrival.offset >= lands && arrival.offset < lands + review).reduce((sum, arrival) => sum + arrival.qty, 0);
  const demandAfterLanding = demandBetween(lands, lands + review);
  const target = demandAfterLanding + safety.value;
  const rawNeed = target - (stockWhenLands - lotWriteOffInPeriod) - landingInPeriod;
  if (rawNeed <= 0) return null;

  const suggestedQty = roundOrderQty(rawNeed, supply.minOrderQty, supply.orderMultiple);
  const stockoutDate = risk.stockoutOffset === null ? null : addDays(today, risk.stockoutOffset);
  const orderByDate = risk.stockoutOffset === null ? null : addDays(today, Math.max(0, risk.stockoutOffset - leadTime));

  return {
    variantId: v.variantId,
    supplierId: supply.supplierId,
    supplierName: supply.supplierName,
    suggestedQty,
    unitCost: supply.unitCost,
    amount: round(suggestedQty * supply.unitCost),
    urgency: risk.level ?? "LOW",
    confidence: forecast.confidence,
    orderByDate,
    stockoutDate,
    details: {
      formula: "qty = forecast(review period after landing) + safetyStock - (sellable stock projected when the order lands - lots reaching their mark in that period + goods landing in that period), rounded up to min order and multiple",
      dailyRate: round(rate, 3),
      forecast14: round(forecast.totals.d14, 1),
      model: forecast.model,
      modelVersion: forecast.modelVersion,
      datasetKind: forecast.datasetKind,
      wape: forecast.wape === null ? null : round(forecast.wape, 3),
      leadTimeDays: leadTime,
      leadTimeSource: supply.leadTimeSource,
      reviewPeriodDays: review,
      protectionDays,
      ...safetyDetails(safety),
      stockAvailable: v.stockAvailable,
      sellableNow: round(opening.sellableNow, 1),
      atMarkUnits: opening.atMarkUnits,
      unsellableLotUnits: round(unsellableLotUnits, 1),
      sellableStock: round(sellableStock, 1),
      onOrder: incomingQty,
      incoming,
      position: round(position, 1),
      reorderPoint: round(reorderPoint, 1),
      landsInDays: lands,
      stockWhenLands: round(stockWhenLands, 1),
      lotWriteOffInPeriod: round(lotWriteOffInPeriod, 1),
      landingInPeriod,
      demandAfterLanding: round(demandAfterLanding, 1),
      target: round(target, 1),
      rawNeed: round(rawNeed, 1),
      minOrderQty: supply.minOrderQty,
      orderMultiple: supply.orderMultiple,
      noSupplier: supply.noSupplier,
      slackDays: risk.slackDays,
    },
  };
}

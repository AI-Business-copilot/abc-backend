import { computeSafetyStock } from "../../ai-forecast/safety-stock";
import type { Finding, InsightSettings, Snapshot, VariantSnapshot } from "../types";

const round = (value: number, digits = 2) => Number(value.toFixed(digits));

/**
 * The demand expected until an order lands and the reserve kept on top of it. With a forecast and a supplier this is exactly
 * what the replenishment uses, so the alert and the suggestion cannot disagree; otherwise it is the recent average over the
 * product's lead time and the minimum the owner set.
 */
function reorderBasis(v: VariantSnapshot, settings: InsightSettings): { demand: number; reserve: number; leadTimeDays: number } {
  const forecast = v.forecast;
  const supply = v.supply;
  if (forecast?.status === "OK" && supply && forecast.dailyRate > 0) {
    const safety = computeSafetyStock({
      forecast, leadTimeDays: supply.leadTimeDays, reviewPeriodDays: supply.reviewPeriodDays, baseServiceLevelPct: settings.forecast.serviceLevelPct,
      importance: v.importance ?? "B", leadTimeSpreadDays: supply.leadTimeSpreadDays ?? null, leadTimeReceipts: supply.leadTimeReceipts ?? 0,
      manualMin: v.safetyStockQty,
    });
    return {
      demand: forecast.dailyRates.slice(0, supply.leadTimeDays).reduce((sum, value) => sum + value, 0),
      reserve: safety.value, leadTimeDays: supply.leadTimeDays,
    };
  }
  return { demand: v.avgDaily30 * v.leadTimeDays, reserve: v.safetyStockQty, leadTimeDays: v.leadTimeDays };
}

/** II01: stock at or below the reorder point (expected demand until an order lands + the reserve kept for surprises). */
export function detectLowStock(snapshot: Snapshot, settings: InsightSettings): Finding[] {
  const findings: Finding[] = [];
  for (const v of snapshot.variants) {
    const { demand, reserve, leadTimeDays } = reorderBasis(v, settings);
    const reorderPoint = demand + reserve;
    if (!(v.avgDaily30 > 0 || reserve > 0)) continue;
    const incomingQty = (v.incoming ?? []).reduce((sum, po) => sum + po.qty, 0);
    if (v.stockAvailable + incomingQty > reorderPoint) continue;

    let severity: Finding["severity"] = "MEDIUM";
    let reasonCode = "BELOW_REORDER_POINT";
    if (v.stockAvailable <= 0 && v.sold30 > 0) {
      severity = "CRITICAL";
      reasonCode = "OUT_OF_STOCK_WITH_DEMAND";
    } else if (v.stockAvailable <= reserve) {
      severity = "HIGH";
      reasonCode = "BELOW_SAFETY_STOCK";
    }

    findings.push({
      type: "LOW_STOCK",
      variantId: v.variantId,
      lotItemId: null,
      severity,
      reasonCode,
      suggestedAction: "REORDER",
      valueAtRisk: null,
      metrics: {
        formula: "reorderPoint = demand until an order lands + safetyStock",
        stockAvailable: v.stockAvailable,
        onOrderQty: incomingQty,
        avgDaily30: round(v.avgDaily30, 3),
        leadTimeDays,
        safetyStockQty: v.safetyStockQty,
        safetyStock: round(reserve, 1),
        reorderPoint: round(reorderPoint),
        shortfallToReorderPoint: round(reorderPoint - v.stockAvailable),
        daysOfCover: v.avgDaily30 > 0 ? round(Math.max(0, v.stockAvailable) / v.avgDaily30, 1) : null,
        sold30: v.sold30,
        possibleStockoutBias: v.possibleStockoutBias,
      },
    });
  }
  return findings;
}

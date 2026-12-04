import type { ExpiryStage, ExpiryThresholds, Finding, InsightSettings, Snapshot } from "../types";
import { hasOverride, mergeExpiry } from "../expiry-thresholds";

/** Early in the plan stage a lot is only reported when a real share of it may not sell, so a long shelf life does not flood the list. */
export const PLAN_MIN_RISK_SHARE = 0.25;

function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function expiryStageOf(daysToExpiry: number, expiry: ExpiryThresholds): ExpiryStage {
  return daysToExpiry <= expiry.clearanceDays ? "CLEARANCE" : daysToExpiry <= expiry.discountDays ? "DISCOUNT" : "PLAN";
}

const STAGE_SEVERITY = { PLAN: "LOW", DISCOUNT: "MEDIUM", CLEARANCE: "HIGH" } as const;

/**
 * II06: lots that will not be sold before they expire.
 * Lots are consumed first-expired-first-out, so a lot only gets the demand left over by earlier lots.
 * A lot is looked at from `planDays` before its expiry; the closer it gets, the later the stage
 * (plan, discount, clearance) and the higher the severity. The thresholds are the shop's, unless the SKU sets its own;
 * the alert days stored on a lot are not used.
 */
export function detectExpirationRisk(snapshot: Snapshot, settings: InsightSettings): Finding[] {
  const findings: Finding[] = [];
  for (const v of snapshot.variants) {
    const expiry = mergeExpiry(settings.expiry, v.expiryOverride);
    const custom = hasOverride(v.expiryOverride);
    const lots = v.lots
      .filter((lot) => lot.quantity > 0)
      .map((lot) => ({ ...lot, daysToExpiry: daysBetween(snapshot.today, lot.expirationDate) }))
      .sort((a, b) => a.daysToExpiry - b.daysToExpiry);

    let sellableAhead = 0;
    for (const lot of lots) {
      const forecast = v.forecast;
      const useForecast = forecast?.status === "OK" && lot.daysToExpiry >= 0 && lot.daysToExpiry <= forecast.dailyRates.length;
      const rate = useForecast ? forecast.dailyRate : v.avgDaily30;
      const base = {
        type: "EXPIRATION_RISK" as const,
        variantId: v.variantId,
        lotItemId: lot.lotItemId,
        valueAtRisk: 0,
      };
      const common = {
        lotNumber: lot.lotNumber,
        expirationDate: lot.expirationDate,
        daysToExpiry: lot.daysToExpiry,
        lotQuantity: lot.quantity,
        costPrice: v.costPrice,
      };

      if (lot.daysToExpiry <= 0) {
        findings.push({
          ...base,
          severity: "CRITICAL",
          reasonCode: "EXPIRED_IN_STOCK",
          suggestedAction: "PREPARE_SCRAP",
          valueAtRisk: Math.round(lot.quantity * v.costPrice * 100) / 100,
          metrics: { ...common, atRiskQty: lot.quantity },
        });
        continue;
      }

      if (lot.status === "UNUSABLE") {
        findings.push({
          ...base,
          severity: "HIGH",
          reasonCode: "UNSELLABLE_NEAR_EXPIRY",
          suggestedAction: "PREPARE_SCRAP",
          valueAtRisk: Math.round(lot.quantity * v.costPrice * 100) / 100,
          metrics: { ...common, atRiskQty: lot.quantity, lotStatus: lot.status },
        });
        continue;
      }

      const projectedDemand = useForecast
        ? forecast.dailyRates.slice(0, lot.daysToExpiry).reduce((sum, value) => sum + value, 0)
        : rate * lot.daysToExpiry;
      const sellable = Math.min(lot.quantity, Math.max(0, Math.floor(projectedDemand - sellableAhead)));
      sellableAhead += sellable;
      const atRiskQty = lot.quantity - sellable;

      if (atRiskQty <= 0 || lot.daysToExpiry > expiry.planDays) continue;
      const stage = expiryStageOf(lot.daysToExpiry, expiry);
      if (stage === "PLAN" && atRiskQty < lot.quantity * PLAN_MIN_RISK_SHARE) continue;
      // With no sales at all the lot is not a planning matter yet; it is reported once it is time to discount.
      if (!(rate > 0) && stage === "PLAN") continue;

      findings.push({
        ...base,
        severity: STAGE_SEVERITY[stage],
        reasonCode: rate > 0 ? "DEMAND_BELOW_STOCK_BEFORE_EXPIRY" : "NO_DEMAND_BEFORE_EXPIRY",
        suggestedAction: stage === "CLEARANCE" ? "CLEARANCE" : "PROMOTE",
        valueAtRisk: Math.round(atRiskQty * v.costPrice * 100) / 100,
        metrics: {
          formula: "atRiskQty = lotQuantity - clamp(projectedDemand - units earlier-expiring lots can still sell, 0, lotQuantity)",
          ...common,
          stage,
          planDays: expiry.planDays,
          discountDays: expiry.discountDays,
          clearanceDays: expiry.clearanceDays,
          customThresholds: custom,
          avgDaily30: Number(rate.toFixed(3)),
          rateSource: useForecast ? "FORECAST" : "AVG_30",
          projectedSellableQty: sellable,
          atRiskQty,
        },
      });
    }
  }
  return findings;
}

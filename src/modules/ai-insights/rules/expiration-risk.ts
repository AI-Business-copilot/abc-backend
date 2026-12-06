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
 * What is lost on what is left of a lot at the handling mark: all of its cost when it is quarantined and written off,
 * the part the supplier does not refund when it takes the lot back.
 */
export function lossAtMark(units: number, costPrice: number, returnable: boolean | null | undefined, refundPct: number | null | undefined) {
  const kept = returnable === true && refundPct != null ? Math.max(0, 1 - refundPct / 100) : 1;
  return Math.round(units * costPrice * kept * 100) / 100;
}

/**
 * II06: lots that will not be sold before they expire.
 * Lots are consumed first-expired-first-out, so a lot only gets the demand left over by earlier lots.
 * A lot is looked at from `planDays` before its expiry; the closer it gets, the later the stage
 * (plan, discount, clearance) and the higher the severity. The thresholds are the shop's, unless the SKU sets its own;
 * the alert days stored on a lot are not used.
 * The shop stops selling a lot at its handling mark (`clearanceDays` before expiry): what is left then goes back to the
 * supplier when the lot was bought on near-expiry return terms, otherwise it is quarantined until it can be scrapped.
 * So only the days up to the mark count as selling time, and a lot at or past the mark is reported whole.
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
        returnable: lot.returnable ?? null,
        refundPct: lot.refundPct ?? null,
        returnSource: lot.returnSource ?? "NONE",
        supplierName: lot.supplierName ?? null,
        receiptId: lot.receiptId ?? null,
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

      // Days the lot can still be sold: up to its handling mark, not its expiry.
      const sellDays = Math.max(0, lot.daysToExpiry - expiry.clearanceDays);
      const projectedDemand = useForecast
        ? forecast.dailyRates.slice(0, sellDays).reduce((sum, value) => sum + value, 0)
        : rate * sellDays;
      const sellable = Math.min(lot.quantity, Math.max(0, Math.floor(projectedDemand - sellableAhead)));
      sellableAhead += sellable;
      const atRiskQty = lot.quantity - sellable;

      if (atRiskQty <= 0 || lot.daysToExpiry > expiry.planDays) continue;
      const stage = expiryStageOf(lot.daysToExpiry, expiry);
      const handling = lot.returnable === true ? "RETURN" : "QUARANTINE";
      if (stage === "PLAN" && atRiskQty < lot.quantity * PLAN_MIN_RISK_SHARE) continue;
      // With no sales at all the lot is not a planning matter yet; it is reported once it is time to discount.
      if (!(rate > 0) && stage === "PLAN") continue;

      findings.push({
        ...base,
        severity: STAGE_SEVERITY[stage],
        reasonCode: stage === "CLEARANCE" ? "AT_HANDLING_MARK" : rate > 0 ? "DEMAND_BELOW_STOCK_BEFORE_EXPIRY" : "NO_DEMAND_BEFORE_EXPIRY",
        suggestedAction: stage === "CLEARANCE" ? (handling === "RETURN" ? "RETURN_TO_SUPPLIER" : "QUARANTINE") : "PROMOTE",
        valueAtRisk: lossAtMark(atRiskQty, v.costPrice, lot.returnable, lot.refundPct),
        metrics: {
          formula: "atRiskQty = lotQuantity - clamp(projectedDemand over the days to the handling mark - units earlier-expiring lots can still sell, 0, lotQuantity); valueAtRisk = atRiskQty × cost × (1 - refund share when the supplier takes it back)",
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
          sellDays,
          handling,
        },
      });
    }
  }
  return findings;
}

import { addDays } from "../ai-insights/snapshot/build-snapshot";
import type { ForecastAdjustments, ForecastCorrection } from "./forecast";
import { computeCorrection, type CorrectionWindow } from "./forecast-accuracy";
import { adjustmentsOf } from "./forecast-factors";
import { factorsAsOf, type FactorEvidence } from "./forecast-factors.service";

/** Past weeks the service scores each forecast on (its `backtest_windows`), each ending a week before the next. */
export const BACKTEST_WINDOWS = 6;
const WEEK_DAYS = 7;

/** The corrections a product would have been sent with on a past day; the service applies them to that week's forecast. */
export interface PastCorrection {
  as_of: string;
  calibration_scale?: number;
  adjustments?: ForecastAdjustments;
}

/**
 * For each past week the service scores, the level correction and the weekday, promotion and event factors as they stood
 * then: learned only from weeks that had ended by that day. So the forecast as served is scored on weeks its corrections
 * never saw, the same weeks the model alone and the simple methods are scored on.
 */
export function pastCorrections(
  asOf: string, evidence: FactorEvidence, windows: ReadonlyMap<string, readonly CorrectionWindow[]>, variantIds: readonly string[],
): Map<string, PastCorrection[]> {
  const result = new Map<string, PastCorrection[]>(variantIds.map((id) => [id, []]));
  for (let step = 1; step <= BACKTEST_WINDOWS; step++) {
    const cut = addDays(asOf, -WEEK_DAYS * step);
    const adjustments = adjustmentsOf(factorsAsOf(evidence, cut), variantIds);
    for (const id of variantIds) {
      const known = (windows.get(id) ?? []).filter((window) => addDays(window.asOf, WEEK_DAYS) <= cut);
      const scale = computeCorrection(known).scale;
      const factors = adjustments.get(id);
      if (scale === 1 && !factors) continue;
      result.get(id)!.push({ as_of: cut, ...(scale !== 1 ? { calibration_scale: scale } : {}), ...(factors ? { adjustments: factors } : {}) });
    }
  }
  return result;
}

/**
 * The level decision each product's forecast of each past scored week got, newest first, with the decision of today on top:
 * what the screen shows so the owner sees from which week the forecast was corrected, and why not before.
 */
export function withPastDecisions(
  asOf: string, corrections: ReadonlyMap<string, ForecastCorrection>, windows: ReadonlyMap<string, readonly CorrectionWindow[]>,
): Map<string, ForecastCorrection> {
  const result = new Map<string, ForecastCorrection>();
  for (const [id, correction] of corrections) {
    const past: NonNullable<ForecastCorrection["past"]> = [];
    for (let step = 1; step <= BACKTEST_WINDOWS; step++) {
      const cut = addDays(asOf, -WEEK_DAYS * step);
      const known = (windows.get(id) ?? []).filter((window) => addDays(window.asOf, WEEK_DAYS) <= cut);
      const decision = computeCorrection(known);
      past.push({ asOf: cut, scale: decision.scale, reason: decision.reason });
    }
    result.set(id, { ...correction, past });
  }
  return result;
}

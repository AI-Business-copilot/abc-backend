import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { addDays, daysBetween } from "../ai-insights/snapshot/build-snapshot";
import type { ForecastCorrection } from "./forecast";
import { FACTOR_RULES, plain, type FactorDay } from "./forecast-factors";
import { forecastHistoryAsOf } from "./forecast-history.service";

/** What decides when a product's forecast is corrected, and when the model itself looks off. */
export const CORRECTION = {
  /** Weeks of comparison needed before anything is corrected. */
  minWindows: 2,
  /** Weeks a decision looks back over, at most. */
  maxWindows: 6,
  /** Weeks in a row that must be off by more than this, in the same direction. */
  minDeviation: 0.1,
  /** A correction smaller than this is not worth making. */
  deadband: 0.05,
  /** Never move the forecast by more than this; the service accepts 0.5 to 1.5. */
  min: 0.7,
  max: 1.5,
  /** Windows are a week long, so the ones counted are at least this far apart. */
  spacingDays: 7,
  /**
   * Standard errors of chance the weeks' total must be off by before a product is corrected. A product selling a few units a
   * week is off by 10% two weeks running by chance alone about one week in five; correcting it then only adds error.
   */
  minEvidence: 2,
} as const;

/**
 * How much more sales vary from week to week than a Poisson count (variance over mean), the same allowance the product
 * behaviour uses. Error that chance alone explains is never read as a forecast being off.
 */
export const SALES_DISPERSION = 1.5;

/** The error |sold - forecast| a week of `expected` units shows on average when only chance is at work. */
export const chanceError = (expected: number) => Math.sqrt((2 * SALES_DISPERSION * Math.max(expected, 0)) / Math.PI);

export const DRIFT = {
  /** Past weeks counted per product. */
  windowsPerVariant: 4,
  minWindows: 8,
  minVariants: 4,
  watchError: 0.2,
  retrainError: 0.3,
  /**
   * A product is far off when its error over the weeks counted is above this, and above `chanceMultiple` times the error
   * chance alone would give at its sales: a product selling five units a week is off by 30% about two weeks in three even
   * when its forecast is right. The shop's error thresholds are raised the same way.
   */
  largeError: 0.3,
  chanceMultiple: 1.5,
  /** The watch threshold over the error chance alone gives. */
  watchChanceMultiple: 1.25,
  watchLargeShare: 0.25,
  retrainLargeShare: 0.4,
  /** Share of products off in the same direction that makes a drift look systematic. */
  systematicShare: 0.7,
  systematicBias: 0.1,
} as const;

/** One past week of one product: what the official forecast said, before and after its correction, and what was sold. */
export interface AccuracyWindow {
  asOf: string;
  actual: number;
  predicted: number;
  rawPredicted: number;
  /** The model that made the forecast, when it was recorded. */
  modelVersion?: string;
}

interface HistoryItemLike {
  asOf: string;
  modelVersion?: unknown;
  evaluations: Array<{ days: number; status: string; actual: number | null; predicted: number; rawPredicted: number }>;
}

const round = (value: number, digits = 2) => Number(value.toFixed(digits));

/**
 * The comparable 7-day weeks of a product, newest first and at least a week apart so no day is counted twice.
 * Weeks that ran into a stockout, unknown stock or a late forecast are left out: the sales then say little about the demand.
 */
export function accuracyWindows(items: readonly HistoryItemLike[]): AccuracyWindow[] {
  const sorted = [...items].sort((a, b) => b.asOf.localeCompare(a.asOf));
  const windows: AccuracyWindow[] = [];
  for (const item of sorted) {
    const week = item.evaluations.find((evaluation) => evaluation.days === 7);
    if (!week || week.status !== "COMPARABLE" || week.actual === null || !(week.rawPredicted > 0)) continue;
    const last = windows[windows.length - 1];
    if (last && daysBetween(item.asOf, last.asOf) < CORRECTION.spacingDays) continue;
    windows.push({
      asOf: item.asOf, actual: week.actual, predicted: week.predicted, rawPredicted: week.rawPredicted,
      ...(typeof item.modelVersion === "string" && item.modelVersion ? { modelVersion: item.modelVersion } : {}),
    });
  }
  return windows;
}

/** What the level correction reads of one past week: what sold and what the forecast before its level said. */
export type CorrectionWindow = Pick<AccuracyWindow, "asOf" | "actual" | "rawPredicted" | "modelVersion"> & {
  /** Ordinary days the week counted; absent for a whole week. */
  days?: number;
};

/**
 * The past weeks of each product read on their ordinary days only: no promotion and no event phase. The level is what a
 * product sells on any day, so a promotion or a gift season the model or its factors misjudged must not move it, or that
 * miss would be carried into every ordinary week that follows. A week needs `minLevelDays` ordinary days that ended in
 * stock to count; the days are the judged days of the factors (a week apart, newest first).
 */
export function ordinaryWindows(days: readonly FactorDay[]): Map<string, CorrectionWindow[]> {
  const weeks = new Map<string, { variantId: string; asOf: string; actual: number; rawPredicted: number; count: number; modelVersion?: string }>();
  for (const day of days) {
    if (!plain(day)) continue;
    const entry = weeks.get(day.block)
      ?? { variantId: day.variantId, asOf: day.asOf, actual: 0, rawPredicted: 0, count: 0, ...(day.modelVersion ? { modelVersion: day.modelVersion } : {}) };
    entry.actual += day.actual; entry.rawPredicted += day.predicted * day.factor; entry.count += 1;
    weeks.set(day.block, entry);
  }
  const result = new Map<string, CorrectionWindow[]>();
  for (const week of weeks.values()) {
    if (week.count < FACTOR_RULES.minLevelDays || !(week.rawPredicted > 0)) continue;
    const list = result.get(week.variantId) ?? [];
    list.push({
      asOf: week.asOf, actual: week.actual, rawPredicted: week.rawPredicted, days: week.count,
      ...(week.modelVersion ? { modelVersion: week.modelVersion } : {}),
    });
    result.set(week.variantId, list);
  }
  for (const list of result.values()) list.sort((a, b) => b.asOf.localeCompare(a.asOf));
  return result;
}

/**
 * The weeks each product's level is read from: its ordinary days when it has model forecasts judged day by day, otherwise
 * (a product only ever forecast by the fallback, which has no promotion or event shape) its whole comparable weeks.
 * Only weeks of the model behind the product's latest forecast count (`models`, else the newest week's model): how far a
 * model is off says nothing of the next one, so a new model starts with no correction and earns one from its own weeks.
 */
export function levelWindows(
  days: readonly FactorDay[], weeks: ReadonlyMap<string, readonly CorrectionWindow[]>, models?: ReadonlyMap<string, string | undefined>,
): Map<string, readonly CorrectionWindow[]> {
  const ordinary = ordinaryWindows(days);
  const judged = new Set(days.map((day) => day.variantId));
  const result = new Map<string, readonly CorrectionWindow[]>();
  const sameModel = (variantId: string, list: readonly CorrectionWindow[]) => {
    const current = models?.has(variantId) ? models.get(variantId) : list[0]?.modelVersion;
    return list.filter((window) => window.modelVersion === current);
  };
  for (const [variantId, list] of ordinary) result.set(variantId, sameModel(variantId, list));
  // A judged product whose recent weeks all held a promotion or an event has no ordinary week yet: it waits for one.
  for (const variantId of judged) if (!result.has(variantId)) result.set(variantId, []);
  for (const [variantId, list] of weeks) if (!judged.has(variantId)) result.set(variantId, sameModel(variantId, list));
  return result;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * The level correction of one product, learned from how its own past forecasts compared with what sold.
 * It is made only when the last weeks are all off by more than 10% in the same direction, so a single odd week changes nothing,
 * and when the weeks' total is off by more than chance explains at the product's sales (`minEvidence`); it moves two thirds of
 * the way after two weeks and closer as more weeks agree, never beyond 0.7 to 1.5.
 * Ratios are taken against the forecast before its own correction, so a correction is never stacked on a correction
 * and it fades by itself when sales return to the forecast.
 */
export function computeCorrection(windows: readonly CorrectionWindow[]): ForecastCorrection {
  const used = windows.slice(0, CORRECTION.maxWindows);
  const ratios = used.map((window) => window.actual / window.rawPredicted);
  const recentCount = Math.min(3, ratios.length);
  const sold = used.reduce((sum, window) => sum + window.actual, 0);
  const expected = used.reduce((sum, window) => sum + window.rawPredicted, 0);
  const band = expected > 0 ? CORRECTION.minEvidence * Math.sqrt(SALES_DISPERSION / expected) : 0;
  // What the screen shows of the decision: the weeks read and, once there are enough, the band chance alone explains.
  const shown = {
    weeks: used.map((window) => ({
      from: addDays(window.asOf, 1), to: addDays(window.asOf, 7), days: window.days ?? 7,
      actual: round(window.actual, 1), predicted: round(window.rawPredicted, 1),
    })),
    recent: recentCount,
    noise: used.length >= CORRECTION.minWindows && sold > 0 ? { ratio: round(sold / expected, 3), low: round(Math.exp(-band), 3), high: round(Math.exp(band), 3) } : null,
  };
  const none = (reason: ForecastCorrection["reason"]): ForecastCorrection => ({
    scale: 1, reason, windows: used.length, medianRatio: ratios.length ? round(median(ratios), 3) : null, ...shown,
  });
  if (used.length < CORRECTION.minWindows) return none("NOT_ENOUGH_WINDOWS");
  const recent = ratios.slice(0, recentCount);
  const up = recent.every((ratio) => ratio > 1 + CORRECTION.minDeviation);
  const down = recent.every((ratio) => ratio < 1 - CORRECTION.minDeviation);
  if (!up && !down) return none("INCONSISTENT");
  // Off by more than chance: the pooled log ratio against its standard error (variance dispersion / expected units).
  if (!(sold > 0) || Math.abs(Math.log(sold / expected)) < band) return none("WITHIN_NOISE");
  const ratio = median(ratios);
  const scale = 1 + (ratio - 1) * (used.length / (used.length + 1));
  if (Math.abs(scale - 1) < CORRECTION.deadband) return none("SMALL_DEVIATION");
  return {
    scale: round(Math.min(CORRECTION.max, Math.max(CORRECTION.min, scale))),
    reason: "APPLIED", windows: used.length, medianRatio: round(ratio, 3), ...shown,
  };
}

export type DriftLevel = "INSUFFICIENT" | "OK" | "WATCH" | "RETRAIN";

export interface ForecastAccuracy {
  level: DriftLevel;
  /** "SYSTEMATIC": most products are off the same way, which a correction can follow; "SCATTERED": errors go every way. */
  pattern: "SYSTEMATIC" | "SCATTERED" | null;
  windows: number;
  variants: number;
  /** Error of the forecasts as made, and of the model alone before any correction (sum of |forecast - sold| over sold). */
  error: number | null;
  rawError: number | null;
  /** Positive when forecasts ran above sales. */
  bias: number | null;
  rawBias: number | null;
  /** Share of products that are far off even after their correction, beyond what chance gives at their sales. */
  largeShare: number | null;
  /** The error chance alone would give at these products' sales: no forecast can do much better. */
  chanceError: number | null;
  corrected: number;
  measuredAt: string;
}

/** The accuracy of a shop over the last weeks of its products' official forecasts, and whether the model looks off. */
export function measureAccuracy(
  byVariant: ReadonlyMap<string, readonly AccuracyWindow[]>,
  corrections: ReadonlyMap<string, ForecastCorrection>,
  today: string,
  previous: Pick<ForecastAccuracy, "error"> | null = null,
): ForecastAccuracy {
  let windows = 0, variants = 0, actual = 0, absolute = 0, rawAbsolute = 0, predicted = 0, rawPredicted = 0, large = 0, up = 0, down = 0, chance = 0;
  for (const list of byVariant.values()) {
    const recent = list.slice(0, DRIFT.windowsPerVariant);
    if (!recent.length) continue;
    const sold = recent.reduce((sum, window) => sum + window.actual, 0);
    if (!(sold > 0)) continue;
    variants += 1;
    windows += recent.length;
    const variantError = recent.reduce((sum, window) => sum + Math.abs(window.predicted - window.actual), 0) / sold;
    const variantRaw = recent.reduce((sum, window) => sum + window.rawPredicted, 0);
    const variantChance = recent.reduce((sum, window) => sum + chanceError(window.predicted), 0);
    chance += variantChance;
    if (variantError > Math.max(DRIFT.largeError, DRIFT.chanceMultiple * variantChance / sold)) large += 1;
    if (variantRaw / sold > 1 + DRIFT.systematicBias) up += 1;
    else if (variantRaw / sold < 1 - DRIFT.systematicBias) down += 1;
    for (const window of recent) {
      actual += window.actual;
      predicted += window.predicted;
      rawPredicted += window.rawPredicted;
      absolute += Math.abs(window.predicted - window.actual);
      rawAbsolute += Math.abs(window.rawPredicted - window.actual);
    }
  }
  const corrected = [...corrections.values()].filter((correction) => correction.reason === "APPLIED").length;
  const base = { windows, variants, corrected, measuredAt: today };
  if (windows < DRIFT.minWindows || variants < DRIFT.minVariants || !(actual > 0)) {
    return { ...base, level: "INSUFFICIENT", pattern: null, error: null, rawError: null, bias: null, rawBias: null, largeShare: null, chanceError: null };
  }
  const error = absolute / actual;
  const largeShare = large / variants;
  const chanceShare = chance / actual;
  // A shop that sells little cannot be forecast closer than chance allows: its thresholds start from that error.
  const watchError = Math.max(DRIFT.watchError, DRIFT.watchChanceMultiple * chanceShare);
  const retrainError = Math.max(DRIFT.retrainError, DRIFT.chanceMultiple * chanceShare);
  let level: DriftLevel = "OK";
  if (error > watchError || largeShare >= DRIFT.watchLargeShare) level = "WATCH";
  if ((error > retrainError && previous?.error != null && previous.error > retrainError) || largeShare >= DRIFT.retrainLargeShare) level = "RETRAIN";
  const same = Math.max(up, down) / variants;
  return {
    ...base, level, error: round(error, 3), rawError: round(rawAbsolute / actual, 3), largeShare: round(largeShare, 3), chanceError: round(chanceShare, 3),
    bias: round((predicted - actual) / actual, 3), rawBias: round((rawPredicted - actual) / actual, 3),
    pattern: level === "OK" ? null : same >= DRIFT.systematicShare ? "SYSTEMATIC" : "SCATTERED",
  };
}

/** The products that already have an official (nightly) forecast on record, so nothing is read for the rest. */
async function withOfficialHistory(businessId: string, variantIds: readonly string[]): Promise<string[]> {
  if (!variantIds.length) return [];
  const rows = await prisma.$queryRaw<Array<{ variantId: string }>>`
    SELECT DISTINCT h."variant_id" AS "variantId"
    FROM "ai_forecast_history" h
    JOIN "ai_insight_runs" r ON r."id" = h."run_id" AND r."business_id" = h."business_id"
      AND r."status" = 'SUCCEEDED' AND r."trigger_type" = 'SCHEDULED'
    WHERE h."business_id" = ${businessId}::uuid AND h."variant_id" = ANY(${variantIds as string[]}::uuid[])
  `;
  return rows.map((row) => row.variantId);
}

const READ_AT_ONCE = 4;

/** The comparable past weeks of each product as they read on `today`. */
export async function loadAccuracyWindows(businessId: string, variantIds: readonly string[], today: string): Promise<Map<string, AccuracyWindow[]>> {
  const ids = await withOfficialHistory(businessId, variantIds);
  const result = new Map<string, AccuracyWindow[]>();
  for (let start = 0; start < ids.length; start += READ_AT_ONCE) {
    await Promise.all(ids.slice(start, start + READ_AT_ONCE).map(async (variantId) => {
      const history = await forecastHistoryAsOf(businessId, variantId, today);
      result.set(variantId, accuracyWindows(history.items));
    }));
  }
  return result;
}

/** Marks the corrections that wait for weeks only because the forecast service changed model (`modelSince`), with since when. */
export function withModelChange(corrections: ReadonlyMap<string, ForecastCorrection>, since: ReadonlyMap<string, string> | undefined): Map<string, ForecastCorrection> {
  return new Map([...corrections].map(([variantId, correction]) => {
    const day = since?.get(variantId);
    return [variantId, day && correction.reason === "NOT_ENOUGH_WINDOWS" ? { ...correction, modelSince: day } : correction];
  }));
}

export function correctionsOf(windows: ReadonlyMap<string, readonly CorrectionWindow[]>): Map<string, ForecastCorrection> {
  return new Map([...windows].map(([variantId, list]) => [variantId, computeCorrection(list)]));
}

/** Products whose forecast should be sent with a correction other than 1. */
export function scalesOf(corrections: ReadonlyMap<string, ForecastCorrection>): Map<string, number> {
  return new Map([...corrections].filter(([, correction]) => correction.scale !== 1).map(([variantId, correction]) => [variantId, correction.scale]));
}

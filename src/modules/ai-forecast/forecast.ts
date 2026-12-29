import type { IntervalStratum } from "./forecast-intervals";
import type { ModelCategoryMatch } from "./forecast-category";

export type ForecastModelName = "MEAN_28" | "SES" | "CROSTON_SBA" | "LIGHTGBM" | "LIGHTGBM_V2";
export type Confidence = "HIGH" | "MEDIUM" | "LOW";

export interface ForecastTotals {
  d7: number;
  d14: number;
  d28: number;
}

export interface ForecastComparison {
  model: ForecastModelName;
  totals: ForecastTotals;
  count: number;
  mae: number | null;
  wape: number | null;
  bias: number | null;
}

export type NextDayForecast =
  | { status: "OK"; policy: "next-day-v1"; totals: ForecastTotals }
  | { status: "UNAVAILABLE"; reason: "MODEL_NOT_CONFIGURED" | "SERVICE_NOT_SUPPORTED" };

export interface QuantileBand {
  p05: number;
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
  p95: number;
}

export type ForecastQuantiles = Record<"d7" | "d14" | "d28", QuantileBand>;

export type SelectionReason = "MODEL" | "FEW_CLEAN_DAYS" | "LOW_VOLUME" | "CALENDAR_UNSUPPORTED" | "BACKTEST_WORSE";

export interface ForecastDriver {
  /** "promotion" or a calendar group such as "calendar", "weekday", "closure". */
  key: string;
  /** Relative change of the forecast caused by the factor (0.2 = +20%). */
  effect: number;
  maxDiscount?: number;
  daysIn14?: number;
  /**
   * Promotion days the events also moved: there promotion and events share what they did together (each credited the
   * average of switching it off first and last), so their split is the model's estimate.
   */
  overlapDays?: number;
  /** "price" only: the newest list price change, past or planned (its first day, the price before and after). */
  priceChange?: { date: string; from: number; to: number };
}

/**
 * One kind of factor as abc-ml measured it for this forecast, whatever the size of its effect (the drivers keep only the
 * effects of 3% and more): MEASURED with its effect; NOT_MEASURED when it is there but has no valid effect (`NO_BASE`: no
 * positive base to set it against; `METHOD`: the forecast is not the model's, which is what measures); ABSENT when it was
 * checked and is in none of the 28 forecast days (promotion and price too, though they are measured on the first 14). A kind left out of the list was not checked: nothing is known of it.
 */
export interface FactorMeasurement {
  key: "promotion" | "events" | "closure" | "price";
  status: "MEASURED" | "NOT_MEASURED" | "ABSENT";
  reason?: "NO_BASE" | "METHOD";
  /** MEASURED only: the relative change of the forecast over the measured days (0.02 = +2%), unrounded; 0 is a real 0. */
  effect?: number;
  /** The measured days, from the first forecast day: 14 for promotion and price, 28 for events and closure. */
  days: number;
  from: string;
  to: string;
  /** Promotion: the deepest discount and the promoted days of the first 14 days, the promoted days of all 28. */
  maxDiscount14?: number;
  daysIn14?: number;
  daysIn28?: number;
  /** Promotion and events: the promotion days the events also moved, where the two share what they did (Shapley). */
  overlapDays?: number;
  /** Closure: the closed days of the 28. */
  closedDays?: number;
  /** Price: the newest list price change, past or planned. */
  priceChange?: { date: string; from: number; to: number };
}

export interface ForecastEvent {
  id: string;
  date: string;
  daysFromOrigin: number;
}

export type MethodScore = { mae: number; wape: number | null; bias: number | null };

/** The simple methods the service scores beside the model on the same past weeks. */
export const SIMPLE_METHODS = ["weekday", "ses", "croston"] as const;
export type SimpleMethod = typeof SIMPLE_METHODS[number];

/**
 * One past week the forecast was scored on: its last known day, what sold over the next 7 days and each method's total, all
 * over the same `days` of them: the days out of stock or of unknown stock are left out of every figure.
 */
export interface BacktestWeek {
  asOf: string;
  /** Days of the week scored (4-7); absent from older services, which scored whole weeks only (7). */
  days?: number;
  actual: number;
  model: number;
  mean28: number;
  weekday: number;
  ses: number;
  croston: number;
  /** Only when the forecast as served was scored. */
  served?: number;
}

export interface BacktestScore {
  count: number;
  model: MethodScore | null;
  mean28: MethodScore | null;
  /** Units sold over the compared weeks, to pool the scores of many products; absent from older services. */
  actual?: number;
  /** Absent from older services. */
  simple?: Partial<Record<SimpleMethod, MethodScore | null>>;
  /**
   * The forecast as served: the model with the shop's corrections of each week's time (the 28-day mean with the product's level
   * correction when the model is not used). Absent when the corrections were not sent or the service is older.
   */
  served?: MethodScore | null;
  /** Each scored week, newest first: what sold and what each method forecast for it. Absent from older services. */
  weeks?: BacktestWeek[];
}

/** What the product usually sells on each weekday on plain days (no promotion, in stock): shown next to the forecast. */
export interface ForecastReference {
  method: "WEEKDAY_MEAN";
  daily: number[];
  totals: ForecastTotals;
}

/** Fields only produced by the v2 service. */
export interface ForecastDetails {
  quantiles: ForecastQuantiles | null;
  drivers: ForecastDriver[];
  events: ForecastEvent[];
  selectionReason: SelectionReason;
  backtest: BacktestScore | null;
  /** Absent from older services. */
  reference?: ForecastReference;
  warnings: string[];
  calibrationScale: number;
  /** What the past forecasts of this product said about the level of this one; set by the analysis, not by the service. */
  correction?: ForecastCorrection;
  /** The discount of each of the 28 planned days the forecast was made with; set by the analysis, not by the service. */
  plannedDiscounts?: number[];
  /** The product group the model was told; set by the analysis, not by the service. */
  modelCategory?: ModelCategoryMatch;
  /** The shop's weekday, promotion and event factors sent with the forecast; set by the analysis. */
  adjustments?: ForecastAdjustments;
  /** Days of the last 28 that ended out of stock, as the ledger verifies them; set by the analysis. */
  stockoutDays28?: number;
  /**
   * Days of the same 28 the ledger could not verify either way (or that the history does not reach); set by the analysis.
   * Absent from results made before it was sent: then nothing is known of them.
   */
  unknownStockoutDays28?: number;
  /** What each of the 28 days of the model's forecast was multiplied by for them (1 = nothing); absent from older services. */
  factorMultipliers?: number[];
  /** Every kind of factor as measured, any size; absent from older services and from results stored before it was sent. */
  factorMeasurements?: FactorMeasurement[];
  /**
   * The weekday part of `factorMultipliers`, rescaled for this product so each week keeps the model's total: the weekday
   * factor only shares the week out. Absent from older services and when no weekday factor applies.
   */
  weekdayMultipliers?: number[];
  /**
   * The ranges as the service gave them, kept when the shop's own calibration moved `quantiles`, with which kind of week each
   * window was calibrated as; set by the analysis. Later calibrations learn from these, never from ranges already moved.
   */
  serviceQuantiles?: ForecastQuantiles;
  intervalStrata?: Record<keyof ForecastQuantiles, IntervalStratum>;
}

export type AdjustedEventGroup = "tet" | "gift" | "shopping_day" | "school";

/** The factors of the forecast check that passed it, as the forecast service takes them. */
export interface ForecastAdjustments {
  /** Monday first. */
  weekday?: number[];
  /** Days 1–10, 11–20 and 21 to the end of the month (named as the service reads it). */
  month_cycle?: number[];
  promotion?: number;
  events?: Partial<Record<AdjustedEventGroup, { buildup?: number; after?: number }>>;
  /** Promotion days inside an event phase: multiplied on top of the promotion and event factors. */
  overlaps?: Partial<Record<AdjustedEventGroup, { buildup?: number; after?: number }>>;
}

export type CorrectionReason = "APPLIED" | "NOT_ENOUGH_WINDOWS" | "INCONSISTENT" | "WITHIN_NOISE" | "SMALL_DEVIATION";

export interface ForecastCorrection {
  /** The factor sent to the forecast service; 1 when nothing is corrected. */
  scale: number;
  reason: CorrectionReason;
  /** Past weeks the decision rests on. */
  windows: number;
  /** Median of actual sales divided by the forecast before correction; null without windows. */
  medianRatio: number | null;
  /** The weeks the decision read, newest first: their first and last day, the ordinary days counted, what sold and the forecast before correction. */
  weeks?: CorrectionWeek[];
  /** The newest weeks that must all be off the same way (up to three). */
  recent?: number;
  /** The weeks' total sold over their total forecast, and the band chance alone explains at those sales; null with nothing sold. */
  noise?: { ratio: number; low: number; high: number } | null;
  /**
   * The decision at each past week the service scores (its last known day): the level correction the forecast of that week
   * got, with the weeks and figures it was decided on, so the screen can show why.
   */
  past?: PastDecision[];
  /**
   * Set while the correction waits for weeks because the forecast service changed model: the first day the current model
   * forecast this product. The weeks of the earlier model were set aside (`levelWindows`).
   */
  modelSince?: string;
}

/** A past week's level decision: what it was and what it was read from, as known on `asOf`. */
export type PastDecision = { asOf: string } & Omit<ForecastCorrection, "past" | "modelSince">;

export interface CorrectionWeek { from: string; to: string; days: number; actual: number; predicted: number }

export interface ForecastResult {
  status: "OK" | "INSUFFICIENT_DATA";
  seriesDays: number;
  reason: "SHORT_HISTORY" | "CENSORED_HISTORY" | null;
  model: ForecastModelName | null;
  modelVersion: string;
  datasetKind: string;
  dailyRate: number;
  dailySigma: number;
  /** Segment totals distributed uniformly within days 1–7, 8–14 and 15–28. */
  dailyRates: number[];
  totals: ForecastTotals;
  nextDayForecast: NextDayForecast | null;
  wape: number | null;
  bias: number | null;
  confidence: Confidence | null;
  activeShare: number;
  stockoutShare: number;
  comparison: ForecastComparison[];
  /** Present when the v2 service produced the forecast. */
  details?: ForecastDetails;
}

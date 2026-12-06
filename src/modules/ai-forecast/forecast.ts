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
}

export interface ForecastEvent {
  id: string;
  date: string;
  daysFromOrigin: number;
}

export interface BacktestScore {
  count: number;
  model: { mae: number; wape: number | null; bias: number | null } | null;
  mean28: { mae: number; wape: number | null; bias: number | null } | null;
}

/** Fields only produced by the v2 service. */
export interface ForecastDetails {
  quantiles: ForecastQuantiles | null;
  drivers: ForecastDriver[];
  events: ForecastEvent[];
  selectionReason: SelectionReason;
  backtest: BacktestScore | null;
  warnings: string[];
  calibrationScale: number;
  /** What the past forecasts of this product said about the level of this one; set by the analysis, not by the service. */
  correction?: ForecastCorrection;
}

export type CorrectionReason = "APPLIED" | "NOT_ENOUGH_WINDOWS" | "INCONSISTENT" | "SMALL_DEVIATION";

export interface ForecastCorrection {
  /** The factor sent to the forecast service; 1 when nothing is corrected. */
  scale: number;
  reason: CorrectionReason;
  /** Past weeks the decision rests on. */
  windows: number;
  /** Median of actual sales divided by the forecast before correction; null without windows. */
  medianRatio: number | null;
}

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

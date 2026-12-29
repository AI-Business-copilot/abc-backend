import { HttpError } from "../../shared/http/http-error";
import { addDays } from "../ai-insights/snapshot/build-snapshot";
import type { InsightSettings, VariantSnapshot } from "../ai-insights/types";
import { buildPlan, isClosed, MAX_FORECAST_DISCOUNT, type PromotionContext } from "./forecast-context";
import { modelCategoryOf } from "./forecast-category";
import type {
  BacktestScore, BacktestWeek, Confidence, ForecastReference, SimpleMethod, ForecastAdjustments, ForecastComparison, FactorMeasurement, ForecastDriver, ForecastEvent, ForecastModelName, ForecastQuantiles,
  ForecastResult, ForecastTotals, QuantileBand, SelectionReason,
} from "./forecast";
import { SIMPLE_METHODS } from "./forecast";
import type { PastCorrection } from "./forecast-backtest-corrections";

export const V2_MODELS: ForecastModelName[] = ["MEAN_28", "LIGHTGBM_V2"];
const SELECTION_REASONS: SelectionReason[] = ["MODEL", "FEW_CLEAN_DAYS", "LOW_VOLUME", "CALENDAR_UNSUPPORTED", "BACKTEST_WORSE"];
const BAND_KEYS: Array<keyof QuantileBand> = ["p05", "p10", "p25", "p50", "p75", "p90", "p95"];
const HORIZON = 28;
const EPSILON = 1e-5;

const fail = (): never => { throw new HttpError(502, "Dịch vụ dự báo trả dữ liệu không hợp lệ."); };
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : fail();
const nonnegative = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fail();
const finite = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? value : fail();
const nullableNumber = (value: unknown): number | null => value === null ? null : finite(value);
const nullableNonnegative = (value: unknown): number | null => value === null ? null : nonnegative(value);

const totals = (value: unknown): ForecastTotals => {
  const row = object(value);
  const result = { d7: nonnegative(row.d7), d14: nonnegative(row.d14), d28: nonnegative(row.d28) };
  if (result.d7 > result.d14 + EPSILON || result.d14 > result.d28 + EPSILON) return fail();
  return result;
};

function quantiles(value: unknown): ForecastQuantiles | null {
  if (value === null || value === undefined) return null;
  const row = object(value);
  const result = {} as ForecastQuantiles;
  for (const window of ["d7", "d14", "d28"] as const) {
    const band = object(row[window]);
    const parsed = {} as QuantileBand;
    let previous = 0;
    for (const key of BAND_KEYS) {
      const number = nonnegative(band[key]);
      if (number + EPSILON < previous) return fail();
      parsed[key] = number;
      previous = number;
    }
    result[window] = parsed;
  }
  return result;
}

function score(value: unknown): { mae: number; wape: number | null; bias: number | null } | null {
  if (value === null || value === undefined) return null;
  const row = object(value);
  return { mae: nonnegative(row.mae), wape: nullableNonnegative(row.wape), bias: nullableNumber(row.bias) };
}

function backtest(value: unknown): BacktestScore {
  const row = object(value);
  const count = row.count;
  if (!Number.isInteger(count) || (count as number) < 0 || (count as number) > 8) return fail();
  const result: BacktestScore = { count: count as number, model: score(row.model), mean28: score(row.mean_28) };
  if (row.actual !== undefined) result.actual = nonnegative(row.actual);
  const simple: Partial<Record<SimpleMethod, ReturnType<typeof score>>> = {};
  for (const name of SIMPLE_METHODS) if (row[name] !== undefined) simple[name] = score(row[name]);
  if (Object.keys(simple).length) result.simple = simple;
  if (row.served !== undefined) result.served = score(row.served);
  if (row.weeks !== undefined) result.weeks = backtestWeeks(row.weeks, result.count);
  return result;
}

/** The scored weeks: one per counted week, newest first, each a valid day with every method's total over its scored days. */
function backtestWeeks(value: unknown, count: number): BacktestWeek[] {
  if (!Array.isArray(value) || value.length !== count) return fail();
  const weeks = value.map((entry): BacktestWeek => {
    const row = object(entry);
    if (typeof row.as_of !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.as_of)) return fail();
    const week: BacktestWeek = {
      asOf: row.as_of, actual: nonnegative(row.actual), model: nonnegative(row.model), mean28: nonnegative(row.mean_28),
      weekday: nonnegative(row.weekday), ses: nonnegative(row.ses), croston: nonnegative(row.croston),
    };
    if (row.served !== undefined) week.served = nonnegative(row.served);
    if (row.days !== undefined) {
      if (!Number.isInteger(row.days) || (row.days as number) < 1 || (row.days as number) > 7) return fail();
      week.days = row.days as number;
    }
    return week;
  });
  if (weeks.some((week, index) => index > 0 && week.asOf >= weeks[index - 1].asOf)) return fail();
  return weeks;
}

/** The weekday reference line; older services leave it out, and it is null when too few plain days back it. */
function reference(value: unknown): ForecastReference | undefined {
  if (value === undefined || value === null) return undefined;
  const row = object(value);
  if (row.method !== "WEEKDAY_MEAN" || !Array.isArray(row.daily) || row.daily.length !== HORIZON) return fail();
  const daily = row.daily.map(nonnegative);
  const sums = totals(row.totals);
  const sum = (to: number) => daily.slice(0, to).reduce((a, b) => a + b, 0);
  if (Math.abs(sums.d7 - sum(7)) > 1e-3 || Math.abs(sums.d14 - sum(14)) > 1e-3 || Math.abs(sums.d28 - sum(28)) > 1e-3) return fail();
  return { method: "WEEKDAY_MEAN", daily, totals: sums };
}

function drivers(value: unknown): ForecastDriver[] {
  if (!Array.isArray(value) || value.length > 10) return fail();
  return value.map((entry): ForecastDriver => {
    const row = object(entry);
    if (typeof row.key !== "string" || !row.key) return fail();
    const driver: ForecastDriver = { key: row.key, effect: finite(row.effect) };
    if (row.max_discount !== undefined) driver.maxDiscount = nonnegative(row.max_discount);
    if (row.days_in_14 !== undefined) driver.daysIn14 = nonnegative(row.days_in_14);
    if (row.overlap_days !== undefined) driver.overlapDays = nonnegative(row.overlap_days);
    if (row.change_date !== undefined) {
      if (typeof row.change_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.change_date)) return fail();
      const from = nonnegative(row.from_price), to = nonnegative(row.to_price);
      if (!(from > 0) || !(to > 0)) return fail();
      driver.priceChange = { date: row.change_date, from, to };
    }
    return driver;
  });
}

const MEASURE_KEYS: Record<FactorMeasurement["key"], number> = { promotion: 14, events: 28, closure: 28, price: 14 };
const isoDay = (value: unknown): string => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : fail());

/**
 * The measurements only explain the forecast: a malformed list is dropped (and logged), never the forecast with it, so the
 * screen reads it as a result without measurement states. Everything the forecast and the order suggestion rest on stays strict.
 */
function optionalMeasurements(value: unknown, variantId: unknown): FactorMeasurement[] | undefined {
  try {
    return measurements(value);
  } catch {
    console.warn(`Forecast service sent malformed factor_measurements for variant ${String(variantId)}; left out.`);
    return undefined;
  }
}

/**
 * Each kind once, with the days abc-ml measures it on; an effect only when measured, a reason only when not. ABSENT is
 * checked over all 28 forecast days, wider than the 14 days promotion and price are measured on.
 */
function measurements(value: unknown): FactorMeasurement[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 4) return fail();
  const seen = new Set<string>();
  return value.map((entry): FactorMeasurement => {
    const row = object(entry);
    const key = row.key as FactorMeasurement["key"];
    if (typeof key !== "string" || !Object.hasOwn(MEASURE_KEYS, key) || seen.has(key)) return fail();
    seen.add(key);
    if (row.days !== MEASURE_KEYS[key]) return fail();
    const status = row.status;
    if (status !== "MEASURED" && status !== "NOT_MEASURED" && status !== "ABSENT") return fail();
    const item: FactorMeasurement = { key, status, days: row.days as number, from: isoDay(row.from), to: isoDay(row.to) };
    if (status === "MEASURED") item.effect = finite(row.effect);
    else if (row.effect !== undefined) return fail();
    if (status === "NOT_MEASURED") {
      if (row.reason !== "NO_BASE" && row.reason !== "METHOD") return fail();
      item.reason = row.reason;
    }
    if (row.max_discount_14 !== undefined) item.maxDiscount14 = nonnegative(row.max_discount_14);
    if (row.days_in_14 !== undefined) item.daysIn14 = nonnegative(row.days_in_14);
    if (row.days_in_28 !== undefined) item.daysIn28 = nonnegative(row.days_in_28);
    if (row.overlap_days !== undefined) item.overlapDays = nonnegative(row.overlap_days);
    if (row.closed_days !== undefined) item.closedDays = nonnegative(row.closed_days);
    if (row.change_date !== undefined) {
      const from = nonnegative(row.from_price), to = nonnegative(row.to_price);
      if (!(from > 0) || !(to > 0)) return fail();
      item.priceChange = { date: isoDay(row.change_date), from, to };
    }
    return item;
  });
}

function events(value: unknown): ForecastEvent[] {
  if (!Array.isArray(value) || value.length > 30) return fail();
  return value.map((entry): ForecastEvent => {
    const row = object(entry);
    if (typeof row.id !== "string" || typeof row.date !== "string" || !Number.isInteger(row.days_from_origin)) return fail();
    return { id: row.id, date: row.date, daysFromOrigin: row.days_from_origin as number };
  });
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return fail();
  return value as string[];
}

/** Validates the v2 response; the variant list, ids and history lengths must match the request exactly. */
export function parseForecastResponseV2(value: unknown, requestId: string, asOf: string, expected: Map<string, number>, minSeriesDays = 28): Map<string, ForecastResult> {
  const body = object(value);
  if (body.request_id !== requestId || body.as_of !== asOf || body.api_version !== "v2" ||
      typeof body.dataset_kind !== "string" || typeof body.model_version !== "string" || !body.model_version ||
      !Array.isArray(body.results) || body.results.length !== expected.size) return fail();
  const modelVersion = body.model_version;
  const datasetKind = body.dataset_kind;
  const output = new Map<string, ForecastResult>();
  for (const raw of body.results) {
    const row = object(raw);
    if (typeof row.variant_id !== "string" || !expected.has(row.variant_id) || output.has(row.variant_id) ||
        row.series_days !== expected.get(row.variant_id)) return fail();
    const seriesDays = nonnegative(row.series_days);
    if (row.status === "INSUFFICIENT_DATA") {
      if (row.reason !== "SHORT_HISTORY" && row.reason !== "CENSORED_HISTORY") return fail();
      output.set(row.variant_id, {
        status: "INSUFFICIENT_DATA", seriesDays, reason: row.reason, model: null, modelVersion, datasetKind,
        dailyRate: 0, dailySigma: 0, dailyRates: [], totals: { d7: 0, d14: 0, d28: 0 }, nextDayForecast: null,
        wape: null, bias: null, confidence: null, activeShare: 0, stockoutShare: 0, comparison: [],
      });
      continue;
    }
    if (row.status !== "OK" || seriesDays < minSeriesDays || typeof row.model !== "string" || !V2_MODELS.includes(row.model as ForecastModelName)) return fail();
    const model = row.model as ForecastModelName;
    if (!SELECTION_REASONS.includes(row.selection_reason as SelectionReason)) return fail();
    const selectionReason = row.selection_reason as SelectionReason;
    if ((model === "LIGHTGBM_V2") !== (selectionReason === "MODEL")) return fail();
    const confidence = row.confidence;
    if (confidence !== null && confidence !== "HIGH" && confidence !== "MEDIUM" && confidence !== "LOW") return fail();

    if (!Array.isArray(row.daily) || row.daily.length !== HORIZON) return fail();
    const daily = row.daily.map(nonnegative);
    const predicted = totals(row.totals);
    const sum = (from: number, to: number) => daily.slice(from, to).reduce((a, b) => a + b, 0);
    if (Math.abs(predicted.d7 - sum(0, 7)) > EPSILON || Math.abs(predicted.d14 - sum(0, 14)) > EPSILON ||
        Math.abs(predicted.d28 - sum(0, 28)) > EPSILON) return fail();

    if (!Array.isArray(row.comparison) || row.comparison.length !== V2_MODELS.length) return fail();
    const comparison: ForecastComparison[] = row.comparison.map((entry: unknown) => {
      const item = object(entry);
      if (typeof item.model !== "string" || !V2_MODELS.includes(item.model as ForecastModelName) ||
          !Number.isInteger(item.count) || (item.count as number) < 0 || (item.count as number) > 8) return fail();
      return {
        model: item.model as ForecastModelName, totals: totals(item.totals), count: item.count as number,
        mae: nullableNonnegative(item.mae), wape: nullableNonnegative(item.wape), bias: nullableNumber(item.bias),
      };
    });
    const chosen = comparison.find((entry) => entry.model === model);
    if (new Set(comparison.map((entry) => entry.model)).size !== V2_MODELS.length || !chosen ||
        Math.abs(chosen.totals.d7 - predicted.d7) > EPSILON || Math.abs(chosen.totals.d14 - predicted.d14) > EPSILON ||
        Math.abs(chosen.totals.d28 - predicted.d28) > EPSILON) return fail();

    const activeShare = nonnegative(row.active_share);
    const stockoutShare = nonnegative(row.stockout_share);
    if (activeShare > 1 || stockoutShare > 1) return fail();
    const next = object(row.next_day_forecast);
    if (next.status !== "OK" || next.policy !== "next-day-v1") return fail();
    const bands = quantiles(row.quantiles);
    const line = reference(row.reference);
    // Older services do not report the factors they applied: then nothing was applied.
    let factorMultipliers: number[] | undefined;
    if (row.factor_multipliers !== undefined) {
      if (!Array.isArray(row.factor_multipliers) || row.factor_multipliers.length !== HORIZON) return fail();
      factorMultipliers = row.factor_multipliers.map((value: unknown) => {
        const number = nonnegative(value);
        return number >= 0.5 - EPSILON && number <= 2 + EPSILON ? number : fail();
      });
    }
    // The weekday part of those, rescaled by the service for this product so each week keeps its total; older services
    // leave it out, and it is null when no weekday factor applies.
    let weekdayMultipliers: number[] | undefined;
    if (row.weekday_multipliers !== undefined && row.weekday_multipliers !== null) {
      if (!Array.isArray(row.weekday_multipliers) || row.weekday_multipliers.length !== HORIZON) return fail();
      weekdayMultipliers = row.weekday_multipliers.map((value: unknown) => {
        const number = nonnegative(value);
        return number > 0 && number <= 4 ? number : fail();
      });
    }
    const factorMeasurements = optionalMeasurements(row.factor_measurements, row.variant_id);
    output.set(row.variant_id, {
      status: "OK", seriesDays, reason: null, model, modelVersion, datasetKind,
      dailyRate: predicted.d28 / HORIZON, dailySigma: nonnegative(row.daily_sigma),
      dailyRates: daily, totals: predicted,
      nextDayForecast: { status: "OK", policy: "next-day-v1", totals: totals(next.totals) },
      wape: chosen.wape, bias: chosen.bias,
      confidence: confidence as Confidence | null, activeShare, stockoutShare, comparison,
      details: {
        quantiles: bands, drivers: drivers(row.drivers), events: events(row.events), selectionReason,
        backtest: backtest(row.backtest), ...(line ? { reference: line } : {}), warnings: stringList(row.warnings), calibrationScale: nonnegative(row.calibration_scale),
        ...(factorMultipliers ? { factorMultipliers } : {}),
        ...(factorMeasurements ? { factorMeasurements } : {}),
        ...(weekdayMultipliers ? { weekdayMultipliers } : {}),
      },
    });
  }
  return output;
}

export interface V2Variant {
  variant_id: string;
  category: string | null;
  age_days: number;
  history: Array<{ date: string; units_sold: number; stockout: boolean | null; discount: number; store_open: boolean; regular_price?: number }>;
  plan: Array<ReturnType<typeof buildPlan>[number] & { regular_price?: number }>;
  /** Level correction of this product learned from its own past forecasts; left out when there is none. */
  calibration_scale?: number;
  /** The shop's weekday, promotion and event factors that passed the check; left out when there is none. */
  adjustments?: ForecastAdjustments;
  /** The corrections of each past week the service scores, so the forecast as served is scored too; left out when unknown. */
  backtest_corrections?: PastCorrection[];
}

/** Largest list price the forecast service accepts. */
const MAX_FORECAST_PRICE = 1_000_000_000;

function validPrice(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_FORECAST_PRICE ? Math.round(value * 100) / 100 : undefined;
}

/** Shapes one snapshot variant into the v2 payload; throws when the verified history is missing or misaligned. */
export function toV2Variant(variant: VariantSnapshot, asOf: string, settings: InsightSettings, promotions: PromotionContext | undefined): V2Variant {
  if (!variant.grossDailySales) throw new HttpError(500, "Không có chuỗi số bán POS để dự báo.");
  if (!variant.forecastStockoutDays) throw new HttpError(500, "Không có lịch sử tồn kho đã kiểm tra để dự báo.");
  const days = Math.min(variant.ageDays, variant.grossDailySales.length);
  const sales = days ? variant.grossDailySales.slice(-days) : [];
  const flags = days ? variant.forecastStockoutDays.slice(-days) : [];
  const discounts = days ? (variant.historyDiscount ?? []).slice(-days) : [];
  const prices = days ? (variant.historyRegularPrice ?? []).slice(-days) : [];
  if (flags.length !== days) throw new HttpError(500, "Dữ liệu tồn kho không khớp lịch sử bán.");
  const closed = settings.forecast.closedRanges;
  return {
    variant_id: variant.variantId,
    // The model only knows its own product groups, so the shop's category is translated; unknown stays null.
    category: modelCategoryOf(variant.name, variant.categoryPath ?? [variant.category]).category,
    age_days: variant.ageDays,
    history: sales.map((units, index) => {
      const date = addDays(asOf, index - days + 1);
      const discount = discounts.length === days ? discounts[index] : 0;
      const price = prices.length === days ? validPrice(prices[index]) : undefined;
      return {
        date, units_sold: units, stockout: flags[index],
        discount: Math.min(MAX_FORECAST_DISCOUNT, Math.max(0, discount)), store_open: !isClosed(date, closed),
        ...(price === undefined ? {} : { regular_price: price }),
      };
    }),
    // The list price the shop has set now holds for the coming days; a change after the last sale shows up here first.
    plan: buildPlan(asOf, variant, promotions, closed).map((day) => {
      const price = validPrice(variant.basePrice);
      return price === undefined ? day : { ...day, regular_price: price };
    }),
  };
}

export type PriceResponse =
  | { status: "UNAVAILABLE"; reason: string }
  | {
    status: "OK"; days: 7 | 14 | 28; model: "LIGHTGBM_V2" | "MEAN_28"; selectionReason: SelectionReason; clipped: boolean;
    levels: Array<{ discount: number; units: number; uplift: number; low: number; high: number }>;
  };

export type ListPriceResponse =
  | { status: "UNAVAILABLE"; reason: string }
  | {
    status: "OK"; days: 7 | 14 | 28; model: "LIGHTGBM_V2" | "MEAN_28"; selectionReason: SelectionReason; clipped: boolean;
    currentPrice: number;
    levels: Array<{ listPrice: number; units: number; uplift: number; low: number; high: number }>;
  };

/** Validates the list-price answer: same request, ascending distinct prices that include today's, units never rising as the price does. */
export function parseListPriceResponse(value: unknown, requestId: string, asOf: string, days: 7 | 14 | 28): ListPriceResponse {
  const body = object(value);
  if (body.request_id !== requestId || body.as_of !== asOf || body.api_version !== "v2" || body.days !== days) return fail();
  if (body.status === "UNAVAILABLE") {
    if (typeof body.reason !== "string") return fail();
    return { status: "UNAVAILABLE", reason: body.reason };
  }
  if (body.status !== "OK" || (body.model !== "LIGHTGBM_V2" && body.model !== "MEAN_28") ||
      !SELECTION_REASONS.includes(body.selection_reason as SelectionReason) || typeof body.clipped !== "boolean" ||
      !Array.isArray(body.levels) || body.levels.length < 2 || body.levels.length > 13) return fail();
  const currentPrice = nonnegative(body.current_price);
  const levels = body.levels.map((entry: unknown) => {
    const row = object(entry);
    const listPrice = nonnegative(row.list_price);
    if (!(listPrice > 0) || listPrice > MAX_FORECAST_PRICE) return fail();
    return { listPrice, units: nonnegative(row.units), uplift: finite(row.uplift), low: nonnegative(row.low), high: nonnegative(row.high) };
  });
  for (let index = 1; index < levels.length; index++) {
    if (levels[index].listPrice <= levels[index - 1].listPrice || levels[index].units > levels[index - 1].units + EPSILON) return fail();
  }
  if (!levels.some((level) => level.listPrice === currentPrice) || levels.some((level) => level.low > level.units + EPSILON || level.high + EPSILON < level.units)) return fail();
  return { status: "OK", days, model: body.model, selectionReason: body.selection_reason as SelectionReason, clipped: body.clipped, currentPrice, levels };
}

/** Validates the price-response answer: same request, ascending distinct discounts that include 0, units never falling as the discount deepens. */
export function parsePriceResponse(value: unknown, requestId: string, asOf: string, days: 7 | 14 | 28): PriceResponse {
  const body = object(value);
  if (body.request_id !== requestId || body.as_of !== asOf || body.api_version !== "v2" || body.days !== days) return fail();
  if (body.status === "UNAVAILABLE") {
    if (typeof body.reason !== "string") return fail();
    return { status: "UNAVAILABLE", reason: body.reason };
  }
  if (body.status !== "OK" || (body.model !== "LIGHTGBM_V2" && body.model !== "MEAN_28") ||
      !SELECTION_REASONS.includes(body.selection_reason as SelectionReason) || typeof body.clipped !== "boolean" ||
      !Array.isArray(body.levels) || body.levels.length < 2 || body.levels.length > 13) return fail();
  const levels = body.levels.map((entry: unknown) => {
    const row = object(entry);
    const discount = nonnegative(row.discount);
    if (discount > 0.9) return fail();
    return { discount, units: nonnegative(row.units), uplift: finite(row.uplift), low: nonnegative(row.low), high: nonnegative(row.high) };
  });
  for (let index = 1; index < levels.length; index++) {
    if (levels[index].discount <= levels[index - 1].discount || levels[index].units + EPSILON < levels[index - 1].units) return fail();
  }
  if (levels[0].discount !== 0 || levels.some((level) => level.low > level.units + EPSILON || level.high + EPSILON < level.units)) return fail();
  return { status: "OK", days, model: body.model, selectionReason: body.selection_reason as SelectionReason, clipped: body.clipped, levels };
}

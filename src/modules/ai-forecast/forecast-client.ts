import { randomUUID } from "node:crypto";
import { HttpError } from "../../shared/http/http-error";
import { addDays } from "../ai-insights/snapshot/build-snapshot";
import type { InsightSettings, Snapshot } from "../ai-insights/types";
import type { Confidence, ForecastAdjustments, ForecastComparison, ForecastCorrection, ForecastModelName, ForecastResult, ForecastTotals, NextDayForecast } from "./forecast";
import type { PastCorrection } from "./forecast-backtest-corrections";
import type { PromotionContext } from "./forecast-context";
import { parseForecastResponseV2, parseListPriceResponse, parsePriceResponse, toV2Variant, type ListPriceResponse, type PriceResponse, type V2Variant } from "./forecast-client-v2";
import { modelCategoryOf } from "./forecast-category";
import { calendarEvents } from "./forecast-calendar";
import { eventsOn } from "./forecast-factors";
import { calibrateQuantiles, type IntervalCalibration } from "./forecast-intervals";

const MODELS: ForecastModelName[] = ["MEAN_28", "SES", "CROSTON_SBA", "LIGHTGBM"];
const fail = (): never => { throw new HttpError(502, "Dịch vụ dự báo trả dữ liệu không hợp lệ."); };
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : fail();
const nonnegative = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fail();
const nullableNumber = (value: unknown, positive = false): number | null => {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || (positive && value < 0)) return fail();
  return value;
};
const totals = (value: unknown): ForecastTotals => {
  const row = object(value);
  const result = { d7: nonnegative(row.d7), d14: nonnegative(row.d14), d28: nonnegative(row.d28) };
  if (result.d7 > result.d14 || result.d14 > result.d28) return fail();
  return result;
};

function parseNextDayForecast(value: unknown, model: ForecastModelName): NextDayForecast {
  if (value === undefined) return { status: "UNAVAILABLE", reason: "SERVICE_NOT_SUPPORTED" };
  const row = object(value);
  if (row.status === "UNAVAILABLE" && row.reason === "MODEL_NOT_CONFIGURED") {
    return { status: "UNAVAILABLE", reason: "MODEL_NOT_CONFIGURED" };
  }
  if (row.status !== "OK" || row.policy !== "next-day-v1" || row.model !== model) return fail();
  return { status: "OK", policy: "next-day-v1", totals: totals(row.totals) };
}

function endpoint(api: "v1" | "v2" = "v1", route = "predict") {
  const raw = process.env.FORECAST_RESEARCH_URL;
  const token = process.env.FORECAST_RESEARCH_TOKEN;
  if (!raw || !token) throw new HttpError(503, "Dịch vụ dự báo chưa được cấu hình.");
  let url: URL;
  try { url = new URL(raw); } catch { throw new HttpError(503, "Địa chỉ dịch vụ dự báo không hợp lệ."); }
  // The token travels in a header, so it may only leave this machine over HTTPS (e.g. the service hosted apart from the backend).
  const local = url.protocol === "http:" && url.hostname === "127.0.0.1";
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new HttpError(503, "Dịch vụ dự báo phải dùng địa chỉ HTTPS hoặc HTTP nội bộ 127.0.0.1.");
  }
  return { url: new URL(`/${api}/forecasts:${route}`, url).toString(), token };
}

export function parseForecastResponse(value: unknown, requestId: string, asOf: string, expected: Map<string, number>, minSeriesDays = 28): Map<string, ForecastResult> {
  const body = object(value);
  if (body.request_id !== requestId || body.as_of !== asOf || body.dataset_kind !== "synthetic" || body.stock_history_policy !== "known-v1" ||
      typeof body.model_version !== "string" || !body.model_version || !Array.isArray(body.results) || body.results.length !== expected.size) return fail();
  const modelVersion = body.model_version;
  const output = new Map<string, ForecastResult>();
  for (const raw of body.results) {
    const row = object(raw);
    if (typeof row.variant_id !== "string" || !expected.has(row.variant_id) || output.has(row.variant_id) ||
        row.series_days !== expected.get(row.variant_id)) return fail();
    const seriesDays = nonnegative(row.series_days);
    if (row.status === "INSUFFICIENT_DATA") {
      if (row.reason !== "SHORT_HISTORY" && row.reason !== "CENSORED_HISTORY") return fail();
      output.set(row.variant_id, {
        status: "INSUFFICIENT_DATA", seriesDays, reason: row.reason, model: null, modelVersion, datasetKind: "synthetic",
        dailyRate: 0, dailySigma: 0, dailyRates: [], totals: { d7: 0, d14: 0, d28: 0 }, nextDayForecast: null,
        wape: null, bias: null, confidence: null, activeShare: 0, stockoutShare: 0, comparison: [],
      });
      continue;
    }
    if (row.status !== "OK" || seriesDays < minSeriesDays || typeof row.model !== "string" || !MODELS.includes(row.model as ForecastModelName)) return fail();
    const model = row.model as ForecastModelName;
    const confidence = row.confidence;
    if (confidence !== null && confidence !== "HIGH" && confidence !== "MEDIUM" && confidence !== "LOW") return fail();
    const predicted = totals(row.totals);
    const segments = object(row.segments);
    const first = nonnegative(segments.days_1_7);
    const second = nonnegative(segments.days_8_14);
    const third = nonnegative(segments.days_15_28);
    if (Math.abs(predicted.d7 - first) > 1e-5 || Math.abs(predicted.d14 - first - second) > 1e-5 ||
        Math.abs(predicted.d28 - first - second - third) > 1e-5) return fail();
    if (!Array.isArray(row.comparison) || row.comparison.length !== MODELS.length) return fail();
    const comparison: ForecastComparison[] = row.comparison.map((entry: unknown) => {
      const score = object(entry);
      if (typeof score.model !== "string" || !MODELS.includes(score.model as ForecastModelName) ||
          !Number.isInteger(score.count) || (score.count as number) < 0 || (score.count as number) > 4) return fail();
      return {
        model: score.model as ForecastModelName, totals: totals(score.totals), count: score.count as number,
        mae: nullableNumber(score.mae, true), wape: nullableNumber(score.wape, true), bias: nullableNumber(score.bias),
      };
    });
    const chosen = comparison.find((entry) => entry.model === model);
    if (new Set(comparison.map((entry) => entry.model)).size !== MODELS.length || !chosen ||
        Math.abs(chosen.totals.d7 - predicted.d7) > 1e-5 || Math.abs(chosen.totals.d14 - predicted.d14) > 1e-5 ||
        Math.abs(chosen.totals.d28 - predicted.d28) > 1e-5) return fail();
    const activeShare = nonnegative(row.active_share);
    const stockoutShare = nonnegative(row.stockout_share);
    if (activeShare > 1 || stockoutShare > 1) return fail();
    output.set(row.variant_id, {
      status: "OK", seriesDays, reason: null, model, modelVersion, datasetKind: "synthetic",
      dailyRate: predicted.d28 / 28, dailySigma: nonnegative(row.daily_sigma),
      dailyRates: [...Array(7).fill(first / 7), ...Array(7).fill(second / 7), ...Array(14).fill(third / 14)],
      totals: predicted, nextDayForecast: parseNextDayForecast(row.next_day_forecast, model),
      wape: nullableNumber(row.wape, true), bias: nullableNumber(row.bias),
      confidence: confidence as Confidence | null, activeShare, stockoutShare, comparison,
    });
  }
  return output;
}

export type ForecastApi = "v1" | "v2";

export function forecastApi(): ForecastApi {
  const value = process.env.FORECAST_SERVICE_API ?? "v2";
  if (value !== "v1" && value !== "v2") throw new HttpError(503, "FORECAST_SERVICE_API chỉ nhận v1 hoặc v2.");
  return value;
}

export interface ForecastContext {
  promotions?: PromotionContext;
  /** Shop-level level correction (1 = none) learned from past forecasts. */
  calibrationScale?: number;
  /** What past forecasts of each product say about the level of the next one; a product's own factor is sent with it. */
  corrections?: ReadonlyMap<string, ForecastCorrection>;
  /** The shop's weekday, promotion and event factors that passed the check, per product; sent with it to the service. */
  adjustments?: ReadonlyMap<string, ForecastAdjustments>;
  /** The corrections of each past week the service scores, per product; when given the forecast as served is scored too. */
  backtestCorrections?: ReadonlyMap<string, PastCorrection[]>;
  /** The shop's own calibration of the expected range per kind of week; applied to model forecasts as they come back. */
  intervals?: IntervalCalibration | null;
}

/** The shop's factors as sent: without the promotion-inside-event and month-cycle factors when the service does not take them. */
function withoutOverlaps(adjustments: ForecastAdjustments | undefined, keep: boolean): ForecastAdjustments | undefined {
  if (!adjustments || keep || (adjustments.overlaps === undefined && adjustments.month_cycle === undefined)) return adjustments;
  const { overlaps: _left, month_cycle: _month, ...rest } = adjustments;
  return Object.keys(rest).length ? rest : undefined;
}

/** A v2 product without the list prices, for a service that does not take them. */
function withoutPrices(variant: V2Variant): V2Variant {
  const strip = <T extends { regular_price?: number }>(day: T): Omit<T, "regular_price"> => {
    const { regular_price: _price, ...rest } = day;
    return rest;
  };
  return { ...variant, history: variant.history.map(strip), plan: variant.plan.map(strip) };
}

/**
 * The last 28 days of history the forecast was made with, by what the ledger verified of each: the days that ended out of
 * stock, and the days it could not tell (no verified flag, or no day at all for a product younger than 28 days). A day it
 * cannot tell is never taken as in stock.
 */
export function stockoutCounts28(flags: ReadonlyArray<boolean | null | undefined>): { stockoutDays28: number; unknownStockoutDays28: number } {
  const last = flags.slice(-28);
  const known = last.filter((day) => day === true || day === false).length;
  return { stockoutDays28: last.filter((day) => day === true).length, unknownStockoutDays28: 28 - known };
}

export async function attachForecasts(snapshot: Snapshot, settings: InsightSettings, context: ForecastContext = {}): Promise<Snapshot> {
  if (!snapshot.variants.length) return snapshot;
  const api = forecastApi();
  const service = endpoint(api);
  const minSeriesDays = Math.max(28, settings.forecast.minSeriesDays);
  const forecasts = new Map<string, ForecastResult>();
  // An older service refuses the past weeks' corrections it does not know: once it has, they are left out of every batch.
  let sendCorrections = context.backtestCorrections !== undefined;
  // Likewise the promotion-inside-event factors: an older service refuses the whole request over them.
  let sendOverlaps = true;
  // And the list prices of each day.
  let sendPrices = true;
  for (let start = 0; start < snapshot.variants.length; start += 200) {
    const batch = snapshot.variants.slice(start, start + 200);
    let variants = api === "v2"
      ? batch.map((variant) => {
        const built = toV2Variant(variant, snapshot.asOf, settings, context.promotions);
        const payload = sendPrices ? built : withoutPrices(built);
        const scale = context.corrections?.get(variant.variantId)?.scale;
        const adjustments = withoutOverlaps(context.adjustments?.get(variant.variantId), sendOverlaps);
        return {
          ...payload,
          ...(scale !== undefined && scale !== 1 ? { calibration_scale: scale } : {}),
          ...(adjustments && Object.keys(adjustments).length ? { adjustments } : {}),
          ...(sendCorrections && context.backtestCorrections ? { backtest_corrections: context.backtestCorrections.get(variant.variantId) ?? [] } : {}),
        };
      })
      : batch.map((variant) => {
        if (!variant.grossDailySales) throw new HttpError(500, "Không có chuỗi số bán POS để dự báo.");
        const days = Math.min(variant.ageDays, variant.grossDailySales.length);
        const sales = days ? variant.grossDailySales.slice(-days) : [];
        if (!variant.forecastStockoutDays) throw new HttpError(500, "Không có lịch sử tồn kho đã kiểm tra để dự báo.");
        const flags = days ? variant.forecastStockoutDays.slice(-days) : [];
        if (flags.length !== days) throw new HttpError(500, "Dữ liệu tồn kho không khớp lịch sử bán.");
        return {
          variant_id: variant.variantId,
          history: sales.map((units, index) => ({ date: addDays(snapshot.asOf, index - days + 1), units_sold: units, stockout: flags[index] })),
        };
      });
    const requestId = randomUUID();
    const scale = context.calibrationScale;
    const post = async (sent: typeof variants) => {
      const body = {
        request_id: requestId, as_of: snapshot.asOf, min_series_days: minSeriesDays, variants: sent,
        ...(api === "v2" && scale !== undefined && scale !== 1 ? { calibration: { scale } } : {}),
      };
      try {
        return await fetch(service.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forecast-Token": service.token },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
          redirect: "error",
        });
      } catch (error) {
        console.error("Forecast service request failed.", error);
        throw new HttpError(503, "Không kết nối được dịch vụ dự báo.");
      }
    };
    let response = await post(variants);
    const priced = (variant: V2Variant) => variant.history?.some((day) => day.regular_price !== undefined) || variant.plan?.some((day) => day.regular_price !== undefined);
    const newer = (variant: (typeof variants)[number]) => "backtest_corrections" in variant || (variant as V2Variant).adjustments?.overlaps !== undefined
      || (variant as V2Variant).adjustments?.month_cycle !== undefined || (api === "v2" && priced(variant as V2Variant));
    if (response.status === 422 && variants.some(newer)) {
      // Only what the older service does not know is left out: the forecast as served goes unscored, promotions inside an
      // event take the promotion and event factors alone, the month cycle is not applied and list price changes are not
      // seen; everything else it answers as before.
      console.warn("Forecast service refused the newer fields; sending again without past corrections, overlaps, month cycle and list prices.");
      sendCorrections = false;
      sendOverlaps = false;
      sendPrices = false;
      variants = variants.map((variant) => {
        const { backtest_corrections: _left, ...rest } = withoutPrices(variant as V2Variant);
        const adjustments = withoutOverlaps(rest.adjustments, false);
        const { adjustments: _old, ...plain } = rest;
        return adjustments ? { ...plain, adjustments } : plain;
      });
      response = await post(variants);
    }
    if (!response.ok) throw new HttpError(502, `Dịch vụ dự báo trả lỗi HTTP ${response.status}.`);
    let payload: unknown;
    try { payload = await response.json(); } catch { throw new HttpError(502, "Dịch vụ dự báo trả JSON không hợp lệ."); }
    const lengths = new Map(variants.map((v) => [v.variant_id, v.history.length]));
    const parsed = api === "v2"
      ? parseForecastResponseV2(payload, requestId, snapshot.asOf, lengths, minSeriesDays)
      : parseForecastResponse(payload, requestId, snapshot.asOf, lengths, minSeriesDays);
    const sent = new Map(batch.map((variant, index) => [variant.variantId, { variant, payload: variants[index] }]));
    for (const [id, forecast] of parsed) {
      const correction = context.corrections?.get(id);
      // The decision and what it rests on stay with the forecast so the owner can be told why the level was moved.
      if (correction && forecast.details) forecast.details = { ...forecast.details, correction };
      // What the forecast was made with is kept, so later checks compare it with what happened instead of rebuilding it.
      const request = sent.get(id);
      if (forecast.details && request && api === "v2") {
        forecast.details = {
          ...forecast.details,
          plannedDiscounts: (request.payload as V2Variant).plan.map((day) => day.discount),
          ...stockoutCounts28(request.variant.forecastStockoutDays),
          modelCategory: modelCategoryOf(request.variant.name, request.variant.categoryPath ?? [request.variant.category]),
          ...((request.payload as V2Variant).adjustments ? { adjustments: (request.payload as V2Variant).adjustments } : {}),
        };
        const quantiles = forecast.details.quantiles;
        if (quantiles && forecast.details.selectionReason === "MODEL" && context.intervals) {
          const plan = (request.payload as V2Variant).plan;
          // Every event whose build-up or after days can reach the window, including one just past.
          const events = calendarEvents(addDays(snapshot.asOf, -30), addDays(snapshot.asOf, 60));
          const special = plan.map((day, step) => (day.discount ?? 0) >= 0.05 || eventsOn(addDays(snapshot.asOf, step + 1), events).length > 0);
          const calibrated = calibrateQuantiles(quantiles, context.intervals, (days) => special.slice(0, days).some(Boolean));
          if (calibrated) {
            forecast.details = { ...forecast.details, quantiles: calibrated.quantiles, serviceQuantiles: quantiles, intervalStrata: calibrated.strata };
          }
        }
      }
      forecasts.set(id, forecast);
    }
  }
  return { ...snapshot, variants: snapshot.variants.map((variant) => ({ ...variant, forecast: forecasts.get(variant.variantId)! })) };
}


/** One variant's expected sales over a period for each discount level; throws HttpError(502/503) like the forecast run. */
/**
 * Units at each list price held from tomorrow on. A service from before list prices refuses the request (422): then the
 * simulation is not offered, since without prices there is nothing to answer.
 */
export async function fetchListPriceResponse(
  variant: V2Variant, asOf: string, days: 7 | 14 | 28, listPrices: number[],
): Promise<ListPriceResponse> {
  if (forecastApi() !== "v2") throw new HttpError(503, "Ước lượng theo giá bán mới cần dịch vụ dự báo v2.");
  const service = endpoint("v2", "price-response");
  const requestId = randomUUID();
  let response: Response;
  try {
    response = await fetch(service.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forecast-Token": service.token },
      body: JSON.stringify({ request_id: requestId, as_of: asOf, days, list_prices: listPrices, variant }),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
  } catch (error) {
    console.error("List price response request failed.", error);
    throw new HttpError(503, "Không kết nối được dịch vụ dự báo.");
  }
  if (response.status === 422) throw new HttpError(503, "Dịch vụ dự báo đang chạy chưa hỗ trợ ước lượng theo giá bán mới.");
  if (!response.ok) throw new HttpError(502, `Dịch vụ dự báo trả lỗi HTTP ${response.status}.`);
  let payload: unknown;
  try { payload = await response.json(); } catch { throw new HttpError(502, "Dịch vụ dự báo trả JSON không hợp lệ."); }
  return parseListPriceResponse(payload, requestId, asOf, days);
}

export async function fetchPriceResponse(
  variant: V2Variant, asOf: string, days: 7 | 14 | 28, discounts: number[],
): Promise<PriceResponse> {
  if (forecastApi() !== "v2") throw new HttpError(503, "Ước lượng theo mức giảm giá cần dịch vụ dự báo v2.");
  const service = endpoint("v2", "price-response");
  const requestId = randomUUID();
  const post = async (sent: V2Variant) => {
    try {
      return await fetch(service.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forecast-Token": service.token },
        body: JSON.stringify({ request_id: requestId, as_of: asOf, days, discounts, variant: sent }),
        signal: AbortSignal.timeout(30_000),
        redirect: "error",
      });
    } catch (error) {
      console.error("Price response request failed.", error);
      throw new HttpError(503, "Không kết nối được dịch vụ dự báo.");
    }
  };
  let response = await post(variant);
  const older = withoutPrices({ ...variant, adjustments: withoutOverlaps(variant.adjustments, false) });
  if (response.status === 422 && JSON.stringify(older) !== JSON.stringify(variant)) {
    console.warn("Forecast service refused the newer fields of a price response; sending again without them.");
    const { adjustments, ...rest } = older;
    response = await post(adjustments ? older : rest);
  }
  if (!response.ok) throw new HttpError(502, `Dịch vụ dự báo trả lỗi HTTP ${response.status}.`);
  let payload: unknown;
  try { payload = await response.json(); } catch { throw new HttpError(502, "Dịch vụ dự báo trả JSON không hợp lệ."); }
  return parsePriceResponse(payload, requestId, asOf, days);
}

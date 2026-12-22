import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { addDays } from "../ai-insights/snapshot/build-snapshot";
import type { ClosedRange, VariantSnapshot } from "../ai-insights/types";
import { measureBehaviour, segmentsOf, DIMENSIONS, type ProductBehaviour } from "./forecast-behaviour";
import { calendarEvents } from "./forecast-calendar";
import { categoryAncestorMap, isClosed } from "./forecast-context";
import { judgeable, measureFactors, observedDays, promotionOn, type FactorDay, type FactorPromotion, type ForecastFactors, type RecordForecast, type ShopEvent } from "./forecast-factors";
import { dailyRecordOf, forecastAvailableAt } from "./forecast-history.service";
import { measureIntervals, type IntervalCalibration, type IntervalWeek } from "./forecast-intervals";
import type { QuantileBand } from "./forecast";

/** How far back past forecasts are read: enough for half a year of weekly comparisons, the weekday factor needs eight. */
export const FACTOR_HISTORY_DAYS = 182;
/** How far back sales are read to see how each product reacts: two years, so every event has come round twice. */
export const BEHAVIOUR_HISTORY_DAYS = 730;
const READ_AT_ONCE = 4;

interface HistoryRow {
  variantId: string;
  asOf: Date;
  issuedAt: Date;
  finishedAt: Date | null;
  dailyRates: unknown;
  scale: unknown;
  reason: unknown;
  events: unknown;
  planned: unknown;
  multipliers: unknown;
  band7: unknown;
  modelVersion: unknown;
}

const numbers = (value: unknown): number[] | null =>
  Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isFinite(item)) ? value as number[] : null;

function eventsOf(value: unknown): ShopEvent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => item && typeof item === "object" && typeof (item as ShopEvent).id === "string"
    && typeof (item as ShopEvent).date === "string" && /^\d{4}-\d{2}-\d{2}$/.test((item as ShopEvent).date)
    ? [{ id: (item as ShopEvent).id, date: (item as ShopEvent).date }] : []);
}

/** A stored forecast as the factor measurement reads it; only the v2 model's own forecasts carry true daily rates. */
export function recordForecastOf(row: HistoryRow): RecordForecast | null {
  const dailyRates = numbers(row.dailyRates);
  if (!dailyRates) return null;
  const scale = typeof row.scale === "number" && Number.isFinite(row.scale) && row.scale > 0 ? row.scale : 1;
  return {
    asOf: row.asOf.toISOString().slice(0, 10), issuedAt: row.issuedAt, availableAt: forecastAvailableAt(row.issuedAt, row.finishedAt),
    dailyRates, scale, byModel: row.reason === "MODEL", events: eventsOf(row.events), plannedDiscounts: numbers(row.planned) ?? undefined,
    factorMultipliers: numbers(row.multipliers)?.every((value) => value > 0) ? numbers(row.multipliers)! : undefined,
    serviceBand7: bandOf(row.band7),
    ...(typeof row.modelVersion === "string" && row.modelVersion ? { modelVersion: row.modelVersion } : {}),
  };
}

const BAND_KEYS = ["p05", "p10", "p25", "p50", "p75", "p90", "p95"] as const;
function bandOf(value: unknown): QuantileBand | undefined {
  if (!value || typeof value !== "object") return undefined;
  const band = value as Record<string, unknown>;
  return BAND_KEYS.every((key) => typeof band[key] === "number" && Number.isFinite(band[key]) && (band[key] as number) >= 0)
    ? Object.fromEntries(BAND_KEYS.map((key) => [key, band[key]])) as unknown as QuantileBand : undefined;
}

/**
 * The past whole weeks (every one of the seven days judged) of model forecasts that kept their range, as the service gave
 * it: what the shop's calibration of the expected range learns from. A week is special when a promotion was planned or an
 * event fell on one of its days, as was known when it was forecast.
 */
export function intervalWeeksOf(days: readonly FactorDay[], forecasts: ReadonlyMap<string, readonly RecordForecast[]>): IntervalWeek[] {
  const blocks = new Map<string, FactorDay[]>();
  for (const day of days) blocks.set(day.block, [...(blocks.get(day.block) ?? []), day]);
  const weeks: IntervalWeek[] = [];
  for (const list of blocks.values()) {
    if (list.length !== 7) continue;
    const { variantId, asOf } = list[0];
    // The same forecast `observedDays` judged these days by: of several made on one day, the first that can be judged.
    const band = forecasts.get(variantId)?.find((forecast) => forecast.asOf === asOf && judgeable(forecast))?.serviceBand7;
    if (!band) continue;
    weeks.push({
      asOf, actual: list.reduce((sum, day) => sum + day.actual, 0), quantiles: band,
      special: list.some((day) => day.plannedDiscount >= 0.05 || day.events.length > 0),
    });
  }
  return weeks.sort((a, b) => a.asOf.localeCompare(b.asOf));
}

/** Every event any stored forecast saw: an event drops out of later forecasts once it is past, so one forecast is not enough. */
export function shopEventsOf(forecasts: Iterable<RecordForecast>): ShopEvent[] {
  const seen = new Map<string, ShopEvent>();
  for (const forecast of forecasts) for (const event of forecast.events) seen.set(`${event.id}:${event.date}`, event);
  return [...seen.values()].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/**
 * Measures, for one shop, how far past official forecasts were off on weekdays, promotions and events. Products are grouped
 * by how their own sales reacted to promotions and to each group of events (not by their name), so in one shop lipstick that
 * sells twice as much before gift days and cleanser that does not are measured apart.
 */
export async function loadForecastFactors(
  businessId: string, variants: readonly VariantSnapshot[], today: string, closedRanges: readonly ClosedRange[],
): Promise<ForecastFactors> {
  return factorsOf(await loadFactorEvidence(businessId, variants, today, closedRanges));
}

/** What the factors are measured from: the judged days of past forecasts and how each product reacts. */
export interface FactorEvidence {
  measuredAt: string;
  days: FactorDay[];
  behaviour: ForecastFactors["behaviour"];
  /** Past whole weeks with the range the service gave them, for the shop's calibration of the expected range. */
  weeks?: IntervalWeek[];
  /** Each product's daily sales the days were judged on, when asked for (`withSales`): the walk-forward check reads them. */
  sales?: Map<string, DailySales>;
  /** The model of each product's latest official forecast: the one the next forecast comes from, unless the service changed. */
  models?: Map<string, string | undefined>;
  /** For products forecast by an earlier model before the current one: the first day of the current model's forecasts. */
  modelSince?: Map<string, string>;
}

export interface DailySales {
  firstDay: string;
  sales: number[];
  stockout: Array<boolean | null>;
}

export function factorsOf(evidence: FactorEvidence): ForecastFactors {
  const intervals = intervalsOf(evidence);
  return { ...measureFactors(evidence.days, evidence.measuredAt), behaviour: evidence.behaviour, ...(intervals ? { intervals } : {}) };
}

/**
 * The factors as they would have been measured on `asOf`: only from forecasts whose judged week had ended by then, so a past
 * week can be forecast with them and scored without the factors having learned from that week. How products react is read
 * from their whole sales history, which only decides which group a product is measured in.
 */
export function factorsAsOf(evidence: FactorEvidence, asOf: string): ForecastFactors {
  const ended = (item: { asOf: string }) => addDays(item.asOf, FACTOR_WEEK_DAYS) <= asOf;
  return factorsOf({ ...evidence, measuredAt: asOf, days: evidence.days.filter(ended), weeks: evidence.weeks?.filter(ended) });
}

/** The shop's calibration of the expected range from its past whole weeks; null when none were read. */
export function intervalsOf(evidence: FactorEvidence): IntervalCalibration | null {
  return evidence.weeks ? measureIntervals(evidence.weeks) : null;
}

const FACTOR_WEEK_DAYS = 7;

export async function loadFactorEvidence(
  businessId: string, variants: readonly VariantSnapshot[], today: string, closedRanges: readonly ClosedRange[], withSales = false,
): Promise<FactorEvidence> {
  const measuredAt = addDays(today, -1);
  const since = addDays(today, -FACTOR_HISTORY_DAYS);
  const salesSince = addDays(today, -BEHAVIOUR_HISTORY_DAYS);
  const ids = variants.map((variant) => variant.variantId);
  if (!ids.length) return { measuredAt, days: [], behaviour: undefined };
  const [rows, promotions, categories] = await Promise.all([
    prisma.$queryRaw<HistoryRow[]>`
      SELECT h."variant_id" AS "variantId", h."as_of" AS "asOf", h."issued_at" AS "issuedAt", r."finished_at" AS "finishedAt",
             h."result"->'dailyRates' AS "dailyRates", h."result"->'details'->'calibrationScale' AS "scale",
             h."result"->'details'->'selectionReason' AS "reason", h."result"->'details'->'events' AS "events",
             h."result"->'details'->'plannedDiscounts' AS "planned", h."result"->'details'->'factorMultipliers' AS "multipliers",
             COALESCE(h."result"->'details'->'serviceQuantiles'->'d7', h."result"->'details'->'quantiles'->'d7') AS "band7",
             h."result"->>'modelVersion' AS "modelVersion"
      FROM "ai_forecast_history" h
      JOIN "ai_insight_runs" r ON r."id" = h."run_id" AND r."business_id" = h."business_id" AND r."status" = 'SUCCEEDED'
        AND r."trigger_type" = 'SCHEDULED'
      WHERE h."business_id" = ${businessId}::uuid AND h."variant_id" = ANY(${ids}::uuid[]) AND h."as_of" >= ${since}::date
    `,
    prisma.promotion.findMany({
      where: { businessId, status: "ACTIVE", startsAt: { lt: new Date(`${today}T00:00:00+07:00`) }, endsAt: { gt: new Date(`${salesSince}T00:00:00+07:00`) } },
      include: { targets: true },
    }),
    prisma.category.findMany({ where: { businessId }, select: { id: true, parentId: true } }),
  ]);
  const ancestors = categoryAncestorMap(categories);
  const context = { categoryAncestors: ancestors };
  const known: FactorPromotion[] = promotions.map((promotion) => ({
    id: promotion.id, discountType: promotion.discountType, discountValue: Number(promotion.discountValue), scope: promotion.scope,
    minOrderAmount: promotion.minOrderAmount === null ? null : Number(promotion.minOrderAmount),
    startsAt: promotion.startsAt.getTime(), endsAt: promotion.endsAt.getTime(), createdAt: promotion.createdAt.getTime(),
    productTemplateIds: promotion.targets.flatMap((target) => target.productTemplateId ? [target.productTemplateId] : []),
    categoryIds: promotion.targets.flatMap((target) => target.categoryId ? [target.categoryId] : []),
  }));
  const byVariant = new Map<string, RecordForecast[]>();
  for (const row of rows) {
    const forecast = recordForecastOf(row);
    if (!forecast) continue;
    byVariant.set(row.variantId, [...(byVariant.get(row.variantId) ?? []), forecast]);
  }
  const events = shopEventsOf([...byVariant.values()].flat());
  const models = new Map([...byVariant].map(([variantId, list]) => [variantId, latestOf(list).modelVersion]));
  const modelSince = new Map([...byVariant].flatMap(([variantId, list]) => {
    const since = currentModelSince(list);
    return since ? [[variantId, since] as const] : [];
  }));
  const calendar = calendarEvents(addDays(salesSince, -60), addDays(today, 60));

  // Every product's own sales, read once: what it reacted to, and what its past forecasts are compared with.
  const records = new Map<string, Awaited<ReturnType<typeof dailyRecordOf>>>();
  const behaviours: Array<{ variantId: string; categoryPath: string[]; behaviour: ProductBehaviour }> = [];
  for (let start = 0; start < variants.length; start += READ_AT_ONCE) {
    await Promise.all(variants.slice(start, start + READ_AT_ONCE).map(async (variant) => {
      const daily = await prisma.$transaction((tx) => dailyRecordOf(tx, businessId, variant.variantId, today, salesSince),
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000 });
      records.set(variant.variantId, daily);
      const plan = planOf(variant);
      const days = daily.sales.map((_, index) => addDays(daily.firstDay, index));
      const behaviour = measureBehaviour({
        variantId: variant.variantId, firstDay: daily.firstDay, sales: daily.sales, stockout: daily.stockout,
        discounts: days.map((day) => promotionOn(day, plan, known, context)), closed: days.map((day) => isClosed(day, closedRanges)),
      }, calendar);
      behaviours.push({ variantId: variant.variantId, categoryPath: variant.categoryId ? ancestors[variant.categoryId] ?? [variant.categoryId] : [], behaviour });
    }));
  }
  const behaviour = segmentsOf(behaviours);

  const days: FactorDay[] = [];
  for (const variant of variants) {
    const forecasts = byVariant.get(variant.variantId);
    const daily = records.get(variant.variantId);
    if (!forecasts?.some((forecast) => forecast.byModel) || !daily) continue;
    const segments = Object.fromEntries(DIMENSIONS.map((dimension) => [dimension, behaviour[variant.variantId]?.[dimension]?.segment ?? null]));
    days.push(...observedDays({ variantId: variant.variantId, forecasts, ...daily, segments, plan: planOf(variant) }, known, context, closedRanges, events));
  }
  const weeks = intervalWeeksOf(days, byVariant);
  return withSales
    ? { measuredAt, days, behaviour, weeks, models, modelSince, sales: new Map([...records].map(([id, record]) => [id, { firstDay: record.firstDay, sales: record.sales, stockout: record.stockout }])) }
    : { measuredAt, days, behaviour, weeks, models, modelSince };
}

/** The first day of the latest model's run of forecasts, when an earlier model forecast the product before it; else null. */
export function currentModelSince(list: readonly RecordForecast[]): string | null {
  const sorted = [...list].sort((a, b) => b.asOf.localeCompare(a.asOf) || b.issuedAt.getTime() - a.issuedAt.getTime());
  if (!sorted.length) return null;
  const current = sorted[0].modelVersion;
  let since = sorted[0].asOf;
  for (const forecast of sorted) {
    if (forecast.modelVersion !== current) return since;
    since = forecast.asOf;
  }
  return null;
}

const latestOf = (list: readonly RecordForecast[]) =>
  list.reduce((best, forecast) => forecast.asOf > best.asOf || (forecast.asOf === best.asOf && forecast.issuedAt > best.issuedAt) ? forecast : best);

const planOf = (variant: VariantSnapshot) => ({ productTemplateId: variant.productTemplateId, categoryId: variant.categoryId, basePrice: variant.basePrice });

/** The factors measured by the shop's latest analysis that measured them, with when it ran. */
export async function latestForecastFactors(businessId: string): Promise<{ measuredBy: string | null; factors: ForecastFactors | null }> {
  const rows = await prisma.$queryRaw<Array<{ startedAt: Date; factors: ForecastFactors }>>`
    SELECT r."started_at" AS "startedAt", r."summary"->'forecastFactors' AS "factors"
    FROM "ai_insight_runs" r
    WHERE r."business_id" = ${businessId}::uuid AND r."status" = 'SUCCEEDED'
      AND jsonb_typeof(r."summary"->'forecastFactors') = 'object'
    ORDER BY r."started_at" DESC, r."id" DESC LIMIT 1
  `;
  return rows.length ? { measuredBy: rows[0].startedAt.toISOString(), factors: rows[0].factors } : { measuredBy: null, factors: null };
}

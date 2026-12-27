import { prisma } from "../../shared/infrastructure/database/prisma.client";
import type { ForecastResult } from "../ai-forecast/forecast";
import { evaluateSupply, type StoredDemand, type SupplyEvaluation } from "./supply-state";
import { loadInsightSettings } from "./settings-store";
import { addDays, buildSnapshot, businessToday, daysBetween, recentOrderRows } from "./snapshot/build-snapshot";
import type { InsightSettings, OrderReceipt } from "./types";

/** How far back a fully received order is still shown with the alert. */
export const RECENT_ORDER_DAYS = 14;

/** An order line for the product received in full (or closed short) lately: shown as done, used in no calculation. */
export interface RecentOrder {
  poId: string;
  poCode: string;
  status: string;
  orderDate: string;
  expectedDate: string | null;
  orderedQty: number;
  receivedQty: number;
  supplierName: string | null;
  receipts: OrderReceipt[];
}

/** A forecast older than this many days past its first day is not trusted for a live view. */
export const MAX_FORECAST_SHIFT_DAYS = 2;

/**
 * The page asks for the alert list and the summary at the same time, and both need the same live read. Sharing one
 * read for a few seconds avoids doing it twice; anything that changes the stock picture on purpose skips it.
 */
const SHARE_MS = 3_000;
const shared = new Map<string, { at: number; read: Promise<Map<string, LiveSupply>> }>();

export interface LiveSupply extends SupplyEvaluation {
  today: string;
  /** When the stock and the open orders were read. */
  evaluatedAt: string;
  /** The last sales day the forecast knew about. */
  forecastAsOf: string | null;
  /** Orders for the product received in full in the last two weeks. */
  recentOrders?: RecentOrder[];
}

export interface LiveTarget {
  variantId: string;
  /** Sales facts a stock-only read does not have (from the stored alert). */
  demand?: StoredDemand;
}

/** The stored forecast starts the day after its last sales day; once that day has passed, its first days are dropped. */
export function shiftForecast(result: ForecastResult, asOf: string, today: string): { forecast: ForecastResult; usable: boolean } {
  const passed = Math.max(0, daysBetween(addDays(asOf, 1), today));
  if (passed > MAX_FORECAST_SHIFT_DAYS) return { forecast: result, usable: false };
  return { forecast: passed ? { ...result, dailyRates: result.dailyRates.slice(passed) } : result, usable: true };
}

/**
 * Re-evaluates products against the stock and open orders as they are right now, reusing the stored forecast, so
 * the answer follows every sale, receipt, new order and cancellation without waiting for the nightly analysis.
 * Products whose forecast is too old, or that are no longer active, are left out: callers keep what was stored.
 */
/** Drops the shared reads of a shop after something changed its stock picture on purpose (such as an order being placed). */
export function forgetLiveSupply(businessId: string) {
  for (const key of shared.keys()) if (key.startsWith(`${businessId}|`)) shared.delete(key);
}

export async function loadLiveSupply(
  businessId: string,
  targets: readonly LiveTarget[],
  options: { settings?: InsightSettings; fresh?: boolean } = {},
): Promise<Map<string, LiveSupply>> {
  if (options.settings || options.fresh) return readLiveSupply(businessId, targets, options);
  const key = `${businessId}|${JSON.stringify([...targets].sort((a, b) => a.variantId.localeCompare(b.variantId)))}`;
  const now = Date.now();
  for (const [entryKey, entry] of shared) if (now - entry.at > SHARE_MS) shared.delete(entryKey);
  const existing = shared.get(key);
  if (existing) return existing.read;
  const read = readLiveSupply(businessId, targets, options);
  shared.set(key, { at: now, read });
  // A failed read must not be served again.
  read.catch(() => shared.delete(key));
  return read;
}

async function readLiveSupply(
  businessId: string,
  targets: readonly LiveTarget[],
  options: { settings?: InsightSettings },
): Promise<Map<string, LiveSupply>> {
  const live = new Map<string, LiveSupply>();
  const ids = [...new Set(targets.map((target) => target.variantId))];
  if (!ids.length) return live;

  const today = await businessToday();
  const [settings, snapshot, forecasts] = await Promise.all([
    options.settings ?? loadInsightSettings(businessId),
    buildSnapshot(businessId, today, { variantIds: ids, stockOnly: true }),
    prisma.aiForecast.findMany({ where: { businessId, variantId: { in: ids } }, select: { variantId: true, asOf: true, result: true } }),
  ]);
  // Only what is shown beside the alert; a failed read leaves it out rather than failing the live view.
  const recentRows = await recentOrderRows(prisma, businessId, ids, addDays(today, -RECENT_ORDER_DAYS)).catch(() => []);
  const recentByVariant = new Map<string, RecentOrder[]>();
  for (const row of Array.isArray(recentRows) ? recentRows : []) {
    if (!row || typeof row.variantId !== "string" || typeof row.poId !== "string") continue;
    const list = recentByVariant.get(row.variantId) ?? [];
    list.push({
      poId: row.poId, poCode: row.poCode, status: row.status, orderDate: row.orderDate, expectedDate: row.expected,
      orderedQty: row.orderedQty, receivedQty: row.receivedQty, supplierName: row.supplierName, receipts: row.receipts ?? [],
    });
    recentByVariant.set(row.variantId, list);
  }
  const evaluatedAt = new Date().toISOString();
  const forecastByVariant = new Map(forecasts.map((row) => [row.variantId, row]));
  const demandByVariant = new Map(targets.map((target) => [target.variantId, target.demand]));

  for (const variant of snapshot.variants) {
    const stored = forecastByVariant.get(variant.variantId);
    const forecastAsOf = stored ? stored.asOf.toISOString().slice(0, 10) : null;
    let withForecast = variant;
    const result = stored?.result as unknown as ForecastResult | undefined;
    // A forecast that could not be made carries nothing to re-time; only a usable one can go stale.
    if (stored && result?.status === "OK") {
      const { forecast, usable } = shiftForecast(result, forecastAsOf!, today);
      if (!usable) continue;
      withForecast = { ...variant, forecast };
    }
    live.set(variant.variantId, {
      ...evaluateSupply(withForecast, today, settings, demandByVariant.get(variant.variantId)),
      today, evaluatedAt, forecastAsOf, recentOrders: recentByVariant.get(variant.variantId) ?? [],
    });
  }
  return live;
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const text = (value: unknown) => (typeof value === "string" ? value : null);

// The numbers behind a suggested quantity that an owner can read; model names and formulas stay inside.
const CALCULATION_NUMBERS = [
  "dailyRate", "forecast14", "leadTimeDays", "reviewPeriodDays", "protectionDays", "safetyStock", "unsellableLotUnits", "sellableNow", "atMarkUnits", "lotWriteOffInPeriod",
  "sellableStock", "onOrder", "position", "reorderPoint", "target", "rawNeed", "minOrderQty", "orderMultiple",
  "safetyAuto", "safetyDemandPart", "safetyLeadTimePart", "safetyManualMin", "safetyWindowDays", "serviceLevelPct",
  "baseServiceLevelPct", "leadTimeSpreadDays", "leadTimeReceipts", "landsInDays", "stockWhenLands", "landingInPeriod", "demandAfterLanding",
] as const;
const CALCULATION_TEXT = ["leadTimeSource", "safetyStockSource", "importance", "safetyMethod"] as const;
const CALCULATION_FLAGS = ["safetyUsedManual", "leadTimeMeasured"] as const;

function presentCalculation(details: Record<string, unknown>) {
  const result: Record<string, number | string | boolean> = {};
  for (const key of CALCULATION_NUMBERS) { const value = num(details[key]); if (value !== null) result[key] = value; }
  for (const key of CALCULATION_TEXT) { const value = text(details[key]); if (value !== null) result[key] = value; }
  for (const key of CALCULATION_FLAGS) if (typeof details[key] === "boolean") result[key] = details[key] as boolean;
  return result;
}

const pace = (days: number[]) => (days.length ? Math.round((days.reduce((sum, value) => sum + value, 0) / days.length) * 100) / 100 : null);

/** What the screens receive: the live state in plain terms, without internal rule fields. */
export function presentSupply(live: LiveSupply) {
  const metrics = (live.finding?.metrics ?? {}) as Record<string, unknown>;
  const details = (live.suggestion?.details ?? {}) as Record<string, unknown>;
  const dailyRate = num(metrics.dailyRate) ?? num(details.dailyRate);
  const daysOfCover = num(metrics.daysOfCover) ?? (dailyRate && dailyRate > 0 ? Math.round((live.sellableStock / dailyRate) * 10) / 10 : null);
  const suggestion = live.suggestion;
  return {
    state: live.state,
    coveredBy: live.coveredBy,
    severity: live.severity,
    evaluatedAt: live.evaluatedAt,
    forecastAsOf: live.forecastAsOf,
    stockAvailable: live.stockAvailable,
    sellableStock: live.sellableStock,
    /** What can be sold today, and the units of lots at or past their handling mark left out of it. */
    sellableNow: live.sellableNow,
    atMarkUnits: live.atMarkUnits,
    onOrder: live.onOrder,
    hasOverdueOrder: live.hasOverdueOrder,
    incoming: live.incoming.map((po) => ({
      poId: po.poId, poCode: po.poCode, qty: po.qty, arrivalDate: po.arrivalDate, overdue: po.overdue,
      estimatedArrival: po.estimatedArrival ?? false, partlyReceived: po.partlyReceived ?? false,
      orderedQty: po.orderedQty ?? null, receivedQty: po.receivedQty ?? null, orderDate: po.orderDate ?? null,
      supplierName: po.supplierName ?? null, receipts: po.receipts ?? [],
    })),
    /** Orders received in full in the last two weeks, so the owner sees what already came in. */
    recentOrders: live.recentOrders ?? [],
    /** How many days ahead "enough" was judged over: the lead time plus the days until the next order. */
    coverDays: live.coverDays,
    /** How many active suppliers carry the product: with two or more, a late order could be bought elsewhere. */
    supplierCount: live.supplierCount ?? null,
    /**
     * Day by day, when the shelf would be short: `now` if nothing more is ordered, `ifOrdered` if the suggested quantity
     * were ordered today (only the shortage before it lands). Null without a sales pace to walk with.
     */
    shortage: live.projection
      ? { now: live.projection.shortage, ifOrdered: live.projection.withOrder?.shortage ?? null, orderArrivalOffset: live.projection.withOrder?.arrivalOffset ?? null }
      : null,
    dailyRate,
    /**
     * The expected sales per day over the next 14 days (the forecast's own days, or the sales average without one): the
     * pace the screens say, so the alert and the forecast tab name the same number.
     */
    dailyRate14: live.projection ? pace(live.projection.demand.slice(0, 14)) : null,
    daysOfCover,
    stockoutDate: text(metrics.stockoutDate) ?? suggestion?.stockoutDate ?? null,
    stockoutInDays: num(metrics.stockoutInDays),
    restockInDays: num(metrics.restockInDays),
    restockSource: text(metrics.restockSource),
    gapDays: num(metrics.gapDays),
    suggestion: suggestion && {
      qty: suggestion.suggestedQty,
      amount: suggestion.amount,
      unitCost: suggestion.unitCost,
      urgency: suggestion.urgency,
      confidence: suggestion.confidence,
      orderByDate: suggestion.orderByDate,
      stockoutDate: suggestion.stockoutDate,
      supplierId: suggestion.supplierId,
      supplierName: suggestion.supplierName,
      leadTimeDays: num(details.leadTimeDays),
      minOrderQty: num(details.minOrderQty),
      orderMultiple: num(details.orderMultiple),
      safetyStock: num(details.safetyStock),
      target: num(details.target),
      position: num(details.position),
      reorderPoint: num(details.reorderPoint),
      rawNeed: num(details.rawNeed),
      calculation: presentCalculation(details),
    },
  };
}

export type SupplyView = ReturnType<typeof presentSupply>;

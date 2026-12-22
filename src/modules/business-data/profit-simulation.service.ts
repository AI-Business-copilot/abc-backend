import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { fetchListPriceResponse, fetchPriceResponse } from "../ai-forecast/forecast-client";
import { toV2Variant, type ListPriceResponse, type PriceResponse, type V2Variant } from "../ai-forecast/forecast-client-v2";
import type { ForecastAdjustments } from "../ai-forecast/forecast";
import { loadPromotionContext } from "../ai-forecast/forecast-context";
import { aiInsightsService } from "../ai-insights/ai-insights.service";
import { addDays, buildSnapshot, businessToday } from "../ai-insights/snapshot/build-snapshot";
import { SimulationDecimal, analyzeComparison } from "./profit-simulation-analysis";
import { buildLotScenarios, markDayOf, moneyOf, pickRecommended, segmentRates, startDays, type DiscountLevel } from "./lot-simulation";
import { lotHandling } from "../inventory/services/lot-handling";
import { cycleStart } from "../purchases/return-policy";
import { hasOverride, mergeExpiry } from "../ai-insights/expiry-thresholds";
import { loadExpiryOverrides } from "../ai-insights/sku-expiry-thresholds";
import { loadInsightSettings } from "../ai-insights/settings-store";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECENT_DAYS = 28;
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const day = (value: Date) => value.toISOString().slice(0, 10);

function variantId(value: unknown) {
  if (typeof value !== "string" || !uuid.test(value)) throw new HttpError(400, "Mã SKU không hợp lệ.");
  return value;
}

function horizon(value: unknown): 7 | 14 | 28 {
  if (value !== 7 && value !== 14 && value !== 28) throw new HttpError(400, "Kỳ mô phỏng phải là 7, 14 hoặc 28 ngày.");
  return value;
}

function amount(value: unknown, name: string, maximum: string) {
  if (typeof value !== "string" || !/^\d{1,13}(?:\.\d{1,2})?$/.test(value)) {
    throw new HttpError(400, `${name} phải là số không âm, tối đa 2 chữ số thập phân.`);
  }
  const parsed = new SimulationDecimal(value);
  if (parsed.gt(maximum)) throw new HttpError(400, `${name} vượt giới hạn cho phép (${maximum}).`);
  return parsed;
}

export function calculateScenario(value: unknown) {
  if (!isObject(value)) throw new HttpError(400, "Kịch bản không hợp lệ.");
  const quantity = amount(value.quantity, "Số lượng", "1000000");
  const price = amount(value.price, "Giá bán", "10000000000");
  const cost = amount(value.unitCost, "Giá vốn", "10000000000");
  const discount = amount(value.discountPercent, "Giảm giá", "100");
  const expense = value.operatingExpense === null ? null : amount(value.operatingExpense, "Chi phí vận hành", "1000000000000");
  const gross = quantity.mul(price).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const discountAmount = quantity.mul(price).mul(discount).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const revenue = gross.minus(discountAmount);
  const cogs = quantity.mul(cost).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const profit = revenue.minus(cogs);
  return {
    inputs: {
      quantity: quantity.toFixed(2), price: price.toFixed(2), unitCost: cost.toFixed(2),
      discountPercent: discount.toFixed(2), operatingExpense: expense?.toFixed(2) ?? null,
    },
    grossSales: gross.toFixed(2), discountAmount: discountAmount.toFixed(2),
    revenue: revenue.toFixed(2), cogs: cogs.toFixed(2), grossProfit: profit.toFixed(2),
    afterExpense: expense === null ? null : profit.minus(expense).toFixed(2),
  };
}

export function calculateComparison(baseline: unknown, scenario: unknown) {
  const base = calculateScenario(baseline);
  const alternative = calculateScenario(scenario);
  const difference = (current: string, previous: string) => {
    const a = new SimulationDecimal(current);
    const b = new SimulationDecimal(previous);
    return { difference: a.minus(b).toFixed(2), percent: b.gt(0) ? a.minus(b).mul(100).div(b).toFixed(2) : null };
  };
  return {
    baseline: base, scenario: alternative,
    changes: {
      revenue: difference(alternative.revenue, base.revenue),
      cogs: difference(alternative.cogs, base.cogs),
      grossProfit: difference(alternative.grossProfit, base.grossProfit),
      afterExpense: base.afterExpense !== null && alternative.afterExpense !== null
        ? difference(alternative.afterExpense, base.afterExpense) : null,
    },
    analysis: analyzeComparison(base, alternative),
  };
}

type Run = { id: string; status: string; dataAsOf: Date; finishedAt: Date | null; summary: Prisma.JsonValue };
type Forecast = { runId: string | null; asOf: Date; status: string; model: string | null; confidence: string | null; result: Prisma.JsonValue; updatedAt: Date };

export function nextDayForecastTotals(result: Prisma.JsonValue) {
  if (!isObject(result)) throw new HttpError(500, "Dữ liệu dự báo của SKU không hợp lệ.");
  const next = result.nextDayForecast;
  if (next === null || next === undefined ||
      (isObject(next) && next.status === "UNAVAILABLE" &&
        (next.reason === "MODEL_NOT_CONFIGURED" || next.reason === "SERVICE_NOT_SUPPORTED"))) return null;
  if (!isObject(next) || next.status !== "OK" || next.policy !== "next-day-v1" || !isObject(next.totals)) {
    throw new HttpError(500, "Dự báo kỳ ngày đầy đủ không hợp lệ.");
  }
  const { d7, d14, d28 } = next.totals;
  if (typeof d7 !== "number" || typeof d14 !== "number" || typeof d28 !== "number" ||
      !Number.isFinite(d7) || !Number.isFinite(d14) || !Number.isFinite(d28) ||
      d7 < 0 || d14 < d7 || d28 < d14) throw new HttpError(500, "Tổng dự báo không hợp lệ.");
  return { d7, d14, d28 };
}

export function simulationForecast(today: string, latest: Run | null, forecast: Forecast | null) {
  const unavailable = (reason: string) => ({ status: "UNAVAILABLE" as const, reason });
  if (!latest) return unavailable("Chưa có lần phân tích dự báo.");
  if (latest.status !== "SUCCEEDED" || !latest.finishedAt || !isObject(latest.summary) || latest.summary.publicationVersion !== 1) {
    return unavailable("Lần phân tích gần nhất chưa hoàn tất hoặc chưa công bố đầy đủ.");
  }
  if (latest.summary.forecastStatus !== "READY" || day(latest.dataAsOf) !== addDays(today, -1)) {
    return unavailable("Dự báo chưa sẵn sàng hoặc dữ liệu không đến hết hôm qua.");
  }
  if (!forecast || forecast.runId !== latest.id || day(forecast.asOf) !== day(latest.dataAsOf)) {
    return unavailable("SKU không có dự báo thuộc lần phân tích mới nhất.");
  }
  if (forecast.status === "INSUFFICIENT_DATA") return unavailable("SKU chưa đủ dữ liệu để dự báo.");
  if (forecast.status !== "OK" || !isObject(forecast.result)) throw new HttpError(500, "Dữ liệu dự báo của SKU không hợp lệ.");
  const totals = nextDayForecastTotals(forecast.result);
  if (!totals) {
    return unavailable("Không có dự báo cho kỳ ngày đầy đủ.");
  }
  const { d7, d14, d28 } = totals;
  const start = addDays(day(forecast.asOf), 2);
  const availableAt = forecast.updatedAt > latest.finishedAt ? forecast.updatedAt : latest.finishedAt;
  if (availableAt.getTime() >= Date.parse(`${start}T00:00:00+07:00`)) {
    return unavailable("Dự báo được công bố sau khi kỳ bắt đầu.");
  }
  return {
    status: "READY" as const, start, dataAsOf: day(forecast.asOf), finishedAt: latest.finishedAt,
    model: forecast.model, confidence: forecast.confidence,
    modelVersion: typeof forecast.result.modelVersion === "string" ? forecast.result.modelVersion : null,
    datasetKind: typeof forecast.result.datasetKind === "string" ? forecast.result.datasetKind : null,
    totals: { d7: new SimulationDecimal(d7).toFixed(2), d14: new SimulationDecimal(d14).toFixed(2), d28: new SimulationDecimal(d28).toFixed(2) },
  };
}

async function transactionToday(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<Array<{ today: string; at: Date }>>`
    SELECT ((at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS "today", at
    FROM (SELECT clock_timestamp() AS at) AS clock
  `;
  if (!rows[0]) throw new Error("Không thể đọc thời điểm mô phỏng.");
  return rows[0];
}

function pagination(query: Record<string, unknown>) {
  const positiveInt = (value: unknown, fallback: number, max: number, name: string) => {
    if (value === undefined) return fallback;
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) throw new HttpError(400, `${name} không hợp lệ.`);
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed > max) throw new HttpError(400, `${name} không hợp lệ.`);
    return parsed;
  };
  return { page: positiveInt(query.page, 1, 100000, "Trang"), pageSize: positiveInt(query.pageSize, 25, 50, "Số dòng mỗi trang") };
}

function searchTerm(value: unknown) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > 100) throw new HttpError(400, "Tìm kiếm không hợp lệ.");
  return value.trim();
}

export async function searchSimulationCategories(businessId: string, query: Record<string, unknown>) {
  const search = searchTerm(query.search);
  const { page, pageSize } = pagination(query);
  const rows = await prisma.category.findMany({
    where: { businessId, ...(search ? { name: { contains: search, mode: "insensitive" } } : {}) },
    select: { id: true, name: true, isActive: true, parent: { select: { name: true, businessId: true } } },
    orderBy: [{ name: "asc" }, { id: "asc" }], skip: (page - 1) * pageSize, take: pageSize + 1,
  });
  return {
    items: rows.slice(0, pageSize).map((row) => ({
      id: row.id, name: row.name, isActive: row.isActive,
      parentName: row.parent?.businessId === businessId ? row.parent.name : null,
    })),
    page, pageSize, hasMore: rows.length > pageSize,
  };
}

export async function searchSimulationVariants(businessId: string, query: Record<string, unknown>) {
  const search = searchTerm(query.search);
  const { page, pageSize } = pagination(query);
  const categoryId = query.categoryId;
  if (categoryId !== undefined && categoryId !== "uncategorized" && (typeof categoryId !== "string" || !uuid.test(categoryId))) {
    throw new HttpError(400, "Danh mục không hợp lệ.");
  }
  const rows = await prisma.productVariant.findMany({
    where: { businessId, template: {
      businessId,
      ...(categoryId === "uncategorized" ? { categoryId: null } : categoryId ? {
        category: { businessId, OR: [{ id: categoryId }, { parent: { id: categoryId, businessId } }] },
      } : {}),
    }, ...(search ? { OR: [
      { sku: { contains: search, mode: "insensitive" } },
      { template: { name: { contains: search, mode: "insensitive" } } },
    ] } : {}) },
    select: { id: true, sku: true, isActive: true, template: { select: { name: true } } },
    orderBy: [{ sku: "asc" }, { id: "asc" }], skip: (page - 1) * pageSize, take: pageSize + 1,
  });
  return { items: rows.slice(0, pageSize).map((row) => ({ id: row.id, sku: row.sku, name: row.template.name, isActive: row.isActive })), page, pageSize, hasMore: rows.length > pageSize };
}

async function recentSales(tx: Prisma.TransactionClient, businessId: string, variant: string, today: string) {
  const from = addDays(today, -RECENT_DAYS);
  const to = addDays(today, -1);
  const rows = await tx.$queryRaw<Array<{ units: number | null; gross: Prisma.Decimal | null; discount: Prisma.Decimal | null; cogs: Prisma.Decimal | null }>>`
    SELECT SUM(oi."quantity")::int AS "units",
           SUM(oi."subtotal") AS "gross",
           SUM(oi."discount_amount") AS "discount",
           SUM(oi."unit_cost" * oi."quantity") AS "cogs"
    FROM "orders" o
    JOIN "order_items" oi ON oi."order_id" = o."id"
    WHERE o."business_id" = ${businessId}::uuid AND oi."variant_id" = ${variant}::uuid
      AND o."status" = 'COMPLETED'
      AND o."created_at" >= ${new Date(`${from}T00:00:00.000+07:00`)}
      AND o."created_at" < ${new Date(`${today}T00:00:00.000+07:00`)}
  `;
  const row = rows[0];
  const units = row?.units ?? 0;
  const gross = new SimulationDecimal(row?.gross?.toString() ?? "0");
  const discount = new SimulationDecimal(row?.discount?.toString() ?? "0");
  const cogs = new SimulationDecimal(row?.cogs?.toString() ?? "0");
  const revenue = gross.minus(discount);
  return {
    days: RECENT_DAYS, from, to, unitsSold: units,
    netRevenue: revenue.toFixed(2), cogs: cogs.toFixed(2),
    avgNetPrice: units > 0 ? revenue.div(units).toFixed(2) : null,
    discountPercent: gross.gt(0) ? discount.mul(100).div(gross).toFixed(2) : null,
    marginPercent: revenue.gt(0) ? revenue.minus(cogs).mul(100).div(revenue).toFixed(2) : null,
  };
}

/** Same sellable-stock rule as the inventory insights: damaged units and expired or unusable lots are excluded. */
async function stockOf(tx: Prisma.TransactionClient, businessId: string, variant: string, today: string) {
  const [stock, incoming] = await Promise.all([
    tx.$queryRaw<Array<{ qty: number }>>`
      SELECT COALESCE(SUM(GREATEST(ib."quantity_on_hand" - ib."damaged_quantity", 0)) FILTER (
               WHERE ib."lot_item_id" IS NULL
                  OR (li."status" IN ('HEALTHY', 'WARNING') AND li."expiration_date" >= ${today}::date)
             ), 0)::int AS "qty"
      FROM "inventory_balances" ib
      LEFT JOIN "product_lot_items" li ON li."id" = ib."lot_item_id"
      WHERE ib."business_id" = ${businessId}::uuid AND ib."variant_id" = ${variant}::uuid
    `,
    tx.$queryRaw<Array<{ qty: number }>>`
      SELECT COALESCE(SUM(poi."ordered_qty" - poi."received_qty"), 0)::int AS "qty"
      FROM "purchase_order_items" poi
      JOIN "purchase_orders" po ON po."id" = poi."po_id"
      WHERE po."business_id" = ${businessId}::uuid AND poi."variant_id" = ${variant}::uuid
        AND po."status" IN ('ORDERED', 'PARTIALLY_RECEIVED') AND poi."ordered_qty" > poi."received_qty"
    `,
  ]);
  return { sellable: stock[0]?.qty ?? 0, incoming: incoming[0]?.qty ?? 0 };
}

export async function getSimulationBasis(businessId: string, query: Record<string, unknown>) {
  const id = variantId(query.variantId);
  return prisma.$transaction(async (tx) => {
    const { today, at } = await transactionToday(tx);
    const [variant, latest, forecast] = await Promise.all([
      tx.productVariant.findFirst({ where: { id, businessId, template: { businessId } }, select: {
        id: true, sku: true, basePrice: true, costPrice: true, isActive: true, template: { select: { id: true, name: true } },
      } }),
      tx.aiInsightRun.findFirst({ where: { businessId }, orderBy: [{ startedAt: "desc" }, { id: "desc" }],
        select: { id: true, status: true, dataAsOf: true, finishedAt: true, summary: true } }),
      tx.aiForecast.findUnique({ where: { businessId_variantId: { businessId, variantId: id } },
        select: { runId: true, asOf: true, status: true, model: true, confidence: true, result: true, updatedAt: true } }),
    ]);
    if (!variant) throw new HttpError(404, "Không tìm thấy SKU trong cửa hàng.");
    const [recent, stock] = await Promise.all([recentSales(tx, businessId, id, today), stockOf(tx, businessId, id, today)]);
    return {
      variant: { id: variant.id, sku: variant.sku, name: variant.template.name, templateId: variant.template.id, isActive: variant.isActive,
        basePrice: variant.basePrice.toFixed(2), costPrice: variant.costPrice.toFixed(2) },
      today, asOf: at, forecast: simulationForecast(today, latest, forecast), recent, stock,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function simulateProfit(businessId: string, body: unknown) {
  if (!isObject(body)) throw new HttpError(400, "Yêu cầu mô phỏng không hợp lệ.");
  const id = variantId(body.variantId);
  const days = horizon(body.days);
  const result = calculateComparison(body.baseline, body.scenario);
  return prisma.$transaction(async (tx) => {
    const { today, at } = await transactionToday(tx);
    const variant = await tx.productVariant.findFirst({
      where: { id, businessId, template: { businessId } }, select: { id: true, sku: true, template: { select: { name: true } } },
    });
    if (!variant) throw new HttpError(404, "Không tìm thấy SKU trong cửa hàng.");
    const start = addDays(today, 1);
    if (body.start !== start) throw new HttpError(400, "Kỳ mô phỏng đã thay đổi. Vui lòng tải lại thông tin SKU.");
    return { variant: { id, sku: variant.sku, name: variant.template.name }, period: { start, end: addDays(start, days - 1), days }, calculatedAt: at, ...result };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

/** Discounts offered in the price table. The model was trained on promotions of 10% to 50%, so smaller cuts are not estimated. */
export const PRICE_RESPONSE_DISCOUNTS = [0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5];
const round1 = (value: number) => Math.round(value * 10) / 10;

/**
 * The corrections the SKU's served forecast was made with, so a discount scenario sells what that forecast says when the
 * price is kept: the shop's factors (only a model forecast takes them) and the level the forecast was scaled by.
 */
export function servedCorrections(result: unknown): { adjustments?: ForecastAdjustments; scale: number } {
  const details = isObject(result) && isObject(result.details) ? result.details : null;
  if (!details) return { scale: 1 };
  const raw = Number(details.calibrationScale);
  const scale = Number.isFinite(raw) && raw > 0 ? Math.min(1.5, Math.max(0.5, raw)) : 1;
  const adjustments = details.selectionReason === "MODEL" && isObject(details.adjustments) && Object.keys(details.adjustments).length
    ? details.adjustments as ForecastAdjustments : undefined;
  return { ...(adjustments ? { adjustments } : {}), scale };
}

/** The price-response answer at the forecast's level: the service applies the shop's factors, not the product's scale. */
export function scaledAnswer<T extends PriceResponse | ListPriceResponse>(answer: T, scale: number): T {
  if (answer.status !== "OK" || scale === 1) return answer;
  return { ...answer, levels: answer.levels.map((level) => ({ ...level, units: level.units * scale, low: level.low * scale, high: level.high * scale })) };
}

/** What a price-response request needs: the fresh forecast checks done and the product read once. Null reason means it is ready. */
async function priceContext(businessId: string, id: string) {
  const today = await businessToday();
  const [latest, forecast] = await Promise.all([
    prisma.aiInsightRun.findFirst({ where: { businessId }, orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      select: { id: true, status: true, dataAsOf: true, finishedAt: true, summary: true } }),
    prisma.aiForecast.findUnique({ where: { businessId_variantId: { businessId, variantId: id } },
      select: { runId: true, asOf: true, status: true, model: true, confidence: true, result: true, updatedAt: true } }),
  ]);
  const ready = simulationForecast(today, latest, forecast);
  if (ready.status !== "READY") return { ok: false as const, reason: ready.reason };

  const snapshot = await buildSnapshot(businessId, today, { variantId: id });
  const variant = snapshot.variants[0];
  if (!variant) throw new HttpError(404, "Không tìm thấy SKU trong cửa hàng.");
  const [settings, promotions] = await Promise.all([aiInsightsService.getSettings(businessId), loadPromotionContext(businessId, snapshot.asOf)]);
  const served = servedCorrections(forecast!.result);
  const payload: V2Variant = { ...toV2Variant(variant, snapshot.asOf, settings, promotions), ...(served.adjustments ? { adjustments: served.adjustments } : {}) };
  return { ok: true as const, today, asOf: snapshot.asOf, payload, variant, scale: served.scale };
}

const NO_PRICE_RESPONSE = "Chưa đủ dữ liệu bán ổn định để ước lượng theo mức giảm giá.";

/**
 * How many units this SKU is expected to sell over the next `days` days at each discount.
 * Needs a fresh forecast run (so that yesterday's sales are in the metrics) and the v2 forecast service.
 */
export async function getPriceResponse(businessId: string, query: Record<string, unknown>) {
  const id = variantId(query.variantId);
  const days = horizon(Number(query.days));
  const context = await priceContext(businessId, id);
  if (!context.ok) return { status: "UNAVAILABLE" as const, reason: context.reason };
  const answer = scaledAnswer(await fetchPriceResponse(context.payload, context.asOf, days, PRICE_RESPONSE_DISCOUNTS), context.scale);
  if (answer.status !== "OK") return { status: "UNAVAILABLE" as const, reason: NO_PRICE_RESPONSE };
  return {
    status: "READY" as const, start: addDays(context.today, 1), days, model: answer.model, selectionReason: answer.selectionReason, clipped: answer.clipped,
    plannedPromotion: context.payload.plan.slice(1, 1 + days).some((day) => day.discount > 0),
    levels: answer.levels.map((level) => ({
      discountPercent: Math.round(level.discount * 100), units: round1(level.units), upliftPercent: Math.round(level.uplift * 100),
      low: round1(level.low), high: round1(level.high),
    })),
  };
}

/** List price changes simulated, against today's price: as far as the model was trained on (one change of up to 20%). */
export const LIST_PRICE_STEPS = [-0.2, -0.15, -0.1, -0.05, 0.05, 0.1, 0.15, 0.2];

/** The prices to ask for: each step from today's price, rounded to the thousand (to the unit below 20 000), distinct and not today's. */
export function listPriceLevels(current: number): number[] {
  const unit = current >= 20_000 ? 1000 : 1;
  const prices = LIST_PRICE_STEPS.map((step) => Math.round((current * (1 + step)) / unit) * unit).filter((price) => price > 0 && price !== current);
  return [...new Set(prices)];
}

const NO_LIST_PRICE_RESPONSE = "Chưa đủ dữ liệu bán ổn định để ước lượng theo giá bán mới.";

/**
 * How many units this SKU is expected to sell over the next `days` days if its list price changed tomorrow to each of a
 * few prices around today's and stayed there. Planned promotions stay in the plan, on top of the new price.
 */
export async function getListPriceResponse(businessId: string, query: Record<string, unknown>) {
  const id = variantId(query.variantId);
  const days = horizon(Number(query.days));
  const context = await priceContext(businessId, id);
  if (!context.ok) return { status: "UNAVAILABLE" as const, reason: context.reason };
  const current = Number(context.variant.basePrice);
  if (!(current > 0)) return { status: "UNAVAILABLE" as const, reason: "Sản phẩm chưa có giá bán nên chưa ước lượng được theo giá bán mới." };
  const answer = scaledAnswer(await fetchListPriceResponse(context.payload, context.asOf, days, listPriceLevels(current)), context.scale);
  if (answer.status !== "OK") return { status: "UNAVAILABLE" as const, reason: NO_LIST_PRICE_RESPONSE };
  return {
    status: "READY" as const, start: addDays(context.today, 1), days, model: answer.model, selectionReason: answer.selectionReason, clipped: answer.clipped,
    currentPrice: answer.currentPrice,
    plannedPromotion: context.payload.plan.slice(1, 1 + days).some((day) => day.discount > 0),
    levels: answer.levels.map((level) => ({
      price: level.listPrice, changePercent: Math.round((level.listPrice / answer.currentPrice - 1) * 100),
      units: round1(level.units), upliftPercent: Math.round(level.uplift * 100), low: round1(level.low), high: round1(level.high),
    })),
  };
}

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * Selling one lot before its handling mark: the lot, what happens to what is left at the mark (returned to the supplier
 * on the terms it was bought on, or quarantined), and for keeping the price and for each discount and start day how
 * much of it is expected to sell, be left at the mark, and what that comes to in money (low, expected and high cases).
 * The numbers come from the same price-response model as the product simulation, replayed day by day over the lots
 * that expire sooner. A lot at or past its mark gets only what handling it now comes to. When the model cannot answer,
 * the lot is still returned.
 */
export async function getLotSimulation(businessId: string, query: Record<string, unknown>) {
  const lotItemId = variantId(query.lotItemId);
  const item = await prisma.productLotItem.findFirst({
    where: { id: lotItemId, businessId },
    select: {
      variantId: true, expirationDate: true, status: true, lot: { select: { lotNumber: true } },
      variant: { select: { sku: true, basePrice: true, costPrice: true, template: { select: { name: true, hasLotTracking: true } } } },
    },
  });
  if (!item) throw new HttpError(404, "Không tìm thấy lô hàng trong cửa hàng.");
  // A variant whose product row is gone (broken data) cannot be priced or named.
  if (!item.variant?.template) throw new HttpError(404, "Không tìm thấy sản phẩm của lô hàng này; hãy kiểm tra lại dữ liệu sản phẩm.");
  const today = await businessToday();
  const expiryDay = item.expirationDate.toISOString().slice(0, 10);
  const daysToExpiry = daysBetween(today, expiryDay);

  const siblings = await prisma.productLotItem.findMany({
    where: { businessId, variantId: item.variantId, expirationDate: { gte: new Date(`${today}T00:00:00.000Z`) }, status: { notIn: ["QUARANTINED", "SCRAPPED"] } },
    select: { id: true, expirationDate: true, lot: { select: { lotNumber: true } }, inventoryBalances: { select: { quantityOnHand: true, damagedQuantity: true } } },
  });
  const lots = siblings
    .map((row) => ({
      id: row.id, lotNumber: row.lot.lotNumber, expirationDate: row.expirationDate.toISOString().slice(0, 10),
      quantity: row.inventoryBalances.reduce((sum, balance) => sum + Math.max(0, balance.quantityOnHand), 0),
    }))
    .filter((row) => row.quantity > 0);
  const target = lots.find((row) => row.id === lotItemId);
  // The handling mark is the shop's setting, or the SKU's own: the day the lot has `clearanceDays` left.
  const [settings, overrides] = await Promise.all([loadInsightSettings(businessId), loadExpiryOverrides(businessId, [item.variantId])]);
  const own = overrides.get(item.variantId);
  const thresholds = { ...mergeExpiry(settings.expiry, own), custom: hasOverride(own) };
  // The lot's own mark: the SKU's, moved up when the supplier's return window opens earlier; and its return terms.
  const handlingNow = await lotHandling(businessId, lotItemId);
  const markDays = handlingNow?.markDays ?? thresholds.clearanceDays;
  const markDay = markDayOf(daysToExpiry, markDays);
  const lot = {
    id: lotItemId, lotNumber: item.lot.lotNumber, expirationDate: expiryDay, daysToExpiry, quantity: target?.quantity ?? 0,
    variantId: item.variantId, sku: item.variant.sku, productName: item.variant.template.name,
    unitPrice: item.variant.basePrice.toFixed(2), unitCost: item.variant.costPrice.toFixed(2),
    /** Lots of the same product that expire sooner and still hold stock; they are sold first. */
    earlierLots: lots.filter((row) => row.expirationDate < expiryDay).sort((a, b) => a.expirationDate.localeCompare(b.expirationDate))
      .map((row) => ({ lotNumber: row.lotNumber, expirationDate: row.expirationDate, quantity: row.quantity })),
  };
  // What happens at the mark: the lot goes back when its terms allow it then (in its window, within the cap); otherwise
  // it is quarantined. Not stated counts as not returnable.
  const info = handlingNow?.return;
  const returnable = handlingNow?.handling === "RETURN";
  const returnTerms = {
    returnable: info ? (info.status === "NOT_STATED" ? null : returnable) : null, refundPct: returnable ? info?.refundPct ?? 0 : null, source: info?.source ?? "NONE",
    supplierName: info?.supplier?.name ?? null, receiptId: info?.receipt?.id ?? null, receiptCode: info?.receipt?.code ?? null,
  };
  const phases = {
    thresholds: { ...thresholds, clearanceDays: markDays, skuClearanceDays: thresholds.clearanceDays },
    /** The last day the lot sells, as a day count from tomorrow and as a date; below 1 the lot is already at or past the mark. */
    markDay, markDate: addDays(expiryDay, -markDays),
    /** SUPPLIER when the supplier's return window moved the mark up from the SKU's. */
    markBy: handlingNow?.markBy ?? "SKU" as const,
    returnTerms,
    /** The lot's return status in full: window, deadline, cap and what is left of it. */
    returnInfo: info ?? null,
    handling: returnable ? "RETURN" as const : "QUARANTINE" as const,
    /** The most units the supplier takes back at the mark under its cap; null when it has no cap or does not take it back. */
    refundCap: null as number | null,
  };
  // The supplier's cap for the cycle the lot goes back in: what is left of it now when that day is still in the current
  // cycle (or the lot is already at its mark), else a whole fresh cap.
  const cap = returnable ? info?.cap ?? null : null;
  const returnDay = markDay < 1 ? today : phases.markDate;
  const refundCap = cap ? (cycleStart(returnDay, cap.cycle) <= today ? cap.remaining : cap.maxQty) : null;
  phases.refundCap = refundCap;
  const money = { price: Number(item.variant.basePrice), cost: Number(item.variant.costPrice), quantity: target?.quantity ?? 0, refundPct: returnTerms.refundPct, refundCap };
  const unavailable = (reason: string) => ({ status: "UNAVAILABLE" as const, reason, today, lot, ...phases });
  if (!item.variant.template.hasLotTracking) return unavailable("Sản phẩm này không theo dõi lô.");
  if (daysToExpiry < 1) return unavailable("Lô đã hết hạn hoặc hết hạn trong hôm nay, không còn thời gian để khuyến mãi.");
  if (!target) return unavailable("Lô này không còn hàng có thể bán.");
  // At or past the mark the lot no longer sells: only handling all of it now is left.
  if (markDay < 1) {
    return { status: "AT_MARK" as const, today, lot, ...phases, now: moneyOf({ fullPriceUnits: 0, discountedUnits: 0, leftover: target.quantity }, 0, money) };
  }

  const context = await priceContext(businessId, item.variantId);
  if (!context.ok) return unavailable(context.reason);
  let answers;
  try {
    answers = await Promise.all(([7, 14, 28] as const).map((days) => fetchPriceResponse(context.payload, context.asOf, days, PRICE_RESPONSE_DISCOUNTS).then((answer) => scaledAnswer(answer, context.scale))));
  } catch (error) {
    if (error instanceof HttpError) return unavailable(error.message);
    throw error;
  }
  if (answers.some((answer) => answer.status !== "OK")) return unavailable(NO_PRICE_RESPONSE);
  const [a7, a14, a28] = answers as Array<Extract<(typeof answers)[number], { status: "OK" }>>;
  const unitsAt = (which: "units" | "low" | "high", index: number) => segmentRates({ d7: a7.levels[index][which], d14: a14.levels[index][which], d28: a28.levels[index][which] });
  const baseline = unitsAt("units", 0);
  const levels: DiscountLevel[] = a28.levels.slice(1).map((level, offset) => ({
    discountPercent: Math.round(level.discount * 100), mid: unitsAt("units", offset + 1), low: unitsAt("low", offset + 1), high: unitsAt("high", offset + 1),
  }));
  const sim = buildLotScenarios({
    daysToExpiry, targetId: lotItemId, baseline, levels, discountDays: thresholds.discountDays, clearanceDays: markDays, ...money,
    lots: lots.map((row) => ({ id: row.id, quantity: row.quantity, expiresInDays: daysBetween(today, row.expirationDate) })),
  });
  // Without a model that lifts sales as the price falls, the numbers only show what the discount costs.
  const responsive = a28.model !== "MEAN_28" && a28.levels[a28.levels.length - 1].uplift > 0;
  return {
    status: "READY" as const, today, lot, responsive, ...phases,
    model: { name: a28.model, selectionReason: a28.selectionReason, clipped: a28.clipped },
    baselinePerDay: round1(baseline[0] * 10) / 10,
    /** The one baseline: keeping the price to the handling mark, then returning or quarantining what is left. */
    noPromotion: sim.noPromotion!,
    /** Each discount to the handling mark, with what is left then handled the same way. */
    scenarios: sim.scenarios,
    /** The discount to advise, or null when none beats keeping the price or the model does not respond to price. */
    recommendedId: pickRecommended(sim.noPromotion, sim.scenarios, responsive),
    startDays: startDays(daysToExpiry, thresholds.discountDays, markDays).map((start) => ({ startDay: start, date: addDays(today, start), windowDays: markDay - start + 1 })),
  };
}

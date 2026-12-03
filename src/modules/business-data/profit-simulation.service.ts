import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { fetchPriceResponse } from "../ai-forecast/forecast-client";
import { toV2Variant } from "../ai-forecast/forecast-client-v2";
import { loadPromotionContext } from "../ai-forecast/forecast-context";
import { aiInsightsService } from "../ai-insights/ai-insights.service";
import { addDays, buildSnapshot, businessToday } from "../ai-insights/snapshot/build-snapshot";
import { SimulationDecimal, analyzeComparison } from "./profit-simulation-analysis";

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
 * How many units this SKU is expected to sell over the next `days` days at each discount.
 * Needs a fresh forecast run (so that yesterday's sales are in the metrics) and the v2 forecast service.
 */
export async function getPriceResponse(businessId: string, query: Record<string, unknown>) {
  const id = variantId(query.variantId);
  const days = horizon(Number(query.days));
  const today = await businessToday();
  const [latest, forecast] = await Promise.all([
    prisma.aiInsightRun.findFirst({ where: { businessId }, orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      select: { id: true, status: true, dataAsOf: true, finishedAt: true, summary: true } }),
    prisma.aiForecast.findUnique({ where: { businessId_variantId: { businessId, variantId: id } },
      select: { runId: true, asOf: true, status: true, model: true, confidence: true, result: true, updatedAt: true } }),
  ]);
  const ready = simulationForecast(today, latest, forecast);
  if (ready.status !== "READY") return { status: "UNAVAILABLE" as const, reason: ready.reason };

  const snapshot = await buildSnapshot(businessId, today, { variantId: id });
  const variant = snapshot.variants[0];
  if (!variant) throw new HttpError(404, "Không tìm thấy SKU trong cửa hàng.");
  const [settings, promotions] = await Promise.all([aiInsightsService.getSettings(businessId), loadPromotionContext(businessId, snapshot.asOf)]);
  const payload = toV2Variant(variant, snapshot.asOf, settings, promotions);
  const answer = await fetchPriceResponse(payload, snapshot.asOf, days, PRICE_RESPONSE_DISCOUNTS);
  if (answer.status !== "OK") return { status: "UNAVAILABLE" as const, reason: "Chưa đủ dữ liệu bán ổn định để ước lượng theo mức giảm giá." };
  return {
    status: "READY" as const, start: addDays(today, 1), days, model: answer.model, selectionReason: answer.selectionReason, clipped: answer.clipped,
    plannedPromotion: payload.plan.slice(1, 1 + days).some((day) => day.discount > 0),
    levels: answer.levels.map((level) => ({
      discountPercent: Math.round(level.discount * 100), units: round1(level.units), upliftPercent: Math.round(level.uplift * 100),
      low: round1(level.low), high: round1(level.high),
    })),
  };
}

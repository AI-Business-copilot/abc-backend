import { Prisma } from "@prisma/client";

import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { STALE_DATA_HOURS, aiInsightsService } from "../../../ai-insights/ai-insights.service";
import { addDays } from "../../../ai-insights/snapshot/build-snapshot";
import { HttpError } from "../../../../shared/http/http-error";
import { fullDay } from "../format";

export const startOfDay = (iso: string) => new Date(`${iso}T00:00:00.000+07:00`);

/** Units that can really be sold: damaged stock and lots that are expired or unusable do not count (same rule as the inventory insights). */
export const sellableSql = (today: string) => Prisma.sql`COALESCE(SUM(GREATEST(ib."quantity_on_hand" - ib."damaged_quantity", 0)) FILTER (
  WHERE ib."lot_item_id" IS NULL OR (li."status" IN ('HEALTHY', 'WARNING') AND li."expiration_date" >= ${today}::date)), 0)::int`;

export interface StockRow { id: string; sku: string; name: string; category: string | null; cost: number; leadTime: number; qty: number; physical: number }

/**
 * F10: gia von chi Owner duoc xem. Nguoi khong co `finance.read` nhan `cost = 0`
 * de khong con so lieu gia von trong ket qua.
 */
export async function stockRows(businessId: string, today: string, variantId?: string, finance = true): Promise<StockRow[]> {
  const rows = await prisma.$queryRaw<StockRow[]>`
    SELECT pv."id", pv."sku", pt."name", c."name" AS "category", pv."cost_price"::float8 AS "cost", pv."lead_time_days" AS "leadTime",
           ${sellableSql(today)} AS "qty",
           COALESCE(SUM(GREATEST(ib."quantity_on_hand" - ib."damaged_quantity", 0)), 0)::int AS "physical"
    FROM "product_variants" pv
    JOIN "product_templates" pt ON pt."id" = pv."template_id" AND pt."business_id" = pv."business_id"
    LEFT JOIN "categories" c ON c."id" = pt."category_id"
    LEFT JOIN "inventory_balances" ib ON ib."variant_id" = pv."id" AND ib."business_id" = pv."business_id"
    LEFT JOIN "product_lot_items" li ON li."id" = ib."lot_item_id"
    WHERE pv."business_id" = ${businessId}::uuid AND COALESCE(pv."is_active", TRUE) AND COALESCE(pt."is_active", TRUE)
      ${variantId ? Prisma.sql`AND pv."id" = ${variantId}::uuid` : Prisma.empty}
    GROUP BY pv."id", pt."name", c."name"`;
  return finance ? rows : rows.map((row) => ({ ...row, cost: 0 }));
}

/** Units sold per variant over the last `days` complete days. */
export async function soldByVariant(businessId: string, today: string, days = 28): Promise<Map<string, number>> {
  const rows = await prisma.$queryRaw<Array<{ id: string; units: number }>>`
    SELECT oi."variant_id" AS "id", SUM(oi."quantity")::int AS "units"
    FROM "orders" o JOIN "order_items" oi ON oi."order_id" = o."id"
    WHERE o."business_id" = ${businessId}::uuid AND o."status" = 'COMPLETED'
      AND o."created_at" >= ${startOfDay(addDays(today, -days))} AND o."created_at" < ${startOfDay(today)}
    GROUP BY oi."variant_id"`;
  return new Map(rows.map((row) => [row.id, row.units]));
}

export async function incomingByVariant(businessId: string): Promise<Map<string, number>> {
  const rows = await prisma.$queryRaw<Array<{ id: string; qty: number }>>`
    SELECT poi."variant_id" AS "id", SUM(poi."ordered_qty" - poi."received_qty")::int AS "qty"
    FROM "purchase_order_items" poi JOIN "purchase_orders" po ON po."id" = poi."po_id"
    WHERE po."business_id" = ${businessId}::uuid AND po."status" IN ('ORDERED', 'PARTIALLY_RECEIVED') AND poi."ordered_qty" > poi."received_qty"
    GROUP BY poi."variant_id"`;
  return new Map(rows.map((row) => [row.id, row.qty]));
}

export async function variantName(businessId: string, id: string) {
  const variant = await prisma.productVariant.findFirst({
    where: { id, businessId, template: { businessId } },
    select: { id: true, sku: true, template: { select: { id: true, name: true } } },
  });
  if (!variant) throw new HttpError(404, "Không tìm thấy mã hàng trong cửa hàng.");
  return { id: variant.id, sku: variant.sku, templateId: variant.template.id, name: variant.template.name, label: `${variant.template.name} (${variant.sku})` };
}

export const SEVERITY_LABEL: Record<string, string> = { CRITICAL: "Rất gấp", HIGH: "Gấp", MEDIUM: "Cần chú ý", LOW: "Thấp" };

const timeText = (date: Date) => new Intl.DateTimeFormat("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" }).format(date);

export async function latestAnalysis(businessId: string) {
  const run = await prisma.aiInsightRun.findFirst({ where: { businessId, status: "SUCCEEDED" }, orderBy: [{ startedAt: "desc" }, { id: "desc" }], select: { finishedAt: true, dataAsOf: true } });
  if (!run?.finishedAt) return null;
  const hours = (Date.now() - run.finishedAt.getTime()) / 3_600_000;
  return { at: timeText(run.finishedAt), dataAsOf: run.dataAsOf.toISOString().slice(0, 10), stale: hours > STALE_DATA_HOURS };
}

export interface InsightRow {
  type: string; severity: string; reasonCode: string | null; variantId: string; sku: string; productName: string; category: string | null;
  lotNumber: string | null; expirationDate: string | null; valueAtRisk: number | null; current: boolean; metrics: Record<string, unknown>;
}

/** Open findings of the latest analysis for one group or type, newest priority first. Only findings of the latest analysis count as current. */
export async function findings(businessId: string, query: { group?: string; type?: string }, take: number, finance = true) {
  const [analysis, page] = await Promise.all([latestAnalysis(businessId), aiInsightsService.list(businessId, { ...query, pageSize: String(Math.max(1, Math.min(100, take * 3))) }, finance)]);
  const items = (page.items as unknown as InsightRow[]).map((row) => ({ ...row, metrics: (row.metrics ?? {}) as Record<string, unknown> }));
  return { analysis, total: page.total, items };
}

export function insightBasis(analysis: Awaited<ReturnType<typeof latestAnalysis>>, source: string) {
  const notes: string[] = [];
  if (!analysis) notes.push("Chưa có lần phân tích nào hoàn tất.");
  else {
    notes.push(`Kết quả của lần phân tích lúc ${analysis.at}, dùng dữ liệu bán đến hết ${fullDay(analysis.dataAsOf)}.`);
    if (analysis.stale) notes.push("Lần phân tích đã cũ, hãy chạy lại ở mục Cảnh báo & ưu tiên trước khi quyết định.");
  }
  return { sources: [source], notes };
}

export const metric = (row: InsightRow, key: string): number | null => {
  const value = row.metrics[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
};

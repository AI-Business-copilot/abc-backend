import { Prisma } from "@prisma/client";
import { sqlNow } from "../../../shared/dates/demo-clock";
import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import { loadExpiryOverrides } from "../sku-expiry-thresholds";
import { loadLotHandling, type LotHandling } from "../../inventory/services/lot-handling";
import { resolveSupply, type LeadTimeHistory, type SupplierOption } from "../../ai-forecast/supply";
import { IMPORTANCE_MIN_AGE_DAYS, classifyImportance } from "../../ai-forecast/safety-stock";
import { MAX_FORECAST_DISCOUNT } from "../../ai-forecast/forecast-context";
import {
  FORECAST_HISTORY_DAYS,
  SALES_WINDOW_DAYS,
  type IncomingSupply,
  type OrderReceipt,
  type LotSnapshot,
  type Snapshot,
  type VariantSnapshot,
} from "../types";

function mostReceipts(history: Map<string, LeadTimeHistory> | undefined): LeadTimeHistory | null {
  if (!history) return null;
  let best: LeadTimeHistory | null = null;
  for (const entry of history.values()) if (!best || entry.receipts > best.receipts) best = entry;
  return best;
}

export const TIMEZONE = "Asia/Ho_Chi_Minh";

export function addDays(date: string, days: number): string {
  const result = new Date(`${date}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export async function businessToday(): Promise<string> {
  const rows = await prisma.$queryRaw<Array<{ today: string }>>`
    SELECT ((${sqlNow()} AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS "today"
  `;
  return rows[0].today;
}

export function windowStart(asOf: string): string {
  return addDays(asOf, -(SALES_WINDOW_DAYS - 1));
}

const sumLast = (values: number[], days: number) => values.slice(values.length - days).reduce((a, b) => a + b, 0);

/** Walks the ledger backwards from current on-hand to get end-of-day stock; days closing at <= 0 are stockout days. */
export function computeStockoutDays(currentOnHand: number, dailyChange: number[]): boolean[] {
  const flags = new Array<boolean>(dailyChange.length).fill(false);
  let closing = currentOnHand;
  for (let i = dailyChange.length - 1; i >= 0; i--) {
    flags[i] = closing <= 0;
    closing -= dailyChange[i];
  }
  return flags;
}

export function verifiedStockoutDays(
  currentOnHand: number, dailyChange: number[], ledgerSales: number[], grossSales: number[], ledgerTotal: number, ledgerCount: number, firstLedgerIndex: number,
): Array<boolean | null> {
  const result: Array<boolean | null> = Array(dailyChange.length).fill(null);
  if (!ledgerCount || ledgerTotal !== currentOnHand) return result;
  let closing = currentOnHand;
  let reliable = true;
  for (let i = dailyChange.length - 1; i >= 0; i--) {
    if (i < firstLedgerIndex) break;
    if (closing < 0 || (i < grossSales.length && ledgerSales[i] !== grossSales[i])) reliable = false;
    if (reliable) result[i] = closing === 0;
    closing -= dailyChange[i];
  }
  return result;
}

/** Average daily demand over the last `days`, skipping stockout days; falls back to the raw mean with too few clean days. */
export function uncensoredAverage(sales: number[], stockoutDays: boolean[], days: number, ageDays: number): number {
  const start = sales.length - days;
  let sum = 0;
  let clean = 0;
  for (let i = start; i < sales.length; i++) {
    if (stockoutDays[i]) continue;
    sum += sales[i];
    clean++;
  }
  const window = Math.min(days, Math.max(1, ageDays));
  if (clean < Math.min(7, window)) return sumLast(sales, days) / window;
  return sum / Math.min(clean, window);
}

// The receipts against one order line (`poi`), oldest first, as JSON.
const receiptsOfLine = Prisma.sql`(
  SELECT json_agg(json_build_object(
           'date', ((r."received_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text, 'code', r."receipt_code", 'qty', ri."received_qty"
         ) ORDER BY r."received_at")
  FROM "purchase_receipt_items" ri
  JOIN "purchase_receipts" r ON r."id" = ri."receipt_id"
  WHERE ri."po_item_id" = poi."id" AND r."status" = 'RECEIVED'
)`;

/**
 * Order lines for the products that were received in full (or closed short) in the last `days` days: the screens show
 * them as done, so the owner sees what came in lately. They take no part in any calculation.
 */
export async function recentOrderRows(db: Prisma.TransactionClient, businessId: string, variantIds: readonly string[], since: string) {
  if (!variantIds.length) return [];
  return db.$queryRaw<Array<{
    variantId: string; poId: string; poCode: string; status: string; orderDate: string; expected: string | null;
    orderedQty: number; receivedQty: number; supplierName: string | null; receipts: OrderReceipt[] | null;
  }>>`
    SELECT poi."variant_id" AS "variantId", po."id" AS "poId", po."po_code" AS "poCode", po."status" AS "status",
           (po."order_date")::text AS "orderDate", (po."expected_delivery_date")::text AS "expected",
           poi."ordered_qty"::int AS "orderedQty", poi."received_qty"::int AS "receivedQty", s."name" AS "supplierName",
           ${receiptsOfLine} AS "receipts"
    FROM "purchase_order_items" poi
    JOIN "purchase_orders" po ON po."id" = poi."po_id"
    LEFT JOIN "suppliers" s ON s."id" = po."supplier_id"
    WHERE po."business_id" = ${businessId}::uuid
      AND po."status" IN ('COMPLETED', 'CLOSED_SHORT')
      AND poi."variant_id" = ANY(${[...variantIds]}::uuid[])
      AND EXISTS (
        SELECT 1 FROM "purchase_receipt_items" ri JOIN "purchase_receipts" r ON r."id" = ri."receipt_id"
        WHERE ri."po_item_id" = poi."id" AND r."status" = 'RECEIVED'
          AND (r."received_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= ${since}::date
      )
    ORDER BY po."order_date" DESC
  `;
}

export async function incomingSupplyRows(db: Prisma.TransactionClient, businessId: string, variantIds?: readonly string[]) {
  const only = variantIds ? Prisma.sql`AND poi."variant_id" = ANY(${[...variantIds]}::uuid[])` : Prisma.empty;
  return db.$queryRaw<Array<{
    variantId: string; poId: string; poCode: string; qty: number; expected: string | null; orderDate: string; partly: boolean;
    orderedQty: number; receivedQty: number; supplierName: string | null; receipts: OrderReceipt[] | null;
  }>>`
    SELECT poi."variant_id" AS "variantId", po."id" AS "poId", po."po_code" AS "poCode",
           (poi."ordered_qty" - poi."received_qty")::int AS "qty",
           (po."expected_delivery_date")::text AS "expected", (po."order_date")::text AS "orderDate",
           (poi."received_qty" > 0) AS "partly",
           poi."ordered_qty"::int AS "orderedQty", poi."received_qty"::int AS "receivedQty", s."name" AS "supplierName",
           ${receiptsOfLine} AS "receipts"
    FROM "purchase_order_items" poi
    JOIN "purchase_orders" po ON po."id" = poi."po_id"
    LEFT JOIN "suppliers" s ON s."id" = po."supplier_id"
    WHERE po."business_id" = ${businessId}::uuid
      AND po."status" IN ('ORDERED', 'PARTIALLY_RECEIVED')
      AND poi."ordered_qty" > poi."received_qty"
      ${only}
  `;
}

export interface SnapshotOptions {
  /** Reads one product only. */
  variantId?: string;
  /** Reads these products only. */
  variantIds?: readonly string[];
  /**
   * Skips the sales history. Stock, lots, open purchase orders and supplier terms are complete, but every
   * sales-based field (sales series, averages, stock-out days) is empty. For live stock checks, not for the rules.
   */
  stockOnly?: boolean;
}

/** Whether what is left at the mark goes back to the supplier (with its refund), from the lot's handling. */
function returnOf(handling: LotHandling | undefined): { returnable: boolean | null; refundPct: number | null } {
  if (!handling) return { returnable: null, refundPct: null };
  if (handling.handling === "RETURN") return { returnable: true, refundPct: handling.return.refundPct };
  return { returnable: handling.return.status === "NOT_STATED" ? null : false, refundPct: null };
}

/** Reads inventory, lots and POS sales once per business and shapes them into per-variant facts for the rules. */
export async function buildSnapshot(businessId: string, today: string, options: SnapshotOptions = {}): Promise<Snapshot> {
  const asOf = addDays(today, -1);
  const from = windowStart(asOf);
  // Sales and stock movements are read over the forecast's longer history; the rules get its last SALES_WINDOW_DAYS.
  const longFrom = addDays(asOf, -(FORECAST_HISTORY_DAYS - 1));
  const tail = FORECAST_HISTORY_DAYS - SALES_WINDOW_DAYS;
  const ids = options.variantIds ? [...options.variantIds] : options.variantId ? [options.variantId] : null;
  if (ids && ids.length === 0) return { asOf, today, variants: [] };
  // Limits every query to the requested products when only some of them are needed (the rest of the shop is not read).
  const only = (column: string) => (ids ? Prisma.sql`AND ${Prisma.raw(column)} = ANY(${ids}::uuid[])` : Prisma.empty);
  const unlessStockOnly = <T,>(read: () => Promise<T[]>): Promise<T[]> => (options.stockOnly ? Promise.resolve([]) : read());

  const [variants, stocks, lots, sales, lastSales, ledgerDays, ledgerTotals, onHandRows, supplierRows, historyRows, incomingRows, profitRows] =
    await Promise.all([
    prisma.$queryRaw<
      Array<{
        id: string;
        sku: string;
        name: string;
        category: string | null;
        categoryPath: string[] | null;
        templateId: string;
        categoryId: string | null;
        costPrice: number;
        basePrice: number;
        leadTimeDays: number;
        reviewPeriodDays: number;
        minOrderQty: number;
        packSize: number;
        safetyStockQty: number;
        ageDays: number | null;
      }>
    >`
      SELECT pv."id", pv."sku", pt."name", c."name" AS "category", pt."id" AS "templateId", pt."category_id" AS "categoryId",
             (WITH RECURSIVE up AS (
                SELECT k."name", k."parent_id", 0 AS "depth" FROM "categories" k WHERE k."id" = pt."category_id"
                UNION ALL
                SELECT p."name", p."parent_id", up."depth" + 1 FROM "categories" p JOIN up ON p."id" = up."parent_id" WHERE up."depth" < 8
              ) SELECT array_agg(up."name" ORDER BY up."depth") FROM up) AS "categoryPath",
             pv."cost_price"::float8 AS "costPrice",
             pv."base_price"::float8 AS "basePrice",
             pv."lead_time_days" AS "leadTimeDays",
             pv."review_period_days" AS "reviewPeriodDays",
             pv."min_order_qty" AS "minOrderQty",
             pv."pack_size" AS "packSize",
             pv."safety_stock_qty" AS "safetyStockQty",
             (${today}::date - (pv."created_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int AS "ageDays"
      FROM "product_variants" pv
      JOIN "product_templates" pt ON pt."id" = pv."template_id" AND pt."business_id" = pv."business_id"
      LEFT JOIN "categories" c ON c."id" = pt."category_id"
      WHERE pv."business_id" = ${businessId}::uuid
        AND COALESCE(pv."is_active", TRUE) AND COALESCE(pt."is_active", TRUE)
        ${only('pv."id"')}
    `,
    prisma.$queryRaw<Array<{ variantId: string; qty: number; recentStockout: boolean }>>`
      SELECT ib."variant_id" AS "variantId",
             COALESCE(SUM(GREATEST(ib."quantity_on_hand" - ib."damaged_quantity", 0)) FILTER (
               WHERE ib."lot_item_id" IS NULL
                  OR (li."status" IN ('HEALTHY', 'WARNING') AND li."expiration_date" > ${today}::date)
             ), 0)::int AS "qty",
             COALESCE(BOOL_OR(ib."out_of_stock_since" >= ${sqlNow()} - INTERVAL '30 days'), FALSE) AS "recentStockout"
      FROM "inventory_balances" ib
      LEFT JOIN "product_lot_items" li ON li."id" = ib."lot_item_id"
      WHERE ib."business_id" = ${businessId}::uuid ${only('ib."variant_id"')}
      GROUP BY ib."variant_id"
    `,
    prisma.$queryRaw<
      Array<{
        variantId: string;
        lotItemId: string;
        lotNumber: string;
        expirationDate: string;
        alertDaysBefore: number | null;
        status: string;
        qty: number;
        onHand: number;
        damaged: number;
        quarantineQty: number | null;
        quarantineDefectiveQty: number | null;
      }>
    >`
      SELECT ib."variant_id" AS "variantId", li."id" AS "lotItemId", pl."lot_number" AS "lotNumber",
             (li."expiration_date")::text AS "expirationDate", li."alert_days_before" AS "alertDaysBefore",
             li."status", SUM(GREATEST(ib."quantity_on_hand" - ib."damaged_quantity", 0))::int AS "qty",
             SUM(ib."quantity_on_hand")::int AS "onHand", SUM(ib."damaged_quantity")::int AS "damaged", li."quarantine_qty" AS "quarantineQty",
             li."quarantine_defective_qty" AS "quarantineDefectiveQty"
      FROM "inventory_balances" ib
      JOIN "product_lot_items" li ON li."id" = ib."lot_item_id"
      JOIN "product_lots" pl ON pl."id" = li."lot_id"
      -- Quarantined lots are read too: off the shelf, but their handling at the mark may not be finished.
      WHERE ib."business_id" = ${businessId}::uuid AND li."status" IN ('HEALTHY', 'WARNING', 'UNUSABLE', 'QUARANTINED')
        ${only('ib."variant_id"')}
      GROUP BY ib."variant_id", li."id", pl."lot_number", li."expiration_date", li."alert_days_before", li."status", li."quarantine_qty", li."quarantine_defective_qty"
      HAVING SUM(GREATEST(ib."quantity_on_hand" - ib."damaged_quantity", 0)) > 0
    `,
    unlessStockOnly(() => prisma.$queryRaw<Array<{ variantId: string; day: string; units: number; grossUnits: number; grossAmount: number; discountAmount: number }>>`
      SELECT "variant_id" AS "variantId", ("metric_date")::text AS "day",
             GREATEST("units_sold" - "units_returned", 0)::int AS "units",
             "units_sold"::int AS "grossUnits",
             "gross_sales"::float8 AS "grossAmount", "discount_amount"::float8 AS "discountAmount"
      FROM "channel_daily_product_metrics"
      WHERE "business_id" = ${businessId}::uuid AND "channel" = 'POS'
        AND "metric_date" BETWEEN ${longFrom}::date AND ${asOf}::date
        ${only('"variant_id"')}
    `),
    unlessStockOnly(() => prisma.$queryRaw<Array<{ variantId: string; lastSale: string }>>`
      SELECT "variant_id" AS "variantId", (MAX("metric_date"))::text AS "lastSale"
      FROM "channel_daily_product_metrics"
      WHERE "business_id" = ${businessId}::uuid AND "channel" = 'POS' AND "units_sold" > 0
        AND "metric_date" <= ${asOf}::date
        ${only('"variant_id"')}
      GROUP BY "variant_id"
    `),
    unlessStockOnly(() => prisma.$queryRaw<Array<{ variantId: string; day: string; change: number; sold: number }>>`
      SELECT "variant_id" AS "variantId", (("created_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS "day",
             SUM("quantity_changed")::int AS "change",
             COALESCE(-SUM("quantity_changed") FILTER (WHERE "transaction_type" = 'POS_SALE'), 0)::int AS "sold"
      FROM "inventory_ledger"
      WHERE "business_id" = ${businessId}::uuid
        AND ("created_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= ${longFrom}::date
        ${only('"variant_id"')}
      GROUP BY 1, 2
    `),
    unlessStockOnly(() => prisma.$queryRaw<Array<{ variantId: string; total: number; count: number; firstDay: string | null; undated: number }>>`
      SELECT "variant_id" AS "variantId", COALESCE(SUM("quantity_changed"), 0)::int AS "total", COUNT(*)::int AS "count",
             ((MIN("created_at") AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS "firstDay",
             COUNT(*) FILTER (WHERE "created_at" IS NULL OR ("created_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date > ${today}::date)::int AS "undated"
      FROM "inventory_ledger" WHERE "business_id" = ${businessId}::uuid ${only('"variant_id"')} GROUP BY "variant_id"
    `),
    unlessStockOnly(() => prisma.$queryRaw<Array<{ variantId: string; onHand: number }>>`
      SELECT "variant_id" AS "variantId", COALESCE(SUM("quantity_on_hand"), 0)::int AS "onHand"
      FROM "inventory_balances"
      WHERE "business_id" = ${businessId}::uuid ${only('"variant_id"')}
      GROUP BY "variant_id"
    `),
    prisma.$queryRaw<
      Array<{
        variantId: string;
        supplierId: string;
        supplierName: string;
        supplyPrice: number;
        minOrderQty: number;
        orderMultiple: number;
        leadTimeDays: number | null;
        isPreferred: boolean;
      }>
    >`
      SELECT sp."variant_id" AS "variantId", sp."supplier_id" AS "supplierId", s."name" AS "supplierName",
             sp."supply_price"::float8 AS "supplyPrice", sp."min_order_qty" AS "minOrderQty",
             sp."order_multiple" AS "orderMultiple", sp."lead_time_days" AS "leadTimeDays",
             sp."is_preferred" AS "isPreferred"
      FROM "supplier_products" sp
      JOIN "suppliers" s ON s."id" = sp."supplier_id"
      WHERE sp."business_id" = ${businessId}::uuid AND sp."is_active" AND COALESCE(s."is_active", TRUE)
        ${only('sp."variant_id"')}
    `,
    prisma.$queryRaw<Array<{ variantId: string; supplierId: string; medianDays: number; receipts: number; spreadDays: number | null }>>`
      SELECT pri."variant_id" AS "variantId", po."supplier_id" AS "supplierId",
             (PERCENTILE_CONT(0.5) WITHIN GROUP (
               ORDER BY ((pr."received_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - po."order_date")
             ))::float8 AS "medianDays",
             (STDDEV_SAMP(((pr."received_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - po."order_date")::float8))::float8 AS "spreadDays",
             COUNT(DISTINCT pr."id")::int AS "receipts"
      FROM "purchase_receipt_items" pri
      JOIN "purchase_receipts" pr ON pr."id" = pri."receipt_id" AND pr."status" = 'RECEIVED'
      JOIN "purchase_orders" po ON po."id" = pr."po_id"
      WHERE pr."business_id" = ${businessId}::uuid AND pr."received_at" >= ${sqlNow()} - INTERVAL '180 days'
        ${only('pri."variant_id"')}
      GROUP BY pri."variant_id", po."supplier_id"
    `,
    incomingSupplyRows(prisma, businessId, ids ?? undefined),
    // The whole shop is read even for one product: its importance is its rank among the others.
    prisma.$queryRaw<Array<{ variantId: string; profit: number; units: number }>>`
      SELECT "variant_id" AS "variantId", COALESCE(SUM("net_revenue" - "net_cogs"), 0)::float8 AS "profit",
             COALESCE(SUM("units_sold"), 0)::int AS "units"
      FROM "channel_daily_product_metrics"
      WHERE "business_id" = ${businessId}::uuid AND "channel" = 'POS'
        AND "metric_date" BETWEEN ${from}::date AND ${asOf}::date
      GROUP BY "variant_id"
    `,
  ]);

  const suppliersByVariant = new Map<string, SupplierOption[]>();
  for (const row of supplierRows) {
    const list = suppliersByVariant.get(row.variantId) ?? [];
    list.push(row);
    suppliersByVariant.set(row.variantId, list);
  }
  const historyByVariant = new Map<string, Map<string, LeadTimeHistory>>();
  for (const row of historyRows) {
    const bySupplier = historyByVariant.get(row.variantId) ?? new Map<string, LeadTimeHistory>();
    bySupplier.set(row.supplierId, { medianDays: row.medianDays, receipts: row.receipts, spreadDays: row.spreadDays });
    historyByVariant.set(row.variantId, bySupplier);
  }
  const incomingByVariant = new Map<string, IncomingSupply[]>();
  const leadByVariant = new Map(variants.map((row) => [row.id, row.leadTimeDays]));
  for (const row of incomingRows) {
    const lead = leadByVariant.get(row.variantId) ?? 3;
    const arrivalDate = row.expected ?? addDays(row.orderDate, lead);
    const list = incomingByVariant.get(row.variantId) ?? [];
    list.push({
      poId: row.poId, poCode: row.poCode, qty: row.qty, arrivalDate, overdue: arrivalDate < today,
      estimatedArrival: row.expected === null, partlyReceived: row.partly === true,
      orderedQty: row.orderedQty, receivedQty: row.receivedQty, orderDate: row.orderDate, supplierName: row.supplierName,
      receipts: row.receipts ?? [],
    });
    incomingByVariant.set(row.variantId, list);
  }

  const onHandById = new Map(onHandRows.map((row) => [row.variantId, row.onHand]));
  const changesById = new Map<string, number[]>();
  const ledgerSalesById = new Map<string, number[]>();
  const ledgerTotalsById = new Map(ledgerTotals.map((row) => [row.variantId, row]));
  for (const row of ledgerDays) {
    const series = changesById.get(row.variantId) ?? new Array<number>(FORECAST_HISTORY_DAYS + 1).fill(0);
    const sold = ledgerSalesById.get(row.variantId) ?? new Array<number>(FORECAST_HISTORY_DAYS + 1).fill(0);
    const index = daysBetween(longFrom, row.day);
    // The extra last slot holds today's movements, which must be undone to get yesterday's closing stock.
    if (index >= 0 && index <= FORECAST_HISTORY_DAYS) {
      series[index] += row.change;
      sold[index] += row.sold;
    }
    changesById.set(row.variantId, series);
    ledgerSalesById.set(row.variantId, sold);
  }

  const stockById = new Map(stocks.map((row) => [row.variantId, row]));
  const lastSaleById = new Map(lastSales.map((row) => [row.variantId, row.lastSale]));

  // What happens to each lot at its handling mark: its mark, its return terms and how much of it is off the shelf.
  const handling = await loadLotHandling(businessId, lots.map((lot) => ({
    id: lot.lotItemId, variantId: lot.variantId, expirationDate: new Date(`${lot.expirationDate}T00:00:00.000Z`),
    status: lot.status, quarantineQty: lot.quarantineQty, quarantineDefectiveQty: lot.quarantineDefectiveQty, onHand: lot.onHand, damaged: lot.damaged,
  })), { today });
  const lotsById = new Map<string, LotSnapshot[]>();
  for (const lot of lots) {
    const list = lotsById.get(lot.variantId) ?? [];
    list.push({
      lotItemId: lot.lotItemId,
      lotNumber: lot.lotNumber,
      expirationDate: lot.expirationDate,
      quantity: lot.qty,
      alertDaysBefore: lot.alertDaysBefore ?? 30,
      status: lot.status,
      ...returnOf(handling.get(lot.lotItemId)),
      handling: handling.get(lot.lotItemId),
    });
    lotsById.set(lot.variantId, list);
  }

  const salesById = new Map<string, number[]>();
  const grossSalesById = new Map<string, number[]>();
  const discountById = new Map<string, number[]>();
  const regularPriceById = new Map<string, Array<number | null>>();
  for (const row of sales) {
    const series = salesById.get(row.variantId) ?? new Array<number>(FORECAST_HISTORY_DAYS).fill(0);
    const gross = grossSalesById.get(row.variantId) ?? new Array<number>(FORECAST_HISTORY_DAYS).fill(0);
    const discount = discountById.get(row.variantId) ?? new Array<number>(FORECAST_HISTORY_DAYS).fill(0);
    const price = regularPriceById.get(row.variantId) ?? new Array<number | null>(FORECAST_HISTORY_DAYS).fill(null);
    const index = daysBetween(longFrom, row.day);
    if (index >= 0 && index < FORECAST_HISTORY_DAYS) {
      series[index] += row.units;
      gross[index] += row.grossUnits;
      discount[index] = row.grossAmount > 0 ? Math.min(MAX_FORECAST_DISCOUNT, Math.max(0, row.discountAmount / row.grossAmount)) : 0;
      // Gross sales are quantity × list price, before any discount: their mean per unit is the day's list price.
      price[index] = row.grossUnits > 0 && row.grossAmount > 0 ? row.grossAmount / row.grossUnits : null;
    }
    salesById.set(row.variantId, series);
    grossSalesById.set(row.variantId, gross);
    discountById.set(row.variantId, discount);
    regularPriceById.set(row.variantId, price);
  }

  const expiryOverrides = await loadExpiryOverrides(businessId, ids ?? undefined);
  const importanceById = classifyImportance(profitRows);
  return {
    asOf,
    today,
    variants: variants.map((row): VariantSnapshot => {
      const dailySales = (salesById.get(row.id) ?? new Array<number>(FORECAST_HISTORY_DAYS).fill(0)).slice(tail);
      const ageDays = Math.max(0, row.ageDays ?? 365);
      const sold30 = sumLast(dailySales, 30);
      const lastSale = lastSaleById.get(row.id);
      const stock = stockById.get(row.id);
      const changes = changesById.get(row.id) ?? new Array<number>(FORECAST_HISTORY_DAYS + 1).fill(0);
      // Walked back from today's stock, so the rules' last 60 days come out the same as from a 60-day ledger.
      const stockoutDays = computeStockoutDays(onHandById.get(row.id) ?? 0, changes).slice(tail, FORECAST_HISTORY_DAYS);
      const grossDailySales = grossSalesById.get(row.id) ?? new Array<number>(FORECAST_HISTORY_DAYS).fill(0);
      const totals = ledgerTotalsById.get(row.id);
      const forecastStockoutDays = verifiedStockoutDays(
        onHandById.get(row.id) ?? 0, changes,
        ledgerSalesById.get(row.id) ?? new Array<number>(FORECAST_HISTORY_DAYS + 1).fill(0),
        grossDailySales, totals?.total ?? 0, totals?.undated ? 0 : totals?.count ?? 0,
        totals?.firstDay ? Math.max(0, daysBetween(longFrom, totals.firstDay)) : 0,
      ).slice(0, FORECAST_HISTORY_DAYS);
      const recentStockout = stockoutDays.slice(-30).some(Boolean);
      return {
        variantId: row.id,
        sku: row.sku,
        name: row.name,
        category: row.category,
        categoryPath: row.categoryPath ?? (row.category ? [row.category] : []),
        costPrice: row.costPrice,
        leadTimeDays: row.leadTimeDays,
        safetyStockQty: row.safetyStockQty,
        stockAvailable: stock?.qty ?? 0,
        ageDays,
        dailySales,
        grossDailySales,
        sold7: sumLast(dailySales, 7),
        sold14: sumLast(dailySales, 14),
        sold30,
        sold60: sumLast(dailySales, 60),
        avgDaily30: uncensoredAverage(dailySales, stockoutDays, 30, ageDays),
        stockoutDays,
        forecastStockoutDays,
        daysSinceLastSale: lastSale ? daysBetween(lastSale, today) : null,
        possibleStockoutBias: recentStockout || (stock?.recentStockout ?? false),
        lots: (lotsById.get(row.id) ?? []).sort((a, b) => a.expirationDate.localeCompare(b.expirationDate)),
        expiryOverride: expiryOverrides.get(row.id),
        importance: ageDays >= IMPORTANCE_MIN_AGE_DAYS ? importanceById.get(row.id) ?? "B" : "B",
        basePrice: row.basePrice,
        productTemplateId: row.templateId,
        categoryId: row.categoryId,
        historyDiscount: discountById.get(row.id) ?? new Array<number>(FORECAST_HISTORY_DAYS).fill(0),
        historyRegularPrice: regularPriceById.get(row.id) ?? new Array<number | null>(FORECAST_HISTORY_DAYS).fill(null),
        incoming: (incomingByVariant.get(row.id) ?? []).sort((a, b) => a.arrivalDate.localeCompare(b.arrivalDate)),
        supply: resolveSupply(
          row,
          suppliersByVariant.get(row.id) ?? [],
          historyByVariant.get(row.id) ?? new Map(),
          mostReceipts(historyByVariant.get(row.id)),
        ),
      };
    }),
  };
}

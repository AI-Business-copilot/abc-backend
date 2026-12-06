import { Prisma } from "@prisma/client";

import { vietnamToday } from "../../shared/dates/date-range";
import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { businessDataService } from "./business-data.service";
import { movementComponents } from "./business-movement.service";
import { loadPerformanceSnapshot, performanceRanges } from "./product-performance.service";
import { buildTrend } from "./sales-trend";
import { loadLotImpact } from "./lot-impact";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPTIONS = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 120_000 };

function checkedRanges(query: Record<string, unknown>) {
  const ranges = performanceRanges(query.from, query.to);
  if (ranges.current.to > vietnamToday()) throw new HttpError(400, "The period cannot end in the future.");
  return ranges;
}

/**
 * Everything the "Kết quả bán hàng" page needs from one consistent snapshot:
 * totals and products of both periods, what moved revenue and profit, and the day-by-day trend.
 */
export async function getSalesResults(businessId: string, query: Record<string, unknown>) {
  const ranges = checkedRanges(query);
  const today = vietnamToday();
  return prisma.$transaction(async (tx) => {
    const [snapshot, lotImpact] = await Promise.all([
      loadPerformanceSnapshot(tx, businessId, ranges),
      // Kept apart from the sales figures: the loss of destroyed goods, and the lots that explain a drop in sales.
      loadLotImpact(tx, businessId, ranges),
    ]);
    return {
      ranges,
      asOf: snapshot.asOf,
      today,
      totals: snapshot.result.totals,
      warnings: snapshot.warnings,
      hasSyntheticSku: snapshot.hasSyntheticSku,
      components: movementComponents(snapshot.result.totals),
      items: snapshot.result.products,
      trend: buildTrend(snapshot.source.rows, ranges, today),
      lotImpact,
    };
  }, OPTIONS);
}

/** Day-by-day trend of a single product (all of its SKUs), loaded when its details are opened. */
export async function getSalesTrend(businessId: string, query: Record<string, unknown>) {
  const ranges = checkedRanges(query);
  const productId = query.productId;
  if (typeof productId !== "string" || !UUID.test(productId)) throw new HttpError(400, "Invalid productId.");
  const today = vietnamToday();
  return prisma.$transaction(async (tx) => {
    const variants = await tx.productVariant.findMany({ where: { businessId, templateId: productId }, select: { id: true } });
    if (!variants.length) throw new HttpError(404, "Product not found.");
    const ids = new Set(variants.map((variant) => variant.id));
    const source = await businessDataService.readPosSource(tx, businessId, ranges.previous.from, ranges.current.to);
    return { ranges, today, trend: buildTrend(source.rows.filter((row) => ids.has(row.variantId)), ranges, today) };
  }, OPTIONS);
}

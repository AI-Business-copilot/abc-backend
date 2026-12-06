import type { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { catalogReturnTerms } from "./return-terms";

export type LotReturnTerms = {
  /** Where the lot came from: the latest received receipt that holds it. Null for opening stock. */
  supplier: { id: string; name: string; isActive: boolean } | null;
  receipt: { id: string; code: string; itemId: string; receivedAt: Date | null } | null;
  /** True: the supplier takes it back; false: it does not; null: nobody stated it (treated as no). */
  returnable: boolean | null;
  refundPct: number | null;
  /** RECEIPT: the terms recorded on the receipt line. CATALOG: the line has none (received before terms were kept), so the supplier's current catalog terms apply. NONE: nothing known. */
  source: "RECEIPT" | "CATALOG" | "NONE";
};

/**
 * The near-expiry return terms of one lot. A lot can be received over several receipts; the latest one decides, as
 * it does for the return slip (`vendorReturnsService.lotSource`).
 */
export async function lotReturnTerms(businessId: string, lotItemId: string, db: Prisma.TransactionClient = prisma): Promise<LotReturnTerms> {
  const line = await db.purchaseReceiptItem.findFirst({
    where: { lotItemId, receipt: { businessId, status: "RECEIVED" } },
    orderBy: [{ receipt: { receivedAt: "desc" } }, { id: "desc" }],
    select: {
      id: true, variantId: true, nearExpiryReturnable: true, nearExpiryRefundPct: true,
      receipt: { select: { id: true, receiptCode: true, receivedAt: true, supplier: { select: { id: true, name: true, isActive: true } } } },
    },
  });
  if (!line) return { supplier: null, receipt: null, returnable: null, refundPct: null, source: "NONE" };
  const where = { supplier: line.receipt.supplier, receipt: { id: line.receipt.id, code: line.receipt.receiptCode, itemId: line.id, receivedAt: line.receipt.receivedAt } };
  if (line.nearExpiryReturnable !== null && line.nearExpiryReturnable !== undefined) {
    return { ...where, returnable: line.nearExpiryReturnable, refundPct: line.nearExpiryReturnable && line.nearExpiryRefundPct != null ? Number(line.nearExpiryRefundPct) : null, source: "RECEIPT" };
  }
  const catalog = (await catalogReturnTerms(db, businessId, line.receipt.supplier.id, [line.variantId])).get(line.variantId);
  if (catalog && catalog.nearExpiryReturnable !== null) {
    return { ...where, returnable: catalog.nearExpiryReturnable, refundPct: catalog.nearExpiryRefundPct === null ? null : Number(catalog.nearExpiryRefundPct), source: "CATALOG" };
  }
  return { ...where, returnable: null, refundPct: null, source: "NONE" };
}

/** The terms of a lot for the analysis, with where they come from and the receipt the owner can state them on. */
export type LotTerms = Pick<LotReturnTerms, "returnable" | "refundPct" | "source"> & { supplierName: string | null; receiptId: string | null };

/**
 * The same terms for many lots at once (the analysis reads every lot of the shop): the latest receipt line of each lot,
 * else its supplier's catalog. Lots with no receipt are left out of the map.
 */
export async function lotsReturnTerms(businessId: string, lotItemIds: string[], db: Prisma.TransactionClient = prisma): Promise<Map<string, LotTerms>> {
  const result = new Map<string, LotTerms>();
  if (!lotItemIds.length) return result;
  const lines = await db.purchaseReceiptItem.findMany({
    where: { lotItemId: { in: [...new Set(lotItemIds)] }, receipt: { businessId, status: "RECEIVED" } },
    orderBy: [{ receipt: { receivedAt: "desc" } }, { id: "desc" }],
    select: { lotItemId: true, variantId: true, nearExpiryReturnable: true, nearExpiryRefundPct: true, receipt: { select: { id: true, supplierId: true, supplier: { select: { name: true } } } } },
  });
  const latest = new Map<string, (typeof lines)[number]>();
  for (const line of lines) if (line.lotItemId && !latest.has(line.lotItemId)) latest.set(line.lotItemId, line);
  const missing = [...latest.values()].filter((line) => line.nearExpiryReturnable == null);
  const catalog = missing.length
    ? await db.supplierProduct.findMany({
      where: { businessId, OR: missing.map((line) => ({ supplierId: line.receipt.supplierId, variantId: line.variantId })) },
      select: { supplierId: true, variantId: true, nearExpiryReturnable: true, nearExpiryRefundPct: true },
    })
    : [];
  const catalogOf = new Map(catalog.map((row) => [`${row.supplierId}:${row.variantId}`, row]));
  for (const [lotItemId, line] of latest) {
    const fromCatalog = line.nearExpiryReturnable == null ? catalogOf.get(`${line.receipt.supplierId}:${line.variantId}`) : undefined;
    const own = line.nearExpiryReturnable != null ? line : fromCatalog;
    const returnable = own?.nearExpiryReturnable ?? null;
    result.set(lotItemId, {
      returnable,
      refundPct: returnable === true && own?.nearExpiryRefundPct != null ? Number(own.nearExpiryRefundPct) : null,
      source: line.nearExpiryReturnable != null ? "RECEIPT" : returnable !== null ? "CATALOG" : "NONE",
      supplierName: line.receipt.supplier?.name ?? null,
      receiptId: line.receipt.id,
    });
  }
  return result;
}

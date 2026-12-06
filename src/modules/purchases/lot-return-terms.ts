import type { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { appliedPolicies } from "./return-policy";
import { termsFromPolicy } from "./return-terms";

/**
 * The near-expiry return terms of one lot. A lot can be received over several receipts; the latest one decides, as it
 * does for the return slip (`vendorReturnsService.lotSource`).
 */
export type LotReturnTerms = {
  /**
   * Where the lot came from: the latest received receipt that holds it. A lot with no receipt (opening stock, imported
   * data) takes the SKU's supplier from the catalog: the preferred one, else the only one. Null when neither is known.
   */
  supplier: { id: string; name: string; isActive: boolean } | null;
  /** RECEIPT: the supplier on the lot's receipt; CATALOG: the SKU's supplier in the catalog, for a lot with no receipt. */
  supplierFrom: "RECEIPT" | "CATALOG" | null;
  receipt: { id: string; code: string; itemId: string; receivedAt: Date | null } | null;
  /** True: the supplier takes it back; false: it does not; null: nobody stated it (treated as no). */
  returnable: boolean | null;
  refundPct: number | null;
  /** The days-left window the lot can go back in. Null on a returnable lot: no window was kept, the handling mark applies. */
  minDaysLeft: number | null;
  maxDaysLeft: number | null;
  /** The policy's minimum order the line was checked against, and what its purchase order asked for. */
  minOrderQty: number | null;
  orderedQty: number | null;
  /**
   * RECEIPT: the terms recorded on the receipt line. POLICY: the line has none (received before policies were kept), so
   * the supplier's current policy applies. NONE: nothing known.
   */
  source: "RECEIPT" | "POLICY" | "NONE";
};

const NONE: LotReturnTerms = {
  supplier: null, supplierFrom: null, receipt: null, returnable: null, refundPct: null, minDaysLeft: null, maxDaysLeft: null, minOrderQty: null, orderedQty: null, source: "NONE",
};

/** The terms of many lots at once (the analysis and the lot list read every lot of the shop). Lots with no known supplier are left out. */
export async function lotsReturnTerms(businessId: string, lotItemIds: string[], db: Prisma.TransactionClient = prisma): Promise<Map<string, LotReturnTerms>> {
  const result = new Map<string, LotReturnTerms>();
  if (!lotItemIds.length) return result;
  const lines = await db.purchaseReceiptItem.findMany({
    where: { lotItemId: { in: [...new Set(lotItemIds)] }, receipt: { businessId, status: "RECEIVED" } },
    orderBy: [{ receipt: { receivedAt: "desc" } }, { id: "desc" }],
    select: {
      id: true, lotItemId: true, variantId: true,
      nearExpiryReturnable: true, nearExpiryRefundPct: true, nearExpiryMinDays: true, nearExpiryMaxDays: true, nearExpiryMinOrderQty: true,
      poItem: { select: { orderedQty: true } },
      receipt: { select: { id: true, receiptCode: true, receivedAt: true, supplier: { select: { id: true, name: true, isActive: true } } } },
    },
  });
  const latest = new Map<string, (typeof lines)[number]>();
  for (const line of lines) if (line.lotItemId && !latest.has(line.lotItemId)) latest.set(line.lotItemId, line);
  const missing = [...latest.values()].filter((line) => line.nearExpiryReturnable == null);
  const policies = await appliedPolicies(db, businessId, missing.map((line) => ({ supplierId: line.receipt.supplier.id, variantId: line.variantId })));

  for (const [lotItemId, line] of latest) {
    const where = {
      supplier: line.receipt.supplier,
      supplierFrom: "RECEIPT" as const,
      receipt: { id: line.receipt.id, code: line.receipt.receiptCode, itemId: line.id, receivedAt: line.receipt.receivedAt },
      orderedQty: line.poItem?.orderedQty ?? null,
    };
    const own = line.nearExpiryReturnable != null;
    const terms = own
      ? {
        nearExpiryReturnable: line.nearExpiryReturnable, nearExpiryRefundPct: line.nearExpiryRefundPct,
        nearExpiryMinDays: line.nearExpiryMinDays, nearExpiryMaxDays: line.nearExpiryMaxDays, nearExpiryMinOrderQty: line.nearExpiryMinOrderQty,
      }
      : termsFromPolicy(policies.get(`${line.receipt.supplier.id}:${line.variantId}`), where.orderedQty);
    const returnable = terms.nearExpiryReturnable;
    result.set(lotItemId, {
      ...where,
      returnable,
      refundPct: returnable === true && terms.nearExpiryRefundPct != null ? Number(terms.nearExpiryRefundPct) : null,
      minDaysLeft: returnable === true ? terms.nearExpiryMinDays : null,
      maxDaysLeft: returnable === true ? terms.nearExpiryMaxDays : null,
      minOrderQty: terms.nearExpiryMinOrderQty,
      source: own ? "RECEIPT" : returnable !== null ? "POLICY" : "NONE",
    });
  }

  // A lot no receipt holds: its SKU's supplier in the catalog, and that supplier's current policy.
  const unreceived = [...new Set(lotItemIds)].filter((id) => !latest.has(id));
  if (!unreceived.length) return result;
  const lots = await db.productLotItem.findMany({ where: { businessId, id: { in: unreceived } }, select: { id: true, variantId: true } });
  if (!lots.length) return result;
  const offers = await db.supplierProduct.findMany({
    where: { businessId, variantId: { in: [...new Set(lots.map((lot) => lot.variantId))] }, isActive: true, supplier: { isActive: true } },
    select: { variantId: true, isPreferred: true, supplier: { select: { id: true, name: true, isActive: true } } },
  });
  const supplierOf = new Map<string, { id: string; name: string; isActive: boolean }>();
  for (const variantId of new Set(offers.map((offer) => offer.variantId))) {
    const mine = offers.filter((offer) => offer.variantId === variantId);
    const chosen = mine.find((offer) => offer.isPreferred) ?? (mine.length === 1 ? mine[0] : undefined);
    if (chosen) supplierOf.set(variantId, chosen.supplier);
  }
  const catalogPolicies = await appliedPolicies(db, businessId, lots.flatMap((lot) => {
    const supplier = supplierOf.get(lot.variantId);
    return supplier ? [{ supplierId: supplier.id, variantId: lot.variantId }] : [];
  }));
  for (const lot of lots) {
    const supplier = supplierOf.get(lot.variantId);
    if (!supplier) continue;
    // No purchase order is known, so the minimum order cannot be checked.
    const terms = termsFromPolicy(catalogPolicies.get(`${supplier.id}:${lot.variantId}`), null);
    const returnable = terms.nearExpiryReturnable;
    result.set(lot.id, {
      supplier, supplierFrom: "CATALOG", receipt: null, orderedQty: null,
      returnable,
      refundPct: returnable === true && terms.nearExpiryRefundPct != null ? Number(terms.nearExpiryRefundPct) : null,
      minDaysLeft: returnable === true ? terms.nearExpiryMinDays : null,
      maxDaysLeft: returnable === true ? terms.nearExpiryMaxDays : null,
      minOrderQty: terms.nearExpiryMinOrderQty,
      source: returnable !== null ? "POLICY" : "NONE",
    });
  }
  return result;
}

/** The terms of one lot; a lot with no receipt and no catalog supplier has none. */
export async function lotReturnTerms(businessId: string, lotItemId: string, db: Prisma.TransactionClient = prisma): Promise<LotReturnTerms> {
  return (await lotsReturnTerms(businessId, [lotItemId], db)).get(lotItemId) ?? NONE;
}

export const NO_RETURN_TERMS = NONE;

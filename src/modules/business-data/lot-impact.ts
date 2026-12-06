import { Prisma } from "@prisma/client";

import { lotsHandling } from "../inventory/services/lot-handling";

/**
 * What the handling of stock cost the shop in a period, and how near-expiry lots touched its sales, for the sales
 * analysis. It is kept apart from the sales figures (orders and customer returns), which it never changes:
 *
 * - destroyed goods: only approved scrap orders count, on the day they were approved, at their cost less what was
 *   compensated. Quarantined goods that are not destroyed yet are not a loss yet.
 * - goods returned to the supplier: every return slip that is not cancelled, on the day it was made, with both sides:
 *   what the goods cost and what the supplier refunds (taken off what the shop owes it). The difference is what the shop
 *   loses on them. Slips made before the cost was stored are estimated from the lot's receipt or the SKU's cost.
 * - per product, the lots that explain a drop in sales: a lot that reached its handling mark (or expired) and so stopped
 *   selling, and what was returned, quarantined and destroyed of it in the period, with what can still go back now.
 */

type Range = { from: string; to: string };
type Ranges = { current: Range; previous: Range };

export interface PeriodLoss {
  /** Units destroyed on approved scrap orders. */
  units: number;
  /** Their cost less what was compensated, never below zero. */
  value: string;
  /** How many scrap orders. */
  orders: number;
}

export interface PeriodVendorReturn {
  /** Units returned to suppliers. */
  units: number;
  /** What those units cost the shop. */
  cost: string;
  /** What the suppliers refund for them (taken off what the shop owes). */
  refund: string;
  /** cost − refund: what the shop loses on them (negative when refunded above cost). */
  loss: string;
  /** How many return slips. */
  slips: number;
  /** Lines whose cost was estimated (slips made before the cost was stored). */
  estimatedLines: number;
}

export interface LotImpactNote {
  lotItemId: string;
  lotNumber: string;
  variantId: string;
  sku: string;
  expirationDate: string;
  /** The day the lot stopped selling (its handling mark) when that falls in either period; null otherwise. */
  stoppedOn: string | null;
  /** Whether the lot is expired by the end of the period. */
  expired: boolean;
  /** Returned to the supplier in the current period (cancelled slips left out), with the cost and the refund. */
  returned: { quantity: number; slips: number; cost: string; refund: string };
  /** Quarantined in the current period, and of that how many as defective. */
  quarantined: { quantity: number; defective: number };
  /** Destroyed on scrap orders approved in the current period, and the loss of it. */
  scrapped: { quantity: number; value: string };
  /** The lot as it is today: stock left, and what can still go back to the supplier and until when. */
  now: { stock: number; returnable: number; deadline: string | null } | null;
}

export interface ProductLotImpact {
  productId: string;
  productName: string;
  loss: { current: PeriodLoss; previous: PeriodLoss };
  vendorReturn: { current: PeriodVendorReturn; previous: PeriodVendorReturn };
  lots: LotImpactNote[];
}

export interface LotImpact {
  loss: { current: PeriodLoss; previous: PeriodLoss };
  vendorReturn: { current: PeriodVendorReturn; previous: PeriodVendorReturn };
  products: ProductLotImpact[];
}

const OFFSET = "+07:00";
const start = (day: string) => new Date(`${day}T00:00:00.000${OFFSET}`);
const after = (day: string) => new Date(start(day).getTime() + 86_400_000);
/** The shop's calendar day of a moment (Vietnam time). */
export const shopDay = (value: Date) => new Date(value.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
const within = (day: string, range: Range) => day >= range.from && day <= range.to;
const periodOf = (day: string, ranges: Ranges) => (within(day, ranges.current) ? "current" : within(day, ranges.previous) ? "previous" : null);
const ZERO = () => new Prisma.Decimal(0);

type LossSum = { units: number; value: Prisma.Decimal; orders: number };
type ReturnSum = { units: number; cost: Prisma.Decimal; refund: Prisma.Decimal; slips: Set<string>; estimatedLines: number };
const emptyLoss = (): LossSum => ({ units: 0, value: ZERO(), orders: 0 });
const emptyReturn = (): ReturnSum => ({ units: 0, cost: ZERO(), refund: ZERO(), slips: new Set(), estimatedLines: 0 });
const presentLoss = (loss: LossSum): PeriodLoss => ({ units: loss.units, value: loss.value.toFixed(2), orders: loss.orders });
const presentReturn = (sum: ReturnSum): PeriodVendorReturn => ({
  units: sum.units, cost: sum.cost.toFixed(2), refund: sum.refund.toFixed(2), loss: sum.cost.minus(sum.refund).toFixed(2),
  slips: sum.slips.size, estimatedLines: sum.estimatedLines,
});

/** The loss of one scrap order: its cost (stored at approval, or quantity × unit cost) less what was compensated. */
export function scrapLoss(order: { scrapQty: number; unitCost: Prisma.Decimal.Value; totalLossValue: Prisma.Decimal.Value | null; compensatedAmount: Prisma.Decimal.Value | null }) {
  const total = order.totalLossValue !== null ? new Prisma.Decimal(order.totalLossValue) : new Prisma.Decimal(order.unitCost).mul(order.scrapQty);
  const net = total.minus(order.compensatedAmount ?? 0);
  return net.isNegative() ? ZERO() : net;
}

/** How far ahead of the period's end a lot's expiry can be and still have reached its mark: the longest mark there is. */
const MAX_MARK_DAYS = 3650;

export async function loadLotImpact(tx: Prisma.TransactionClient, businessId: string, ranges: Ranges): Promise<LotImpact> {
  const windowStart = start(ranges.previous.from);
  const currentStart = start(ranges.current.from);
  const windowEnd = after(ranges.current.to);
  const latestExpiry = new Date(windowEnd.getTime() + MAX_MARK_DAYS * 86_400_000);

  const [scraps, returnLines, quarantines, candidates] = await Promise.all([
    tx.scrapOrder.findMany({
      where: { businessId, status: "COMPLETED", approvedAt: { gte: windowStart, lt: windowEnd } },
      select: { id: true, variantId: true, lotItemId: true, scrapQty: true, unitCost: true, totalLossValue: true, compensatedAmount: true, approvedAt: true },
    }),
    tx.vendorReturnItem.findMany({
      where: { return: { businessId, status: { not: "CANCELLED" }, createdAt: { gte: windowStart, lt: windowEnd } } },
      select: { lotItemId: true, returnId: true, variantId: true, returnQty: true, returnUnitPrice: true, unitCost: true, return: { select: { createdAt: true } } },
    }),
    tx.lotQuarantineEvent.findMany({
      where: { businessId, createdAt: { gte: currentStart, lt: windowEnd } },
      select: { lotItemId: true, quantity: true, reason: true },
    }),
    // Lots that may have stopped selling in the window: not destroyed, still holding goods, expiring soon enough.
    tx.productLotItem.findMany({
      where: {
        businessId, status: { not: "SCRAPPED" }, expirationDate: { lt: latestExpiry },
        inventoryBalances: { some: { OR: [{ quantityOnHand: { gt: 0 } }, { damagedQuantity: { gt: 0 } }] } },
      },
      select: { id: true },
    }),
  ]);

  const lotIds = [...new Set([
    ...scraps.flatMap((order) => (order.lotItemId ? [order.lotItemId] : [])),
    ...returnLines.flatMap((line) => (line.lotItemId ? [line.lotItemId] : [])),
    ...quarantines.map((event) => event.lotItemId),
    ...candidates.map((lot) => lot.id),
  ])];
  // Older return lines carry no cost: their lot's receipt cost stands in for it.
  const uncostedLots = [...new Set(returnLines.flatMap((line) => (line.unitCost === null && line.lotItemId ? [line.lotItemId] : [])))];

  const [lots, handling, receiptCosts] = await Promise.all([
    lotIds.length
      ? tx.productLotItem.findMany({
        where: { businessId, id: { in: lotIds } },
        select: { id: true, variantId: true, expirationDate: true, lot: { select: { lotNumber: true } } },
      })
      : Promise.resolve([]),
    lotsHandling(businessId, lotIds, tx),
    uncostedLots.length
      ? tx.purchaseReceiptItem.findMany({
        where: { lotItemId: { in: uncostedLots }, receipt: { businessId, status: "RECEIVED" } },
        orderBy: { receipt: { receivedAt: "desc" } },
        select: { lotItemId: true, actualCost: true },
      })
      : Promise.resolve([]),
  ]);
  const receiptCost = new Map<string, Prisma.Decimal>();
  for (const line of receiptCosts) if (line.lotItemId && !receiptCost.has(line.lotItemId)) receiptCost.set(line.lotItemId, new Prisma.Decimal(line.actualCost));

  const variantIds = new Set<string>([...scraps.map((order) => order.variantId), ...returnLines.map((line) => line.variantId), ...lots.map((lot) => lot.variantId)]);
  const variants = variantIds.size
    ? await tx.productVariant.findMany({
      where: { businessId, id: { in: [...variantIds] } },
      select: { id: true, sku: true, costPrice: true, templateId: true, template: { select: { name: true } } },
    })
    : [];
  const variantOf = new Map(variants.map((variant) => [variant.id, variant]));
  const names = new Map<string, string>();
  const nameOf = (variantId: string) => {
    const variant = variantOf.get(variantId);
    if (variant) names.set(variant.templateId, variant.template?.name ?? variant.sku);
    return variant?.templateId ?? null;
  };

  type ProductSums = { loss: { current: LossSum; previous: LossSum }; vendor: { current: ReturnSum; previous: ReturnSum } };
  const byProduct = new Map<string, ProductSums>();
  const sumsOf = (productId: string) => {
    let row = byProduct.get(productId);
    if (!row) {
      row = { loss: { current: emptyLoss(), previous: emptyLoss() }, vendor: { current: emptyReturn(), previous: emptyReturn() } };
      byProduct.set(productId, row);
    }
    return row;
  };

  // Destroyed goods of both periods, overall and per product.
  const loss = { current: emptyLoss(), previous: emptyLoss() };
  const scrappedByLot = new Map<string, { quantity: number; value: Prisma.Decimal }>();
  for (const order of scraps) {
    if (!order.approvedAt) continue;
    const period = periodOf(shopDay(order.approvedAt), ranges);
    if (!period) continue;
    const value = scrapLoss(order);
    const productId = nameOf(order.variantId);
    for (const bucket of [loss[period], productId ? sumsOf(productId).loss[period] : null]) {
      if (!bucket) continue;
      bucket.units += order.scrapQty;
      bucket.value = bucket.value.plus(value);
      bucket.orders += 1;
    }
    if (period === "current" && order.lotItemId) {
      const row = scrappedByLot.get(order.lotItemId) ?? { quantity: 0, value: ZERO() };
      row.quantity += order.scrapQty;
      row.value = row.value.plus(value);
      scrappedByLot.set(order.lotItemId, row);
    }
  }

  // Goods returned to suppliers in both periods: their cost and the refund, overall and per product.
  const vendor = { current: emptyReturn(), previous: emptyReturn() };
  const returnedByLot = new Map<string, { quantity: number; slips: Set<string>; cost: Prisma.Decimal; refund: Prisma.Decimal }>();
  for (const line of returnLines) {
    if (!line.return.createdAt) continue;
    const period = periodOf(shopDay(line.return.createdAt), ranges);
    if (!period) continue;
    const estimated = line.unitCost === null;
    const unitCost = line.unitCost !== null
      ? new Prisma.Decimal(line.unitCost)
      : (line.lotItemId ? receiptCost.get(line.lotItemId) : undefined) ?? new Prisma.Decimal(variantOf.get(line.variantId)?.costPrice ?? 0);
    const cost = unitCost.mul(line.returnQty);
    const refund = new Prisma.Decimal(line.returnUnitPrice).mul(line.returnQty);
    const productId = nameOf(line.variantId);
    for (const bucket of [vendor[period], productId ? sumsOf(productId).vendor[period] : null]) {
      if (!bucket) continue;
      bucket.units += line.returnQty;
      bucket.cost = bucket.cost.plus(cost);
      bucket.refund = bucket.refund.plus(refund);
      bucket.slips.add(line.returnId);
      if (estimated) bucket.estimatedLines += 1;
    }
    if (period === "current" && line.lotItemId) {
      const row = returnedByLot.get(line.lotItemId) ?? { quantity: 0, slips: new Set<string>(), cost: ZERO(), refund: ZERO() };
      row.quantity += line.returnQty;
      row.slips.add(line.returnId);
      row.cost = row.cost.plus(cost);
      row.refund = row.refund.plus(refund);
      returnedByLot.set(line.lotItemId, row);
    }
  }

  const quarantinedByLot = new Map<string, { quantity: number; defective: number }>();
  for (const event of quarantines) {
    const row = quarantinedByLot.get(event.lotItemId) ?? { quantity: 0, defective: 0 };
    row.quantity += event.quantity;
    if (event.reason === "DEFECTIVE") row.defective += event.quantity;
    quarantinedByLot.set(event.lotItemId, row);
  }

  // A note for each lot that stopped selling in the window or was handled in the current period.
  const notes = new Map<string, LotImpactNote[]>();
  for (const lot of lots) {
    const productId = nameOf(lot.variantId);
    const variant = variantOf.get(lot.variantId);
    if (!productId || !variant) continue;
    const lotHandling = handling.get(lot.id);
    const expirationDate = lot.expirationDate.toISOString().slice(0, 10);
    const stopDay = lotHandling ? (lotHandling.markDate < expirationDate ? lotHandling.markDate : expirationDate) : null;
    const stoppedOn = stopDay && stopDay >= ranges.previous.from && stopDay <= ranges.current.to ? stopDay : null;
    const returned = returnedByLot.get(lot.id);
    const quarantined = quarantinedByLot.get(lot.id);
    const scrapped = scrappedByLot.get(lot.id);
    if (!stoppedOn && !returned && !quarantined && !scrapped) continue;
    const list = notes.get(productId) ?? [];
    list.push({
      lotItemId: lot.id,
      lotNumber: lot.lot.lotNumber,
      variantId: lot.variantId,
      sku: variant.sku,
      expirationDate,
      stoppedOn,
      expired: expirationDate <= ranges.current.to,
      returned: {
        quantity: returned?.quantity ?? 0, slips: returned?.slips.size ?? 0,
        cost: (returned?.cost ?? ZERO()).toFixed(2), refund: (returned?.refund ?? ZERO()).toFixed(2),
      },
      quarantined: quarantined ?? { quantity: 0, defective: 0 },
      scrapped: { quantity: scrapped?.quantity ?? 0, value: (scrapped?.value ?? ZERO()).toFixed(2) },
      now: lotHandling
        ? {
          stock: lotHandling.stock,
          returnable: lotHandling.stage !== "EXPIRED" && lotHandling.return.status === "ELIGIBLE" ? lotHandling.return.returnableQty : 0,
          deadline: lotHandling.return.status === "ELIGIBLE" ? lotHandling.return.deadline : null,
        }
        : null,
    });
    notes.set(productId, list);
  }

  const products = [...new Set([...notes.keys(), ...byProduct.keys()])].map((productId) => {
    const sums = byProduct.get(productId);
    return {
      productId,
      productName: names.get(productId) ?? "",
      loss: { current: presentLoss(sums?.loss.current ?? emptyLoss()), previous: presentLoss(sums?.loss.previous ?? emptyLoss()) },
      vendorReturn: { current: presentReturn(sums?.vendor.current ?? emptyReturn()), previous: presentReturn(sums?.vendor.previous ?? emptyReturn()) },
      lots: (notes.get(productId) ?? []).sort((a, b) => (a.stoppedOn ?? a.expirationDate).localeCompare(b.stoppedOn ?? b.expirationDate) || a.lotNumber.localeCompare(b.lotNumber)),
    };
  });
  const weight = (product: ProductLotImpact) => Number(product.loss.current.value) + Number(product.vendorReturn.current.loss);
  products.sort((a, b) => weight(b) - weight(a) || a.productName.localeCompare(b.productName, "vi"));

  return {
    loss: { current: presentLoss(loss.current), previous: presentLoss(loss.previous) },
    vendorReturn: { current: presentReturn(vendor.current), previous: presentReturn(vendor.previous) },
    products,
  };
}

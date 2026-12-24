import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { filters, pagination, text, uuid, type PurchaseQuery } from "./purchases.query";
import { purchaseAmount, purchaseToday } from "./purchases.input";
import { requirePurchasePolicySchema } from "./purchase-policy-schema";

import { prepareReorder, REORDER_STATUSES } from "./purchases-reorder-review";

// Rolling calendar months, clamped at month end; orderDate is a business date.
function reorderRange(period: string) {
  const end = new Date(`${purchaseToday()}T00:00:00.000Z`);
  const start = new Date(end);
  if (period === "week") start.setUTCDate(start.getUTCDate() - 6);
  else {
    const periods: Record<string, number> = { month: 1, quarter: 3, half_year: 6, year: 12 };
    const months = Object.prototype.hasOwnProperty.call(periods, period) ? periods[period] : undefined;
    if (!months) throw new HttpError(400, "Khoảng thời gian đặt lại không hợp lệ.");
    const day = start.getUTCDate();
    start.setUTCDate(1);
    start.setUTCMonth(start.getUTCMonth() - months);
    const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
    start.setUTCDate(Math.min(day, lastDay));
  }
  return { gte: start, lt: new Date(end.getTime() + 86_400_000) };
}

export class PurchasesReorderService {
  async candidates(businessId: string, query: PurchaseQuery) {
    const f = filters(query, []);
    const period = text(query.period, "period") ?? "month";
    const range = reorderRange(period);
    const where: Prisma.PurchaseOrderWhereInput = {
      businessId, status: { in: REORDER_STATUSES }, supplierId: f.supplierId,
      supplier: { businessId, isActive: true }, orderDate: range,
      ...(f.search ? { OR: [
        { poCode: { contains: f.search, mode: "insensitive" } },
        { supplier: { name: { contains: f.search, mode: "insensitive" } } },
        { purchaseOrderItems: { some: { variant: { sku: { contains: f.search, mode: "insensitive" } } } } },
      ] } : {}),
    };
    return prisma.$transaction(async tx => {
      const rows = await tx.purchaseOrder.findMany({
        where, skip: f.skip, take: f.pageSize,
        orderBy: [{ orderDate: "desc" }, { createdAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
        select: {
          id: true, poCode: true, orderDate: true, status: true,
          supplier: { select: { id: true, name: true } },
          purchaseOrderItems: { select: {
            orderedQty: true, receivedQty: true, unitPrice: true, purchaseQty: true, purchasePrice: true, extraQty: true, extraPrice: true,
          } },
        },
      });
      return {
        period, from: range.gte.toISOString().slice(0, 10), to: purchaseToday(),
        items: rows.map(({ purchaseOrderItems, ...order }) => ({
          ...order, itemCount: purchaseOrderItems.length,
          orderedQty: purchaseOrderItems.reduce((sum, item) => sum + item.orderedQty, 0),
          remainingQty: ["ORDERED", "PARTIALLY_RECEIVED"].includes(order.status) ? purchaseOrderItems.reduce((sum, item) => sum + Math.max(0, item.orderedQty - item.receivedQty), 0) : 0,
          orderedAmount: purchaseOrderItems.reduce((sum, item) => sum.plus(purchaseAmount(item, item.orderedQty, item.unitPrice)), new Prisma.Decimal(0)).toFixed(2),
        })),
        pagination: pagination(f.page, f.pageSize, await tx.purchaseOrder.count({ where })),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  // Preparing an editable form is read-only: no draft, receipt, debt or approval is copied.
  async preview(businessId: string, id: string) {
    const orderId = uuid(id, "id");
    await requirePurchasePolicySchema();
    return prisma.$transaction(tx => prepareReorder(tx, businessId, orderId), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }
}

export const purchasesReorderService = new PurchasesReorderService();

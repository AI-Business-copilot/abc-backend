import { randomUUID } from "node:crypto";
import { lockCostVariants, postInventoryCost } from "../inventory/inventory-cost";
import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { money } from "../purchases/purchases.input";
import { allocateStock } from "../sales/sales.service";

export function allocateOrderLineDongTotals(
  orderItems: Array<{
    id: string;
    subtotal: Prisma.Decimal | number | string;
    discountAmount: Prisma.Decimal | number | string | null;
  }>,
  totalNetAmount: Prisma.Decimal | number | string,
): Map<string, number> {
  const result = new Map<string, number>();
  if (orderItems.length === 0) return result;
  const targetTotalDong = Math.round(Number(totalNetAmount));

  const rows = orderItems.map((item) => {
    const net = Number(item.subtotal) - Number(item.discountAmount ?? 0);
    const floored = Math.floor(net);
    return {
      id: item.id,
      floored,
      fraction: net - floored,
    };
  });

  const sumFloored = rows.reduce((sum, r) => sum + r.floored, 0);
  let remainder = targetTotalDong - sumFloored;

  const ranked = [...rows].sort((a, b) => b.fraction - a.fraction || a.id.localeCompare(b.id));
  for (const row of ranked) {
    if (remainder > 0) {
      row.floored += 1;
      remainder -= 1;
    } else if (remainder < 0 && row.floored > 0) {
      row.floored -= 1;
      remainder += 1;
    }
    result.set(row.id, Math.max(0, row.floored));
  }
  return result;
}

export function refundVndForOrderItem(
  lineDongTotal: number,
  itemQuantity: number,
  previouslyReturnedQty: number,
  returnQty: number,
): Prisma.Decimal {
  const total = BigInt(Math.max(0, Math.round(lineDongTotal)));
  const qty = BigInt(Math.max(1, itemQuantity));
  const baseDong = total / qty;
  const extraUnits = total % qty;
  const start = BigInt(Math.max(0, previouslyReturnedQty));
  const end = start + BigInt(Math.max(0, returnQty));
  const extraReturned = (end < extraUnits ? end : extraUnits) - (start < extraUnits ? start : extraUnits);
  const amountDong = baseDong * BigInt(returnQty) + extraReturned;
  return new Prisma.Decimal(amountDong.toString());
}

export function refundAmountForOrderItem(
  orderItem: { subtotal: Prisma.Decimal; discountAmount: Prisma.Decimal | null; quantity: number },
  previouslyReturnedQty: number,
  returnQty: number,
) {
  const netLineCents = new Prisma.Decimal(orderItem.subtotal)
    .minus(orderItem.discountAmount ?? 0)
    .mul(100)
    .toDecimalPlaces(0)
    .toFixed(0);
  const netCents = BigInt(netLineCents);
  const quantity = BigInt(orderItem.quantity);
  const baseCents = netCents / quantity;
  const extraCentUnits = netCents % quantity;
  const start = BigInt(previouslyReturnedQty);
  const end = start + BigInt(returnQty);
  const extraReturned = (end < extraCentUnits ? end : extraCentUnits) - (start < extraCentUnits ? start : extraCentUnits);
  const amountCents = baseCents * BigInt(returnQty) + extraReturned;
  return new Prisma.Decimal(amountCents.toString()).div(100);
}

export interface ExchangeItemInput {
  variantId: string;
  quantity: number;
}

export interface CreateCustomerReturnItemInput {
  orderItemId?: string;
  variantId: string;
  lotId?: string | null;
  lotItemId?: string | null;
  returnQty: number;
  refundUnitPrice?: number;
  itemCondition: "RESTOCKABLE" | "DAMAGED_QUARANTINE";
  returnReason?: string;
}

export interface CreateCustomerReturnInput {
  orderCode?: string;
  originalOrderId?: string;
  shiftId?: string;
  refundMethod?: "CASH" | "BANK_TRANSFER" | "EXCHANGE_OFFSET" | "NONE";
  exchangePaymentMethod?: "CASH" | "BANK_TRANSFER";
  feeAmount?: string | number;
  isUnverifiedOrigin?: boolean;
  exchangeFromReturnId?: string;
  items: CreateCustomerReturnItemInput[];
  exchangeItems?: ExchangeItemInput[];
}

export interface CustomerReturnQuery {
  search?: string;
  page?: number;
  pageSize?: number;
  status?: string;
}

export class CustomerReturnsService {
  async listReturns(businessId: string, query: CustomerReturnQuery = {}, userRole: string = "OWNER") {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const skip = (page - 1) * pageSize;

    const where: Prisma.CustomerReturnWhereInput = {
      businessId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { returnCode: { contains: query.search, mode: "insensitive" } },
              { originalOrder: { orderCode: { contains: query.search, mode: "insensitive" } } },
              { originalOrder: { customer: { phone: { contains: query.search, mode: "insensitive" } } } },
              { originalOrder: { customer: { name: { contains: query.search, mode: "insensitive" } } } },
            ],
          }
        : {}),
    };

    const isStaff = userRole !== "OWNER";

    const [total, data] = await Promise.all([
      prisma.customerReturn.count({ where }),
      prisma.customerReturn.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { createdAt: "desc" },
        include: {
          originalOrder: {
            select: {
              id: true,
              orderCode: true,
              createdAt: true,
              totalNetAmount: true,
              customer: {
                select: { id: true, name: true, phone: true },
              },
            },
          },
          cashier: {
            select: { id: true, fullName: true, email: true },
          },
          shift: {
            select: { id: true, status: true, openedAt: true },
          },
          orders: {
            select: { id: true, orderCode: true, totalNetAmount: true },
          },
          customerReturnItems: {
            include: {
              variant: {
                include: {
                  template: {
                    select: { name: true, unitOfMeasure: true },
                  },
                },
              },
              lotItem: {
                select: {
                  id: true,
                  lotId: true,
                  expirationDate: true,
                  manufacturingDate: true,
                  lot: {
                    select: { lotNumber: true },
                  },
                },
              },
            },
          },
        },
      }),
    ]);

    const sanitizedData = data.map((r) => ({
      ...r,
      customerReturnItems: r.customerReturnItems.map((item) => ({
        ...item,
        lot: item.lotItem
          ? {
              id: item.lotItem.id,
              lotId: item.lotItem.lotId,
              lotNumber: item.lotItem.lot?.lotNumber,
              expirationDate: item.lotItem.expirationDate,
              manufacturingDate: item.lotItem.manufacturingDate,
            }
          : null,
        variant: item.variant
          ? {
              id: item.variant.id,
              sku: item.variant.sku,
              barcode: item.variant.barcode,
              name: item.variant.template?.name,
              unitOfMeasure: item.variant.template?.unitOfMeasure,
              ...(isStaff ? {} : { costPrice: Number(item.variant.costPrice) }),
            }
          : null,
      })),
    }));

    return {
      items: sanitizedData,
      data: sanitizedData,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    };
  }

  async searchOrdersForReturn(businessId: string, rawQuery: string = "") {
    const q = rawQuery.trim();
    const orders = await prisma.order.findMany({
      where: {
        businessId,
        status: "COMPLETED",
        ...(q
          ? {
              OR: [
                { orderCode: { contains: q, mode: "insensitive" } },
                { customer: { phone: { contains: q, mode: "insensitive" } } },
                { customer: { name: { contains: q, mode: "insensitive" } } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 15,
      select: {
        id: true,
        orderCode: true,
        createdAt: true,
        totalNetAmount: true,
        customer: {
          select: { id: true, name: true, phone: true },
        },
        cashier: {
          select: { id: true, fullName: true },
        },
        orderPayments: {
          select: { paymentMethod: true, amount: true },
        },
        orderItems: {
          select: {
            quantity: true,
            variant: {
              select: {
                template: { select: { name: true } },
              },
            },
          },
        },
        customerReturns: {
          where: { status: "COMPLETED" },
          select: { id: true, totalRefundAmount: true },
        },
        _count: {
          select: { orderItems: true },
        },
      },
    });

    return {
      items: orders.map((o) => {
        const names = (o.orderItems || [])
          .map((oi) => oi.variant?.template?.name)
          .filter(Boolean) as string[];
        const totalQty = (o.orderItems || []).reduce((s, oi) => s + oi.quantity, 0);
        const preview = names.slice(0, 2).join(", ");
        const suffix = names.length > 2 ? ", ..." : "";
        const itemsSummary = preview ? `${preview}${suffix} (${totalQty} SP)` : `${totalQty} SP`;
        const returnCount = o.customerReturns?.length ?? 0;
        const returnedAmount = (o.customerReturns || []).reduce(
          (s, r) => s + Number(r.totalRefundAmount || 0),
          0,
        );
        return {
          id: o.id,
          orderCode: o.orderCode,
          createdAt: o.createdAt,
          totalNetAmount: Math.round(Number(o.totalNetAmount)),
          itemCount: o._count.orderItems,
          itemsSummary,
          returnCount,
          returnedAmount: Math.round(returnedAmount),
          cashierName: o.cashier?.fullName || null,
          paymentMethods: Array.from(new Set((o.orderPayments || []).map((p) => p.paymentMethod))),
          customer: o.customer,
        };
      }),
    };
  }

  async lookupOrder(businessId: string, orderCode: string, userRole: string = "OWNER") {
    if (!orderCode?.trim()) {
      throw new HttpError(400, "Vui lòng cung cấp mã đơn hàng.");
    }

    const order = await prisma.order.findFirst({
      where: {
        businessId,
        orderCode: orderCode.trim(),
      },
      include: {
        customer: true,
        shift: true,
        orderPayments: {
          select: { id: true, paymentMethod: true, amount: true, createdAt: true },
        },
        customerReturns: {
          where: { status: "COMPLETED" },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            returnCode: true,
            createdAt: true,
            totalRefundAmount: true,
            refundMethod: true,
          },
        },
        cashier: {
          select: { id: true, fullName: true, email: true },
        },
        orderItems: {
          include: {
            variant: {
              include: {
                template: {
                  select: { name: true, unitOfMeasure: true, hasLotTracking: true },
                },
              },
            },
            lotItem: {
              include: {
                lot: true,
              },
            },
          },
        },
      },
    });

    if (!order) {
      throw new HttpError(404, `Không tìm thấy đơn hàng với mã '${orderCode}'.`);
    }

    if (order.status !== "COMPLETED") {
      throw new HttpError(400, "Chỉ được phép trả hàng cho đơn hàng đã hoàn thành (COMPLETED).");
    }

    const isStaff = userRole !== "OWNER";
    const orderItemIds = order.orderItems.map((i) => i.id);
    const returnedAggRows = orderItemIds.length
      ? await prisma.customerReturnItem.groupBy({
          by: ["orderItemId"],
          _sum: { returnQty: true },
          where: {
            orderItemId: { in: orderItemIds },
            return: {
              businessId,
              status: "COMPLETED",
            },
          },
        })
      : [];

    const returnedByItemId = new Map<string, number>();
    for (const row of returnedAggRows) {
      if (row.orderItemId) {
        returnedByItemId.set(row.orderItemId, row._sum.returnQty ?? 0);
      }
    }

    const lineDongMap = allocateOrderLineDongTotals(order.orderItems, order.totalNetAmount);

    const itemsWithReturnable = order.orderItems.map((item) => {
      const previouslyReturnedQty = returnedByItemId.get(item.id) ?? 0;
      const returnableQty = Math.max(0, item.quantity - previouslyReturnedQty);
      const lineDongTotal = lineDongMap.get(item.id) ?? Math.round(Number(item.subtotal) - Number(item.discountAmount ?? 0));
      const remainingRefundAmount =
        returnableQty > 0
          ? refundVndForOrderItem(lineDongTotal, item.quantity, previouslyReturnedQty, returnableQty).toNumber()
          : 0;
      const nextUnitRefund =
        returnableQty > 0
          ? refundVndForOrderItem(lineDongTotal, item.quantity, previouslyReturnedQty, 1).toNumber()
          : Math.round(lineDongTotal / Math.max(1, item.quantity));

      return {
        id: item.id,
        orderId: item.orderId,
        variantId: item.variantId,
        lotId: item.lotItemId,
        lotItemId: item.lotItemId,
        quantity: item.quantity,
        unitPrice: Math.round(Number(item.unitPrice)),
        ...(isStaff ? {} : { unitCost: Math.round(Number(item.unitCost)) }),
        discountAmount: Math.round(Number(item.discountAmount)),
        subtotal: Math.round(Number(item.subtotal)),
        netLineTotal: lineDongTotal,
        defaultRefundUnitPrice: nextUnitRefund,
        remainingRefundAmount,
        previouslyReturnedQty,
        returnableQty,
        variant: {
          id: item.variant.id,
          sku: item.variant.sku,
          barcode: item.variant.barcode,
          name: item.variant.template.name,
          unitOfMeasure: item.variant.template.unitOfMeasure,
          isLockedForAudit: item.variant.isLockedForAudit,
        },
        lot: item.lotItem
          ? {
              id: item.lotItem.id,
              lotId: item.lotItem.lotId,
              lotNumber: item.lotItem.lot?.lotNumber,
              manufacturingDate: item.lotItem.manufacturingDate,
              expirationDate: item.lotItem.expirationDate,
            }
          : null,
      };
    });

    return {
      order: {
        id: order.id,
        orderCode: order.orderCode,
        createdAt: order.createdAt,
        status: order.status,
        totalGrossAmount: Math.round(Number(order.totalGrossAmount)),
        discountAmount: Math.round(Number(order.discountAmount)),
        totalNetAmount: Math.round(Number(order.totalNetAmount)),
        ...(isStaff ? {} : { totalCogsAmount: Number(order.totalCogsAmount), grossProfit: Number(order.grossProfit) }),
        shiftId: order.shiftId,
        orderPayments: (order.orderPayments || []).map((p) => ({
          id: p.id,
          paymentMethod: p.paymentMethod,
          amount: Math.round(Number(p.amount)),
          createdAt: p.createdAt,
        })),
        previousReturns: (order.customerReturns || []).map((r) => ({
          id: r.id,
          returnCode: r.returnCode,
          createdAt: r.createdAt,
          totalRefundAmount: Math.round(Number(r.totalRefundAmount)),
          refundMethod: r.refundMethod,
        })),
        customer: order.customer
          ? {
              id: order.customer.id,
              name: order.customer.name,
              phone: order.customer.phone,
            }
          : null,
        cashier: order.cashier,
      },
      items: itemsWithReturnable,
    };
  }

  async createReturn(
    businessId: string,
    userId: string,
    body: CreateCustomerReturnInput,
    userRole: string = "OWNER",
  ) {
    if (!body.items || !Array.isArray(body.items) || body.items.length === 0) {
      throw new HttpError(400, "Phiếu trả hàng phải có ít nhất một sản phẩm.");
    }
    const feeAmount = body.feeAmount === undefined
      ? new Prisma.Decimal(0)
      : money(body.feeAmount, "feeAmount");

    if (body.isUnverifiedOrigin && userRole !== "OWNER") {
      throw new HttpError(403, "Chỉ Chủ cửa hàng (OWNER) mới có quyền tạo phiếu trả hàng không có hóa đơn gốc.");
    }

    let originalOrderId = body.originalOrderId;
    if (!originalOrderId && body.orderCode) {
      const foundOrder = await prisma.order.findFirst({
        where: { businessId, orderCode: body.orderCode.trim() },
        select: { id: true, status: true },
      });
      if (!foundOrder) {
        throw new HttpError(404, `Không tìm thấy hóa đơn '${body.orderCode}'.`);
      }
      originalOrderId = foundOrder.id;
    }

    if (!body.isUnverifiedOrigin && !originalOrderId) {
      throw new HttpError(400, "Vui lòng cung cấp originalOrderId hoặc orderCode.");
    }

    return await prisma.$transaction(
      async (tx) => {
        let order: any = null;
        if (originalOrderId) {
          // Row-level lock on order to serialize concurrent return requests (chống race condition)
          await tx.$queryRaw`SELECT id FROM "orders" WHERE id = ${originalOrderId}::uuid FOR UPDATE`;

          order = await tx.order.findFirst({
            where: { id: originalOrderId, businessId },
            include: { customer: true, orderItems: { include: { lotItem: { include: { lot: true } } } } },
          });

          if (!order) {
            throw new HttpError(404, "Không tìm thấy hóa đơn gốc.");
          }

          if (order.status !== "COMPLETED") {
            throw new HttpError(400, "Chỉ được phép trả hàng cho đơn hàng đã hoàn thành (COMPLETED).");
          }
        }

        // Lock check
        const variantIds = Array.from(new Set(body.items.map((i) => i.variantId)));
        const variants = await tx.productVariant.findMany({
          where: { id: { in: variantIds }, businessId },
        });
        const variantMap = new Map(variants.map((v) => [v.id, v]));

        for (const item of body.items) {
          const variant = variantMap.get(item.variantId);
          if (!variant) {
            throw new HttpError(404, `Không tìm thấy sản phẩm ${item.variantId}.`);
          }
          if (variant.isLockedForAudit) {
            throw new HttpError(409, "SKU is currently locked for stock audit (F07).");
          }
          const passedLot = item.lotItemId || item.lotId;
          if (passedLot) {
            const lotItem = await tx.productLotItem.findFirst({
              where: {
                businessId,
                OR: [
                  { id: passedLot },
                  { lotId: passedLot, variantId: item.variantId },
                ],
              },
            });
            if (lotItem?.isLockedForAudit) {
              throw new HttpError(409, "Lot is currently locked for stock audit (F07).");
            }
          }
        }

        const orderItemMap = order ? new Map(order.orderItems.map((oi: any) => [oi.id, oi])) : new Map();
        const orderLineDongMap = order
          ? allocateOrderLineDongTotals(order.orderItems, order.totalNetAmount)
          : new Map<string, number>();

        const validatedLines: Array<{
          orderItem?: any;
          variant: any;
          variantId: string;
          lotItemId: string | null;
          returnQty: number;
          refundUnitPrice: number;
          refundAmount: Prisma.Decimal;
          itemCondition: "RESTOCKABLE" | "DAMAGED_QUARANTINE";
          returnReason: string;
        }> = [];

        let totalRefundAmount = new Prisma.Decimal(0);
        const pendingReturns = new Map<string, number>();

        for (const item of body.items) {
          const returnQty = Math.trunc(Number(item.returnQty));
          if (!Number.isFinite(returnQty) || returnQty <= 0) {
            throw new HttpError(400, "Số lượng trả hàng phải lớn hơn 0.");
          }

          if (item.itemCondition !== "RESTOCKABLE" && item.itemCondition !== "DAMAGED_QUARANTINE") {
            throw new HttpError(400, "itemCondition phải là 'RESTOCKABLE' hoặc 'DAMAGED_QUARANTINE'.");
          }

          const variant = variantMap.get(item.variantId)!;

          let matchedOrderItem: any = undefined;
          let previouslyReturnedQty = 0;
          const passedLot = item.lotItemId || item.lotId;
          if (order) {
            matchedOrderItem = item.orderItemId ? orderItemMap.get(item.orderItemId) : undefined;
            if (!matchedOrderItem) {
              matchedOrderItem = order.orderItems.find(
                (oi: any) =>
                  oi.variantId === item.variantId &&
                  (!passedLot || oi.lotItemId === passedLot || oi.lotItem?.lotId === passedLot),
              );
            }

            if (!matchedOrderItem) {
              throw new HttpError(400, "Sản phẩm trả không tồn tại trong đơn hàng gốc.");
            }

            const returnedAgg = await tx.customerReturnItem.aggregate({
              _sum: { returnQty: true },
              where: {
                orderItemId: matchedOrderItem.id,
                return: { businessId, status: "COMPLETED" },
              },
            });

            previouslyReturnedQty = (returnedAgg._sum.returnQty ?? 0) + (pendingReturns.get(matchedOrderItem.id) ?? 0);
            const returnableQty = matchedOrderItem.quantity - previouslyReturnedQty;

            if (returnQty > returnableQty) {
              throw new HttpError(409, "Return quantity exceeds remaining returnable quantity on original order.");
            }
          }

          let resolvedLotItemId: string | null = null;
          if (passedLot) {
            const lotItem = await tx.productLotItem.findFirst({
              where: {
                businessId,
                OR: [
                  { id: passedLot },
                  { lotId: passedLot, variantId: item.variantId },
                ],
              },
            });
            resolvedLotItemId = lotItem ? lotItem.id : passedLot;
          } else if (matchedOrderItem?.lotItemId) {
            resolvedLotItemId = matchedOrderItem.lotItemId;
          }

          let refundAmount: Prisma.Decimal;
          if (matchedOrderItem) {
            const lineDongTotal =
              orderLineDongMap.get(matchedOrderItem.id) ??
              Math.round(Number(matchedOrderItem.subtotal) - Number(matchedOrderItem.discountAmount ?? 0));
            const maxRefund = refundVndForOrderItem(
              lineDongTotal,
              matchedOrderItem.quantity,
              previouslyReturnedQty,
              returnQty,
            );
            if (item.refundUnitPrice != null && Number.isFinite(Number(item.refundUnitPrice))) {
              const requestedUnitDong = Math.round(Number(item.refundUnitPrice));
              if (requestedUnitDong < 0) {
                throw new HttpError(400, "Đơn giá hoàn trả không được âm.");
              }
              const requestedRefund = new Prisma.Decimal(requestedUnitDong).mul(returnQty);
              const defaultUnitDong = Math.round(maxRefund.div(returnQty).toNumber());
              const isPriceAdjusted = requestedUnitDong !== defaultUnitDong && !requestedRefund.eq(maxRefund);
              if (isPriceAdjusted) {
                if (userRole !== "OWNER") {
                  throw new HttpError(403, "Chỉ Chủ cửa hàng (OWNER) mới có quyền điều chỉnh đơn giá hoàn trả.");
                }
                if (!item.returnReason?.trim()) {
                  throw new HttpError(400, "Vui lòng nhập lý do cụ thể khi điều chỉnh đơn giá hoàn trả.");
                }
                if (requestedRefund.gt(maxRefund)) {
                  throw new HttpError(400, "Số tiền hoàn không được vượt quá giá thực thu trên hóa đơn gốc.");
                }
                refundAmount = requestedRefund;
              } else {
                refundAmount = maxRefund;
              }
            } else {
              refundAmount = maxRefund;
            }
          } else {
            const unverifiedUnit = Math.round(
              item.refundUnitPrice != null && Number.isFinite(Number(item.refundUnitPrice))
                ? Number(item.refundUnitPrice)
                : Number(variant.basePrice),
            );
            if (unverifiedUnit < 0) {
              throw new HttpError(400, "Đơn giá hoàn trả không được âm.");
            }
            refundAmount = new Prisma.Decimal(unverifiedUnit).mul(returnQty);
          }
          const refundUnitPrice = Math.round(refundAmount.div(returnQty).toNumber());
          totalRefundAmount = totalRefundAmount.plus(refundAmount);
          if (matchedOrderItem) pendingReturns.set(matchedOrderItem.id, (pendingReturns.get(matchedOrderItem.id) ?? 0) + returnQty);

          validatedLines.push({
            orderItem: matchedOrderItem,
            variant,
            variantId: item.variantId,
            lotItemId: resolvedLotItemId,
            returnQty,
            refundUnitPrice,
            refundAmount,
            itemCondition: item.itemCondition,
            returnReason: item.returnReason?.trim() || "Khách trả hàng",
          });
        }

        // Cash Shift check
        const refundMethod = body.refundMethod || "CASH";
        let shiftId = body.shiftId;
        const activeShift = await tx.cashShift.findFirst({
          where: { businessId, userId, status: "OPEN" },
          orderBy: { openedAt: "desc" },
        });
        if (activeShift) {
          const lockedShift = await tx.$queryRaw<{ id: string }[]>`
            SELECT "id"
              FROM "cash_shifts"
             WHERE "id" = ${activeShift.id}::uuid
               AND "business_id" = ${businessId}::uuid
               AND "status" = 'OPEN'
             FOR UPDATE
          `;
          if (!lockedShift.length) throw new HttpError(409, "Open a cash shift owned by the current user first.");
        }

        if (refundMethod === "CASH" && totalRefundAmount.gt(0)) {
          if (!activeShift) {
            throw new HttpError(409, "Open a cash shift owned by the current user first.");
          }
          shiftId = activeShift.id;
        } else if (!shiftId) {
          shiftId = activeShift ? activeShift.id : order?.shiftId;
        }

        if (!shiftId) {
          const anyShift = await tx.cashShift.findFirst({
            where: { businessId },
            orderBy: { openedAt: "desc" },
          });
          if (anyShift) {
            shiftId = anyShift.id;
          } else {
            throw new HttpError(409, "Cần có ít nhất một ca làm việc (Cash Shift) trong cửa hàng.");
          }
        }

        // Generate returnCode
        const timestamp = Date.now().toString().slice(-6);
        const randomSuffix = Math.floor(1000 + Math.random() * 9000);
        const returnCode = `RET-${timestamp}-${randomSuffix}`;

        const customerReturn = await tx.customerReturn.create({
          data: {
            businessId,
            shiftId,
            returnCode,
            originalOrderId: order ? order.id : null,
            isUnverifiedOrigin: Boolean(body.isUnverifiedOrigin),
            cashierId: userId,
            totalRefundAmount: totalRefundAmount.toNumber(),
            feeAmount,
            refundMethod,
            status: "COMPLETED",
          },
        });

        await lockCostVariants(tx, businessId, [...validatedLines.map(line => line.variantId), ...(body.exchangeItems ?? []).map(item => item.variantId)]);
        // Deadlock prevention: sort items by variantId + lotItemId
        validatedLines.sort((a, b) =>
          (a.variantId + (a.lotItemId || "")).localeCompare(b.variantId + (b.lotItemId || "")),
        );

        for (const line of validatedLines) {
          const currentVariant = await tx.productVariant.findFirst({ where: { businessId, id: line.variantId } });
          const unitCost = line.orderItem?.unitCost ?? currentVariant!.costPrice;
          const valuation = await postInventoryCost(tx, { businessId, variantId: line.variantId, quantityChanged: line.returnQty,
            valueChanged: new Prisma.Decimal(unitCost).mul(line.returnQty), referenceDocType: "CUSTOMER_RETURN", referenceDocId: customerReturn.id, createdBy: userId });
          await tx.customerReturnItem.create({
            data: {
              returnId: customerReturn.id,
              orderItemId: line.orderItem ? line.orderItem.id : null,
              variantId: line.variantId,
              lotItemId: line.lotItemId,
              returnQty: line.returnQty,
              refundUnitPrice: line.refundUnitPrice,
              refundAmount: line.refundAmount,
              itemCondition: line.itemCondition,
              returnReason: line.returnReason,
            },
          });

          let balance = await tx.inventoryBalance.findFirst({
            where: { businessId, variantId: line.variantId, lotItemId: line.lotItemId },
          });

          if (!balance) {
            balance = await tx.inventoryBalance.create({
              data: {
                businessId,
                variantId: line.variantId,
                lotItemId: line.lotItemId,
                quantityOnHand: 0,
                damagedQuantity: 0,
              },
            });
          }

          let newOnHand = balance.quantityOnHand;

          if (line.itemCondition === "RESTOCKABLE") {
            newOnHand = balance.quantityOnHand + line.returnQty;
            const clearOutOfStock = balance.outOfStockSince && newOnHand > 0 ? null : balance.outOfStockSince;

            await tx.inventoryBalance.update({
              where: { id: balance.id },
              data: {
                quantityOnHand: newOnHand,
                outOfStockSince: clearOutOfStock,
                updatedAt: new Date(),
              },
            });
          } else if (line.itemCondition === "DAMAGED_QUARANTINE") {
            await tx.inventoryBalance.update({
              where: { id: balance.id },
              data: {
                damagedQuantity: balance.damagedQuantity + line.returnQty,
                updatedAt: new Date(),
              },
            });

            if (line.lotItemId) {
              await tx.productLotItem.update({
                where: { id: line.lotItemId },
                data: {
                  status: "QUARANTINED",
                  quarantineQty: { increment: line.returnQty },
                  quarantinedAt: new Date(),
                  quarantinedBy: userId,
                },
              });
            }
          }

          const totalCostValue = valuation.valueChanged;

          await tx.inventoryLedger.create({
            data: {
              businessId,
              variantId: line.variantId,
              lotItemId: line.lotItemId,
              transactionType: "CUSTOMER_RETURN",
              quantityChanged: line.returnQty,
              balanceAfter: newOnHand,
              unitCost,
              totalCostValue,
              referenceDocType: "CUSTOMER_RETURN",
              referenceDocId: customerReturn.id,
              createdBy: userId,
            },
          });
        }

        // Cash flow / Exchange handling
        let exchangeOrder: any = null;
        let delta = 0;

        if (body.exchangeItems && Array.isArray(body.exchangeItems) && body.exchangeItems.length > 0) {
          let exchangeOrderTotal = new Prisma.Decimal(0);
          let exchangeCogs = new Prisma.Decimal(0);
          const exchangeOrderItems: any[] = [];
          const ledgerEntries: any[] = [];

          const exchangeId = randomUUID();
          const sortedExchangeItems = [...body.exchangeItems].sort((a, b) => a.variantId.localeCompare(b.variantId));

          for (const exc of sortedExchangeItems) {
            const requestedQty = Math.trunc(Number(exc.quantity));
            if (!Number.isFinite(requestedQty) || requestedQty <= 0) {
              throw new HttpError(400, "Số lượng sản phẩm đổi phải lớn hơn 0.");
            }

            const { variant, allocations } = await allocateStock(tx, businessId, exc.variantId, requestedQty);

            for (const { balance, quantity } of allocations) {
              const valuation = await postInventoryCost(tx, { businessId, variantId: variant.id, quantityChanged: -quantity,
                referenceDocType: "ORDER", referenceDocId: exchangeId, createdBy: userId });
              const cost = valuation.valueChanged.negated();
              exchangeCogs = exchangeCogs.plus(cost);
              const lineSubtotal = variant.basePrice.mul(quantity);
              exchangeOrderTotal = exchangeOrderTotal.plus(lineSubtotal);

              const balanceAfter = balance.quantityOnHand - quantity;
              await tx.inventoryBalance.update({
                where: { id: balance.id },
                data: {
                  quantityOnHand: balanceAfter,
                  updatedAt: new Date(),
                  outOfStockSince: balanceAfter === 0 ? new Date() : null,
                },
              });

              exchangeOrderItems.push({
                variantId: variant.id,
                lotItemId: balance.lotItemId,
                quantity,
                unitPrice: variant.basePrice,
                unitCost: valuation.unitCost,
                subtotal: lineSubtotal,
              });

              ledgerEntries.push({
                businessId,
                variantId: variant.id,
                lotItemId: balance.lotItemId,
                transactionType: "POS_SALE" as const,
                quantityChanged: -quantity,
                balanceAfter,
                unitCost: valuation.unitCost,
                totalCostValue: cost.negated(),
                referenceDocType: "ORDER",
                createdBy: userId,
              });
            }
          }

          const excCode = `ORD-EXC-${Date.now().toString().slice(-6)}-${Math.floor(1000 + Math.random() * 9000)}`;
          exchangeOrder = await tx.order.create({
            data: {
              id: exchangeId,
              businessId,
              shiftId: shiftId!,
              cashierId: userId,
              customerId: order?.customerId || null,
              orderCode: excCode,
              status: "COMPLETED",
              totalGrossAmount: exchangeOrderTotal,
              totalNetAmount: exchangeOrderTotal,
              totalCogsAmount: exchangeCogs,
              grossProfit: exchangeOrderTotal.minus(exchangeCogs),
              exchangeFromReturnId: customerReturn.id,
              orderItems: { create: exchangeOrderItems },
            },
          });

          for (const entry of ledgerEntries) {
            await tx.inventoryLedger.create({
              data: {
                ...entry,
                referenceDocId: exchangeOrder.id,
              },
            });
          }

          delta = exchangeOrderTotal.toNumber() - totalRefundAmount.toNumber();

          if (delta > 0) {
            // Khách trả thêm chênh lệch khi đổi sang sản phẩm giá cao hơn
            const exchangePayMethod =
              body.exchangePaymentMethod === "BANK_TRANSFER" || refundMethod === "BANK_TRANSFER"
                ? "BANK_TRANSFER"
                : "CASH";

            if (exchangePayMethod === "CASH" && !activeShift) {
              throw new HttpError(409, "Open a cash shift owned by the current user first.");
            }

            await tx.orderPayment.create({
              data: {
                orderId: exchangeOrder.id,
                shiftId: exchangeOrder.shiftId,
                paymentMethod: exchangePayMethod,
                amount: delta,
                paymentReference: `Bù chênh lệch đổi hàng từ phiếu ${returnCode}`,
              },
            });

            if (exchangePayMethod === "CASH" && activeShift) {
              await tx.cashTransaction.create({
                data: {
                  businessId,
                  shiftId: exchangeOrder.shiftId,
                  transactionType: "IN",
                  category: "POS_SALE",
                  amount: delta,
                  refDocType: "ORDER",
                  refDocId: exchangeOrder.id,
                  recipientOrPayer: order?.customer ? order.customer.name : "Khách lẻ",
                  notes: `Thu chênh lệch đổi hàng cho hóa đơn ${excCode}`,
                  createdBy: userId,
                },
              });
            }

            await tx.customerReturn.update({
              where: { id: customerReturn.id },
              data: { refundMethod: "EXCHANGE_OFFSET" },
            });
          } else if (delta < 0) {
            // Hoàn lại khách
            const refundExcess = Math.abs(delta);
            if (refundMethod === "CASH") {
              if (!activeShift) {
                throw new HttpError(409, "Open a cash shift owned by the current user first.");
              }
              await tx.cashTransaction.create({
                data: {
                  businessId,
                  shiftId: activeShift.id,
                  transactionType: "OUT",
                  category: "CUSTOMER_REFUND",
                  amount: refundExcess,
                  refDocType: "CUSTOMER_RETURN",
                  refDocId: customerReturn.id,
                  recipientOrPayer: order?.customer ? order.customer.name : "Khách lẻ",
                  notes: `Hoàn thừa tiền đổi hàng phiếu ${returnCode}`,
                  createdBy: userId,
                },
              });
            }
          } else {
            // Đổi ngang
            await tx.customerReturn.update({
              where: { id: customerReturn.id },
              data: { refundMethod: "EXCHANGE_OFFSET" },
            });
          }
        } else {
          // Pure return
          if (refundMethod === "CASH" && totalRefundAmount.gt(0) && activeShift) {
            await tx.cashTransaction.create({
              data: {
                businessId,
                shiftId: activeShift.id,
                transactionType: "OUT",
                category: "CUSTOMER_REFUND",
                amount: totalRefundAmount,
                refDocType: "CUSTOMER_RETURN",
                refDocId: customerReturn.id,
                recipientOrPayer: order?.customer ? order.customer.name : "Khách lẻ",
                notes: `Hoàn tiền trả hàng cho hóa đơn ${order ? order.orderCode : "không hóa đơn"} (Phiếu ${returnCode})`,
                createdBy: userId,
              },
            });
          }
        }

        if (body.exchangeFromReturnId) {
          await tx.order.updateMany({
            where: { id: body.exchangeFromReturnId, businessId },
            data: { exchangeFromReturnId: customerReturn.id },
          });
        }

        return {
          ...customerReturn,
          exchangeOrder: exchangeOrder ? { id: exchangeOrder.id, orderCode: exchangeOrder.orderCode, totalNetAmount: Number(exchangeOrder.totalNetAmount), delta } : null,
        };
      },
      { maxWait: 10000, timeout: 20000 },
    );
  }

  async getReturnById(businessId: string, id: string, userRole: string = "OWNER") {
    const customerReturn = await prisma.customerReturn.findFirst({
      where: { id, businessId },
      include: {
        originalOrder: {
          include: { customer: true },
        },
        cashier: {
          select: { id: true, fullName: true, email: true },
        },
        shift: true,
        customerReturnItems: {
          include: {
            variant: {
              include: {
                template: {
                  select: { name: true, unitOfMeasure: true },
                },
              },
            },
            lotItem: {
              include: {
                lot: true,
              },
            },
            orderItem: true,
          },
        },
      },
    });

    if (!customerReturn) {
      throw new HttpError(404, "Không tìm thấy phiếu trả hàng.");
    }

    const isStaff = userRole !== "OWNER";

    return {
      ...customerReturn,
      customerReturnItems: customerReturn.customerReturnItems.map((item) => ({
        ...item,
        lot: item.lotItem
          ? {
              id: item.lotItem.id,
              lotId: item.lotItem.lotId,
              lotNumber: item.lotItem.lot?.lotNumber,
              expirationDate: item.lotItem.expirationDate,
              manufacturingDate: item.lotItem.manufacturingDate,
            }
          : null,
        orderItem: item.orderItem
          ? {
              ...item.orderItem,
              ...(isStaff ? { unitCost: undefined } : {}),
            }
          : null,
        variant: item.variant
          ? {
              ...item.variant,
              ...(isStaff ? { costPrice: undefined } : {}),
            }
          : null,
      })),
    };
  }
}

export const customerReturnsService = new CustomerReturnsService();

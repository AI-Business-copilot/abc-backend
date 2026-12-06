import { supplierInput } from "./suppliers.input";
import { validateSupplierOrder } from "./supplier-order";
import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { generateLotItemBarcode } from "../inventory/services/lot-code";

import { money, object, orderInput, purchaseToday, receiptInput, purchaseAmount } from "./purchases.input";
import { uuid } from "./purchases.query";
import { recordSupplierPayment } from "./purchases-payments.service";
import { actor, atomic, supplierInBusiness, changeDebt } from "./purchases-transaction";
import { orderFingerprint } from "./purchases-fingerprint";
import { receiptDocumentInclude, receiptDocumentSnapshot } from "./receipt-document";
import { lineTerms, parseReturnTerms, RETURN_TERM_FIELDS, supplierPolicies } from "./return-terms";
import { parsePolicyList, replacePolicies } from "./return-policy";

export class PurchasesWriteService {
  /**
   * Adds a supplier. The same form can carry the supplier's near-expiry return policies (`returnPolicies`), which are
   * checked before anything is written and saved with the supplier.
   */
  async createSupplier(businessId: string, value: unknown, authUserId?: string) {
    const { returnPolicies, ...rest } = object(value);
    const data = supplierInput(rest);
    const policies = returnPolicies === undefined ? undefined : parsePolicyList(returnPolicies);
    return atomic(async (tx) => {
      const supplier = await tx.supplier.create({ data: { ...data, businessId, name: data.name! } });
      if (!policies?.length) return supplier;
      const userId = authUserId ? await actor(tx, authUserId) : null;
      return { ...supplier, returnPolicies: await replacePolicies(tx, businessId, supplier.id, userId, policies) };
    });
  }

  /** Changes a supplier; `returnPolicies`, when sent, replaces its whole list of return policies. */
  async updateSupplier(businessId: string, id: string, value: unknown, authUserId?: string) {
    const supplierId = uuid(id, "supplierId");
    const { returnPolicies, ...rest } = object(value);
    const data = Object.keys(rest).length || returnPolicies === undefined ? supplierInput(rest, true) : {};
    const policies = returnPolicies === undefined ? undefined : parsePolicyList(returnPolicies);
    return atomic(async tx => {
      await supplierInBusiness(tx, businessId, supplierId);
      if (data.isActive === false) await tx.supplierProduct.updateMany({ where: { businessId, supplierId, isPreferred: true }, data: { isPreferred: false } });
      const supplier = Object.keys(data).length ? await tx.supplier.update({ where: { id: supplierId }, data }) : await supplierInBusiness(tx, businessId, supplierId);
      if (!policies) return supplier;
      const userId = authUserId ? await actor(tx, authUserId) : null;
      return { ...supplier, returnPolicies: await replacePolicies(tx, businessId, supplierId, userId, policies) };
    });
  }

  /** Replaces the near-expiry return policies of a supplier. */
  async saveReturnPolicies(businessId: string, authUserId: string, id: string, value: unknown) {
    const supplierId = uuid(id, "supplierId");
    const policies = parsePolicyList(object(value).policies);
    return atomic(async (tx) => {
      await supplierInBusiness(tx, businessId, supplierId);
      return { policies: await replacePolicies(tx, businessId, supplierId, await actor(tx, authUserId), policies) };
    });
  }

  async createOrder(businessId: string, authUserId: string, value: unknown, status: "ORDERED" | "DRAFT" = "ORDERED") {
    return atomic((tx) => this.createOrderInTransaction(tx, businessId, authUserId, value, status));
  }

  async createOrderInTransaction(tx: Prisma.TransactionClient, businessId: string, authUserId: string, value: unknown, status: "ORDERED" | "DRAFT" = "ORDERED") {
    const input = orderInput(value);
    if (input.orderDate.toISOString().slice(0, 10) < purchaseToday()) {
      throw new HttpError(400, "Ngày đặt không được trước hôm nay.");
    }
    const createdBy = await actor(tx, authUserId);
    await validateSupplierOrder(tx, businessId, input.supplierId, input.items);
    const variants = await tx.productVariant.findMany({ where: { businessId, id: { in: input.items.map((item) => item.variantId) }, isActive: true } });
    if (variants.length !== input.items.length) throw new HttpError(404, "An active SKU was not found in this business.");
    const { items, ...data } = input;
    return tx.purchaseOrder.create({
      data: { ...data, businessId, createdBy, status, purchaseOrderItems: { create: items } },
      include: { purchaseOrderItems: true },
    });
  }

  async receiveOrder(businessId: string, authUserId: string, orderId: string, value: unknown, expectedOrderFingerprint?: string) {
    const id = uuid(orderId, "orderId");
    const input = receiptInput(value);
    return atomic(async (tx) => {
      const createdBy = await actor(tx, authUserId);
      const order = await tx.purchaseOrder.findFirst({ where: { id, businessId }, include: { purchaseOrderItems: true } });
      if (!order) throw new HttpError(404, "Purchase order not found.");
      if (expectedOrderFingerprint) {
        const actual = orderFingerprint(order);
        if (actual !== expectedOrderFingerprint) throw new HttpError(409, "Purchase order changed since counting. Preview again.");
      }
      if (!["ORDERED", "PARTIALLY_RECEIVED"].includes(order.status)) throw new HttpError(409, "Purchase order is no longer open for receiving.");
      await supplierInBusiness(tx, businessId, order.supplierId);
      const poItems = new Map(order.purchaseOrderItems.map((item) => [item.id, item]));
      const incoming = new Map<string, number>();
      for (const line of input.items) {
        const item = poItems.get(line.poItemId);
        if (!item) throw new HttpError(400, "Receipt line does not belong to this purchase order.");
        const quantity = (incoming.get(item.id) ?? 0) + line.receivedQty;
        if (quantity + item.receivedQty > item.orderedQty) throw new HttpError(400, "Received quantity exceeds remaining ordered quantity.");
        incoming.set(item.id, quantity);
      }
      const variants = await tx.productVariant.findMany({
        where: { businessId, id: { in: order.purchaseOrderItems.filter((item) => incoming.has(item.id)).map((item) => item.variantId) } },
        include: { template: { select: { hasLotTracking: true } } },
      });
      const variantMap = new Map(variants.map((variant) => [variant.id, variant]));
      // A lot line keeps the near-expiry return terms it was bought on: what the line states, else the supplier's policy
      // as it stands now (a line ordered below the policy's minimum order is not returnable).
      const policies = await supplierPolicies(tx, businessId, order.supplierId, input.items.map((line) => poItems.get(line.poItemId)!.variantId));
      const receipt = await tx.purchaseReceipt.create({ data: {
        businessId, poId: id, supplierId: order.supplierId, createdBy, receiptCode: input.receiptCode,
        totalAmount: input.totalAmount, paidAmount: input.paidAmount, status: "RECEIVED",
      } });
      await recordSupplierPayment(tx, businessId, createdBy, receipt.id, input.paidAmount, object(value).shiftId);
      // Stable SKU order reduces deadlocks when different POs share SKUs.
      const lines = [...input.items].sort((a, b) => poItems.get(a.poItemId)!.variantId.localeCompare(poItems.get(b.poItemId)!.variantId));
      const costing = new Map<string, { quantity: number; value: Prisma.Decimal }>();
      for (const line of lines) {
        const item = poItems.get(line.poItemId)!;
        const variant = variantMap.get(item.variantId);
        if (!variant || !variant.isActive) throw new HttpError(404, "Active SKU not found in this business.");
        if (variant.isLockedForAudit) throw new HttpError(409, "SKU is locked for stock audit.");
        let lotItemId: string | null = null;
        if (variant.template.hasLotTracking) {
          if (!line.lotNumber || !line.expirationDate) throw new HttpError(400, "Lot-tracked SKU requires lotNumber and expirationDate.");
          assertUsableLot(line.expirationDate);
          let lot = await tx.productLot.findUnique({
            where: { businessId_lotNumber: { businessId, lotNumber: line.lotNumber } },
          });
          if (!lot) {
            lot = await tx.productLot.create({
              data: { businessId, lotNumber: line.lotNumber },
            });
          }
          let lotItem = await tx.productLotItem.findUnique({
            where: { businessId_lotId_variantId: { businessId, lotId: lot.id, variantId: variant.id } },
          });
          if (lotItem) {
            if (lotItem.expirationDate.getTime() !== line.expirationDate.getTime() || (line.manufacturingDate && lotItem.manufacturingDate?.getTime() !== line.manufacturingDate.getTime())) {
              throw new HttpError(409, "Existing lot has different dates.");
            }
          } else {
            lotItem = await tx.productLotItem.create({
              data: {
                businessId,
                lotId: lot.id,
                variantId: variant.id,
                // The code printed on the label of the goods. It is set once, when the lot item
                // is created, and never changes: a printed label must keep pointing at the row.
                // The transaction is passed in, so a lot item created earlier in the same
                // transaction is taken into account and no code is handed out twice.
                barcode: await generateLotItemBarcode(businessId, tx),
                expirationDate: line.expirationDate,
                manufacturingDate: line.manufacturingDate,
              },
            });
          }
          lotItemId = lotItem.id;
        } else if (line.lotNumber || line.expirationDate || line.manufacturingDate) {
          throw new HttpError(400, "SKU does not use lot tracking.");
        } else if (line.returnTerms) {
          throw new HttpError(400, "Điều kiện đổi trả cận date chỉ áp dụng cho sản phẩm theo dõi lô.");
        }
        const terms = lotItemId ? lineTerms(line.returnTerms, policies.get(variant.id), item.orderedQty) : null;
        const total = await tx.inventoryBalance.aggregate({ where: { businessId, variantId: variant.id }, _sum: { quantityOnHand: true } });
        const onHand = total._sum.quantityOnHand ?? 0;
        if (onHand + line.receivedQty > 2_147_483_647) throw new HttpError(400, "Inventory quantity exceeds supported range.");
        // Keep unrounded totals across multiple lots of the same SKU in this receipt.
        const cost = costing.get(variant.id) ?? { quantity: Math.max(0, onHand), value: variant.costPrice.mul(Math.max(0, onHand)) };
        cost.quantity += line.receivedQty;
        cost.value = cost.value.plus(purchaseAmount(line, line.receivedQty, line.actualCost));
        costing.set(variant.id, cost);
        const costPrice = cost.value.div(cost.quantity).toDecimalPlaces(2);
        await tx.productVariant.update({ where: { id: variant.id }, data: { costPrice, updatedAt: new Date() } });
        variant.costPrice = costPrice;
        const balance = await tx.inventoryBalance.findFirst({ where: { businessId, variantId: variant.id, lotItemId } });
        if (balance) {
          if (balance.quantityOnHand + line.receivedQty > 2_147_483_647) throw new HttpError(400, "Lot inventory exceeds supported range.");
          await tx.inventoryBalance.update({ where: { id: balance.id }, data: { quantityOnHand: { increment: line.receivedQty }, outOfStockSince: null, updatedAt: new Date() } });
        } else {
          await tx.inventoryBalance.create({ data: { businessId, variantId: variant.id, lotItemId, quantityOnHand: line.receivedQty } });
        }
        await tx.purchaseReceiptItem.create({ data: { receiptId: receipt.id, poItemId: item.id, variantId: variant.id, lotItemId, receivedQty: line.receivedQty, actualCost: line.actualCost,
          purchaseUnit: line.purchaseUnit, purchaseQty: line.purchaseQty, unitsPerPurchase: line.unitsPerPurchase, purchasePrice: line.purchasePrice, purchaseGroup: line.purchaseGroup,
          ...(terms ?? {}) } });
        await tx.inventoryLedger.create({ data: {
          businessId, variantId: variant.id, lotItemId, transactionType: "PURCHASE_RECEIPT",
          quantityChanged: line.receivedQty, balanceAfter: onHand + line.receivedQty,
          unitCost: line.actualCost, totalCostValue: purchaseAmount(line, line.receivedQty, line.actualCost),
          referenceDocType: "PURCHASE_RECEIPT", referenceDocId: receipt.id, createdBy,
        } });
      }
      for (const [itemId, receivedQty] of incoming) {
        await tx.purchaseOrderItem.update({ where: { id: itemId }, data: { receivedQty: { increment: receivedQty } } });
      }
      const completed = order.purchaseOrderItems.every((item) => item.receivedQty + (incoming.get(item.id) ?? 0) === item.orderedQty);
      await tx.purchaseOrder.update({ where: { id }, data: { status: completed ? "COMPLETED" : "PARTIALLY_RECEIVED" } });
      await changeDebt(tx, businessId, order.supplierId, input.totalAmount.minus(input.paidAmount));
      const document = await tx.purchaseReceipt.findUniqueOrThrow({ where: { id: receipt.id }, include: receiptDocumentInclude });
      return tx.purchaseReceipt.update({
        where: { id: receipt.id },
        data: { documentSnapshot: receiptDocumentSnapshot(document) },
        include: { purchaseReceiptItems: true },
      });
    });
  }

  /**
   * Changes the near-expiry return terms of one received lot line, for when they were agreed or renegotiated after the
   * goods came in. Only the terms change: stock, cost and debt stay as they are.
   */
  async updateReturnTerms(businessId: string, receiptId: string, itemId: string, value: unknown) {
    const id = uuid(receiptId, "receiptId");
    const lineId = uuid(itemId, "receiptItemId");
    const body = object(value);
    if (Object.keys(body).some((key) => !(RETURN_TERM_FIELDS as readonly string[]).includes(key))) throw new HttpError(400, "Invalid return terms fields.");
    const terms = parseReturnTerms(body);
    if (!terms) throw new HttpError(400, "Hãy chọn nhà cung cấp có nhận trả hàng cận date hay không.");
    return atomic(async (tx) => {
      const line = await tx.purchaseReceiptItem.findFirst({ where: { id: lineId, receiptId: id, receipt: { businessId } }, select: { id: true, lotItemId: true, receipt: { select: { status: true } } } });
      if (!line) throw new HttpError(404, "Purchase receipt line not found.");
      if (line.receipt.status !== "RECEIVED") throw new HttpError(409, "Only received documents can be changed.");
      if (!line.lotItemId) throw new HttpError(400, "Điều kiện đổi trả cận date chỉ áp dụng cho dòng hàng theo lô.");
      // A person decided the terms of this line, so the policy's order condition no longer applies to it.
      return tx.purchaseReceiptItem.update({
        where: { id: line.id }, data: { ...terms, nearExpiryMinOrderQty: null },
        select: { id: true, lotItemId: true, nearExpiryReturnable: true, nearExpiryRefundPct: true, nearExpiryMinDays: true, nearExpiryMaxDays: true, nearExpiryMinOrderQty: true },
      });
    });
  }

  async updatePayment(businessId: string, authUserId: string, receiptId: string, value: unknown) {
    const id = uuid(receiptId, "receiptId");
    // Absolute cumulative payment makes repeating the same request harmless.
    const paidAmount = money(object(value).paidAmount, "paidAmount", 14);
    return atomic(async (tx) => {
      const createdBy = await actor(tx, authUserId);
      const receipt = await tx.purchaseReceipt.findFirst({ where: { id, businessId } });
      if (!receipt) throw new HttpError(404, "Purchase receipt not found.");
      if (receipt.status !== "RECEIVED") throw new HttpError(409, "Only received documents can be paid.");
      if (paidAmount.lt(receipt.paidAmount) || paidAmount.gt(receipt.totalAmount)) throw new HttpError(400, "paidAmount must be between the amount already paid and receipt total.");
      await recordSupplierPayment(tx, businessId, createdBy, id, paidAmount.minus(receipt.paidAmount), object(value).shiftId);
      await changeDebt(tx, businessId, receipt.supplierId, receipt.paidAmount.minus(paidAmount));
      const updated = await tx.purchaseReceipt.update({ where: { id }, data: { paidAmount } });
      return { ...updated, debtAmount: updated.totalAmount.minus(updated.paidAmount).toFixed(2) };
    });
  }
}

export const purchasesWriteService = new PurchasesWriteService();

// An expiration date remains usable throughout that date in the shop's timezone.
export function assertUsableLot(expirationDate: Date, now = new Date()) {
  const shopToday = new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (expirationDate.toISOString().slice(0, 10) < shopToday) throw new HttpError(400, "Expired lots cannot be received.");
}

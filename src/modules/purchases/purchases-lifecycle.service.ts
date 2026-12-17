import { validateSupplierOrder } from "./supplier-order";
import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";
import { object, orderInput, money, purchaseToday, samePurchaseUnits, requiredText, date } from "./purchases.input";
import { orderEvent, optionalText } from "./purchase-evidence";
import { orderFingerprint } from "./purchases-fingerprint";
import { parsePaymentPolicy, paymentPolicyText } from "./purchase-payment-policy";
import { uuid } from "./purchases.query";
import { actor, atomic, supplierInBusiness, ownerActor, requirePurchaseOwner } from "./purchases-transaction";

async function loadOrder(tx: Prisma.TransactionClient, businessId: string, id: string) {
  const order = await tx.purchaseOrder.findFirst({ where: { id, businessId }, include: { purchaseOrderItems: true } });
  if (!order) throw new HttpError(404, "Purchase order not found.");
  return order;
}

export class PurchasesLifecycleService {
  async updateOrder(businessId: string, authUserId: string, orderId: string, value: unknown) {
    const id = uuid(orderId, "orderId");
    const patch = object(value);
    const keys = Object.keys(patch);
    if (!keys.length || keys.some((key) => !["poCode", "supplierId", "orderDate", "expectedDeliveryDate", "items"].includes(key))) throw new HttpError(400, "Invalid PO update fields.");
    return atomic(async (tx) => {
      const userId = await actor(tx, authUserId);
      const order = await loadOrder(tx, businessId, id);
      // Preserve item IDs: existing clients/drafts may refer to them.
      if (order.status !== "DRAFT" || order.purchaseOrderItems.some((item) => item.receivedQty > 0) || await tx.purchaseReceipt.count({ where: { businessId, poId: id } })) throw new HttpError(409, "Chỉ sửa được đơn nháp chưa có phiếu nhận. Đơn đã xác nhận cần hủy và lập đơn mới nếu chưa nhận hàng.");
      const input = orderInput({
        poCode: order.poCode, supplierId: order.supplierId,
        orderDate: order.orderDate.toISOString().slice(0, 10),
        expectedDeliveryDate: order.expectedDeliveryDate?.toISOString().slice(0, 10),
        items: order.purchaseOrderItems.map((item) => ({ variantId: item.variantId, orderedQty: item.orderedQty, unitPrice: item.unitPrice.toFixed(2),
          purchaseUnit: item.purchaseUnit, purchaseQty: item.purchaseQty, unitsPerPurchase: item.unitsPerPurchase, purchasePrice: item.purchasePrice?.toFixed(2) ?? null, purchaseGroup: item.purchaseGroup, extraQty: item.extraQty, extraPrice: item.extraPrice?.toFixed(2) ?? null })),
        ...patch,
      });
      // Existing unchanged lines remain editable when a catalog entry was retired.
      const changedLines = input.items.filter(line => input.supplierId !== order.supplierId || !order.purchaseOrderItems.some(old => old.variantId === line.variantId && old.orderedQty === line.orderedQty && old.unitPrice.eq(line.unitPrice) && samePurchaseUnits(old, line)));
      if (changedLines.length) await validateSupplierOrder(tx, businessId, input.supplierId, changedLines);
      const variants = await tx.productVariant.findMany({ where: { businessId, isActive: true, id: { in: input.items.map((item) => item.variantId) } } });
      if (variants.length !== input.items.length) throw new HttpError(404, "An active SKU was not found in this business.");
      const wanted = new Set(input.items.map((item) => item.variantId));
      await tx.purchaseOrderItem.deleteMany({ where: { poId: id, variantId: { notIn: [...wanted] } } });
      for (const item of input.items) {
        const existing = order.purchaseOrderItems.find((row) => row.variantId === item.variantId);
        if (existing) await tx.purchaseOrderItem.update({ where: { id: existing.id }, data: item });
        else await tx.purchaseOrderItem.create({ data: { ...item, poId: id } });
      }
      const { items, ...data } = input;
      return tx.purchaseOrder.update({ where: { id }, data: { ...data, lifecycleHistory: await orderEvent(tx, order.lifecycleHistory, userId, "UPDATED", { fields: keys.join(", ") }) }, include: { purchaseOrderItems: true } });
    });
  }

  /** Turns a draft PO (e.g. from an AI replenishment suggestion) into a real order after the owner has reviewed it. */
  async confirmDraft(businessId: string, authUserId: string, orderId: string, value: unknown) {
    const id = uuid(orderId, "orderId");
    const body = object(value);
    const supplierReference = optionalText(body.supplierReference, "ghi chú đặt hàng", 1000);
    const paymentDueDate = body.paymentDueDate === undefined || body.paymentDueDate === null || body.paymentDueDate === "" ? null : date(body.paymentDueDate, "paymentDueDate")!;
    return atomic(async (tx) => {
      const userId = await ownerActor(tx, businessId, authUserId);
      const order = await loadOrder(tx, businessId, id);
      if (order.status !== "DRAFT") throw new HttpError(409, "Only draft purchase orders can be confirmed.");
      if (body.expectedOrderFingerprint !== orderFingerprint(order)) throw new HttpError(409, "Đề nghị mua đã thay đổi. Tải lại đơn và kiểm tra số lượng, giá trước khi duyệt.");
      const supplier = await supplierInBusiness(tx, businessId, order.supplierId);
      const policy = body.paymentPolicy === undefined && body.maxPayments === undefined
        ? parsePaymentPolicy(supplier.paymentPolicy, supplier.maxPayments, true)
        : parsePaymentPolicy(body.paymentPolicy, body.maxPayments, true);
      const paymentTerms = paymentPolicyText(policy);
      const today = new Date(`${purchaseToday()}T00:00:00.000Z`);
      const orderDate = order.orderDate < today ? today : order.orderDate;
      const dueDate = body.paymentDueDate === undefined && supplier.paymentDueDays != null ? new Date(orderDate.getTime() + supplier.paymentDueDays * 86_400_000) : paymentDueDate;
      if (dueDate && dueDate < orderDate) throw new HttpError(400, "Hạn thanh toán không được trước ngày xác nhận đặt hàng.");
      const expected = order.expectedDeliveryDate && order.expectedDeliveryDate >= orderDate ? order.expectedDeliveryDate : orderDate;
      if (!order.purchaseOrderItems.length) throw new HttpError(400, "Đơn nháp phải có ít nhất một SKU.");
      await validateSupplierOrder(tx, businessId, order.supplierId, order.purchaseOrderItems);
      const variants = await tx.productVariant.count({ where: { businessId, isActive: true, id: { in: order.purchaseOrderItems.map(item => item.variantId) } } });
      if (variants !== order.purchaseOrderItems.length) throw new HttpError(409, "Đơn nháp có SKU đã ngừng sử dụng. Kiểm tra lại trước khi xác nhận.");
      return tx.purchaseOrder.update({
        where: { id },
        data: { status: "ORDERED", orderDate, expectedDeliveryDate: expected, paymentTerms, paymentDueDate: dueDate, ...policy,
          lifecycleHistory: await orderEvent(tx, order.lifecycleHistory, userId, "CONFIRMED", { supplierReference, paymentTerms, paymentPolicy: policy.paymentPolicy, maxPayments: policy.maxPayments == null ? null : String(policy.maxPayments), paymentDueDate: dueDate?.toISOString().slice(0, 10) ?? null }) },
        include: { purchaseOrderItems: true },
      });
    });
  }

  async finishOrder(businessId: string, authUserId: string, orderId: string, action: "cancel" | "close", value: unknown) {
    const id = uuid(orderId, "orderId");
    const reason = requiredText(object(value).reason, "lý do hủy/đóng phần thiếu", 1000);
    return atomic(async (tx) => {
      const userId = await actor(tx, authUserId);
      const order = await loadOrder(tx, businessId, id);
      const status = action === "cancel" ? "CANCELLED" : "CLOSED_SHORT";
      if (order.status !== "DRAFT") await requirePurchaseOwner(tx, businessId, userId);
      if (order.status === status) return order;
      if (action === "close" ? !["ORDERED", "PARTIALLY_RECEIVED"].includes(order.status) : !["DRAFT", "ORDERED", "PARTIALLY_RECEIVED"].includes(order.status)) throw new HttpError(409, "Purchase order is already closed.");
      const hasReceived = order.purchaseOrderItems.some((item) => item.receivedQty > 0);
      if (action === "cancel" && (hasReceived || await tx.purchaseReceipt.count({ where: { businessId, poId: id, status: "RECEIVED" } }))) throw new HttpError(409, "Received orders cannot be cancelled. Close the remaining quantity instead.");
      if (action === "close" && (!hasReceived || order.purchaseOrderItems.every((item) => item.receivedQty === item.orderedQty))) throw new HttpError(409, "Only partially received orders can be closed short.");
      const updated = await tx.purchaseOrder.update({ where: { id }, data: { status, lifecycleHistory: await orderEvent(tx, order.lifecycleHistory, userId, status, { reason }) }, include: { purchaseOrderItems: true } });
      if (action === "cancel") {
        await tx.aiReplenishmentItem.updateMany({
          where: { businessId, poId: id, status: "ORDERED" },
          data: { status: "PENDING", poId: null, snoozeUntil: null, handledBy: null, handledAt: null },
        });
      }
      return updated;
    });
  }

  async reconcileDebt(businessId: string, authUserId: string, supplierId: string, value?: unknown) {
    const id = uuid(supplierId, "supplierId");
    const body = value === undefined ? undefined : object(value);
    if (body && body.apply !== true) throw new HttpError(400, "Explicit apply: true is required to reconcile supplier debt.");
    return atomic(async (tx) => {
      const userId = await actor(tx, authUserId);
      if (body) await requirePurchaseOwner(tx, businessId, userId);
      const supplier = await supplierInBusiness(tx, businessId, id);
      const [receipts, returns] = await Promise.all([
        tx.purchaseReceipt.aggregate({ where: { businessId, supplierId: id, status: "RECEIVED" }, _sum: { totalAmount: true, paidAmount: true } }),
        tx.vendorReturn.aggregate({ where: { businessId, supplierId: id, status: "COMPLETED" }, _sum: { totalReturnValue: true } }),
      ]);
      const receiptDebt = new Prisma.Decimal(receipts._sum.totalAmount ?? 0).minus(receipts._sum.paidAmount ?? 0);
      const returnCredit = new Prisma.Decimal(returns._sum.totalReturnValue ?? 0);
      const calculatedDebt = receiptDebt.minus(returnCredit);
      const storedDebt = new Prisma.Decimal(supplier.debtAmount ?? 0);
      // Expected stored amount prevents a preview from overwriting intervening changes.
      if (body) {
        const expected = body.expectedDebtAmount;
        if (typeof expected !== "string" || !/^-?\d+(\.\d{1,2})?$/.test(expected)) throw new HttpError(400, "expectedDebtAmount must match the preview storedDebtAmount.");
        money(expected.replace(/^-/, ""), "expectedDebtAmount");
        if (!storedDebt.eq(expected)) throw new HttpError(409, "Supplier debt changed since preview. Preview again.");
        if (calculatedDebt.abs().gte("1000000000000")) throw new HttpError(400, "Calculated debt exceeds database precision.");
        await tx.supplier.update({ where: { id }, data: { debtAmount: calculatedDebt } });
      }
      return {
        supplierId: id, storedDebtAmount: storedDebt.toFixed(2), receiptDebtAmount: receiptDebt.toFixed(2),
        vendorReturnCreditAmount: returnCredit.toFixed(2), calculatedDebtAmount: calculatedDebt.toFixed(2),
        difference: calculatedDebt.minus(storedDebt).toFixed(2), applied: Boolean(body),
        basis: "Received purchase receipts minus completed vendor returns. Opening debt and external adjustments are not included.",
      };
    });
  }
}

export const purchasesLifecycleService = new PurchasesLifecycleService();

import { lockCostVariants, postInventoryCost } from "../inventory/inventory-cost";
import { previewReceiptSellingPrices, assertSellingPricePreview, receiptPriceChoices, recordSellingPrice } from "../products/selling-price.service";
import { supplierInput } from "./suppliers.input";
import { validateSupplierOrder } from "./supplier-order";
import { assertCanReceive } from "./purchase-receiving-policy";
import { validateReorderReview } from "./purchases-reorder-review";
import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { generateLotItemBarcode } from "../inventory/services/lot-code";

import { money, object, orderInput, purchaseToday, receiptInput, purchaseAmount } from "./purchases.input";
import { uuid } from "./purchases.query";
import { recordSupplierPayment, parseSupplierPayment, initialPaymentProofs, paymentCashSource } from "./purchases-payments.service";
import { lockSupplier, receiptBalances, assertNoUnlinkedReturns } from "./supplier-debt";
import { storedPaymentEvidence, type PaymentEvidence } from "./payment-evidence";
import { actor, atomic, supplierInBusiness, changeDebt, ownerActor, isPurchaseOwner } from "./purchases-transaction";
import { orderFingerprint } from "./purchases-fingerprint";
import { receiptDocumentInclude, receiptDocumentSnapshot } from "./receipt-document";
import { lineTerms, parseReturnTerms, RETURN_TERM_FIELDS, supplierPolicies } from "./return-terms";
import { parsePolicyList, replacePolicies } from "./return-policy";
import { actualTime, optionalText, orderEvent, purchaseDateOf } from "./purchase-evidence";
import { assertInstallment, assertReceiptPayment } from "./purchase-payment-policy";
import type { ReceiptPhoto } from "./receipt-photos";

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
      if (data.paymentTerms !== undefined || data.paymentDueDays !== undefined || data.paymentPolicy !== undefined || data.maxPayments !== undefined) {
        if (!authUserId) throw new HttpError(403, "Chủ cửa hàng cần đăng nhập để lưu điều kiện thanh toán.");
        await ownerActor(tx, businessId, authUserId);
      }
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
      if (data.paymentTerms !== undefined || data.paymentDueDays !== undefined || data.paymentPolicy !== undefined || data.maxPayments !== undefined) {
        if (!authUserId) throw new HttpError(403, "Chủ cửa hàng cần đăng nhập để lưu điều kiện thanh toán.");
        await ownerActor(tx, businessId, authUserId);
      }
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

  async createOrder(businessId: string, authUserId: string, value: unknown, status: "ORDERED" | "DRAFT" = "DRAFT") {
    return atomic((tx) => this.createOrderInTransaction(tx, businessId, authUserId, value, status));
  }

  async createOrderInTransaction(tx: Prisma.TransactionClient, businessId: string, authUserId: string, value: unknown, status: "ORDERED" | "DRAFT" = "DRAFT") {
    const input = orderInput(value);
    const body = object(value);
    const sourceOrderId = body.sourceOrderId;
    let source: { id: string; poCode: string } | null = null;
    let reorderAudit: string | undefined;
    if (sourceOrderId !== undefined) {
      if (status !== "DRAFT") throw new HttpError(400, "Đơn đặt lại phải được lưu nháp để duyệt mới.");
      // Serialize creation from the same supplier, then re-read existing drafts before accepting another one.
      await lockSupplier(tx, businessId, input.supplierId);
      const review = await validateReorderReview(tx, businessId, uuid(sourceOrderId, "sourceOrderId"), input, body.reorderReview);
      source = review.preview.source;
      reorderAudit = review.audit;
    } else if (body.reorderReview !== undefined) throw new HttpError(400, "Thông tin đối chiếu đặt lại cần kèm đơn gốc.");
    if (input.orderDate.toISOString().slice(0, 10) < purchaseToday()) {
      throw new HttpError(400, "Ngày đặt không được trước hôm nay.");
    }
    const createdBy = await actor(tx, authUserId);
    await validateSupplierOrder(tx, businessId, input.supplierId, input.items);
    const variants = await tx.productVariant.findMany({ where: { businessId, id: { in: input.items.map((item) => item.variantId) }, isActive: true } });
    if (variants.length !== input.items.length) throw new HttpError(404, "An active SKU was not found in this business.");
    const { items, ...data } = input;
    const eventDetail: Record<string, string | null> = { status };
    if (source) { eventDetail.sourceOrderId = source.id; eventDetail.sourcePoCode = source.poCode; }
    if (reorderAudit) eventDetail.reorderReview = reorderAudit;
    return tx.purchaseOrder.create({
      data: { ...data, businessId, createdBy, status, lifecycleHistory: await orderEvent(tx, [], createdBy, "CREATED", eventDetail), purchaseOrderItems: { create: items } },
      include: { purchaseOrderItems: true },
    });
  }

  async receiveOrder(businessId: string, authUserId: string, orderId: string, value: unknown, expectedOrderFingerprint?: string, evidencePhotos: ReceiptPhoto[] = []) {
    const id = uuid(orderId, "orderId");
    const input = receiptInput(value);
    // Only the multipart draft confirmation can supply server-verified, uploaded photos.
    if (input.photoManifest.length !== evidencePhotos.length || input.photoManifest.some((photo, index) => photo.sha256 !== evidencePhotos[index].sha256 || photo.size !== evidencePhotos[index].size)) {
      throw new HttpError(400, "Ảnh giao nhận phải được tải lên qua bước xác nhận phiếu nhận.");
    }
    return atomic(async (tx) => {
      const createdBy = await actor(tx, authUserId);
      const owner = await isPurchaseOwner(tx, businessId, createdBy);
      if (!owner && input.paidAmount.gt(0)) throw new HttpError(403, "Nhân viên chỉ ghi nhận hàng. Khoản chi NCC phải được chủ cửa hàng kiểm tra và xác nhận riêng.");
      const order = await tx.purchaseOrder.findFirst({ where: { id, businessId }, include: { purchaseOrderItems: true } });
      if (!order) throw new HttpError(404, "Purchase order not found.");
      await lockSupplier(tx, businessId, order.supplierId);
      if (expectedOrderFingerprint) {
        const actual = orderFingerprint(order);
        if (actual !== expectedOrderFingerprint) throw new HttpError(409, "Purchase order changed since counting. Preview again.");
      }
      if (!["ORDERED", "PARTIALLY_RECEIVED"].includes(order.status)) throw new HttpError(409, "Purchase order is no longer open for receiving.");
      await assertCanReceive(tx, businessId, order);
      assertReceiptPayment(order, input.totalAmount, input.paidAmount);
      if (order.orderDate && purchaseDateOf(input.receivedAt) < order.orderDate.toISOString().slice(0, 10)) throw new HttpError(400, "Thời điểm nhận hàng không được trước ngày đặt.");
      await supplierInBusiness(tx, businessId, order.supplierId);
      await lockCostVariants(tx, businessId, order.purchaseOrderItems.map(item => item.variantId));
      const poItems = new Map(order.purchaseOrderItems.map((item) => [item.id, item]));
      const incoming = new Map<string, number>();
      for (const line of input.items) {
        const item = poItems.get(line.poItemId);
        if (!item) throw new HttpError(400, "Receipt line does not belong to this purchase order.");
        if (!owner && (!line.actualCost.eq(item.unitPrice) || (line.purchasePrice != null && !line.purchasePrice.mul(item.unitsPerPurchase ?? 1).eq((item.purchasePrice ?? item.unitPrice).mul(line.unitsPerPurchase ?? 1))))) throw new HttpError(403, "Giá thực nhận khác đơn đã duyệt. Chủ cửa hàng cần đối chiếu và ghi nhận đợt hàng này.");
        const quantity = (incoming.get(item.id) ?? 0) + line.receivedQty;
        if (quantity + item.receivedQty > item.orderedQty) throw new HttpError(400, "Received quantity exceeds remaining ordered quantity.");
        incoming.set(item.id, quantity);
      }
      const variants = await tx.productVariant.findMany({
        where: { businessId, id: { in: order.purchaseOrderItems.filter((item) => incoming.has(item.id)).map((item) => item.variantId) } },
        include: { template: { select: { hasLotTracking: true } } },
      });
      const variantMap = new Map(variants.map((variant) => [variant.id, variant]));
      const priceProposals = await previewReceiptSellingPrices(tx, businessId, order.supplierId,
        input.items.map(line => ({ variantId: poItems.get(line.poItemId)!.variantId, quantity: line.receivedQty, amount: purchaseAmount(line, line.receivedQty, line.actualCost) })));
      const priceBody = object(value);
      if (priceBody.sellingPriceVersions !== undefined && JSON.stringify(priceBody.sellingPriceVersions) !== JSON.stringify(priceProposals.map(({ variantId, fingerprint }) => ({ variantId, fingerprint })))) {
        throw new HttpError(409, "Giá bán hoặc chính sách đã thay đổi từ lúc kiểm tra phiếu. Quay lại kiểm đếm và xem trước lại.");
      }
      assertSellingPricePreview(priceProposals, priceBody.sellingPriceSnapshot);
      const priceChoices = receiptPriceChoices(priceBody.sellingPriceChoices, owner, priceProposals, Array.isArray(priceBody.sellingPriceSnapshot));
      // A lot line keeps the near-expiry return terms it was bought on: what the line states, else the supplier's policy
      // as it stands now (a line ordered below the policy's minimum order is not returnable).
      const policies = await supplierPolicies(tx, businessId, order.supplierId, input.items.map((line) => poItems.get(line.poItemId)!.variantId));
      const receipt = await tx.purchaseReceipt.create({ data: {
        businessId, poId: id, supplierId: order.supplierId, createdBy, receiptCode: input.receiptCode,
        totalAmount: input.totalAmount, paidAmount: input.paidAmount, paymentCount: input.paidAmount.gt(0) ? 1 : 0, status: "RECEIVED",
        receivedAt: input.receivedAt, deliveryReference: input.deliveryReference, deliveryNote: input.deliveryNote,
      } });
      if (input.paidAmount.gt(0)) {
        await assertNoUnlinkedReturns(tx, businessId, order.supplierId);
        const initial = object(object(value).initialPayment);
        const payment = parseSupplierPayment({ ...initial, paymentRequestId: receipt.id, paymentMethod: initial.paymentMethod ?? "CASH" }, initialPaymentProofs(initial, evidencePhotos));
        if (payment.paidAt.getTime() < Math.floor(input.receivedAt.getTime() / 60000) * 60000) throw new HttpError(400, "Ngày thực trả không được trước thời điểm nhận hàng.");
        await recordSupplierPayment(tx, businessId, createdBy, receipt.id, input.paidAmount, object(value).shiftId, payment);
      }
      // Stable SKU order reduces deadlocks when different POs share SKUs.
      const lines = [...input.items].sort((a, b) => poItems.get(a.poItemId)!.variantId.localeCompare(poItems.get(b.poItemId)!.variantId));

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
        const valuation = await postInventoryCost(tx, { businessId, variantId: variant.id,
          quantityChanged: line.receivedQty, valueChanged: purchaseAmount(line, line.receivedQty, line.actualCost),
          referenceDocType: "PURCHASE_RECEIPT", referenceDocId: receipt.id, createdBy });
        variant.costPrice = valuation.costAfter;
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
      for (const proposal of priceProposals) {
        await recordSellingPrice(tx, businessId, proposal, "PURCHASE_RECEIPT", receipt.id, createdBy, priceChoices.get(proposal.variantId));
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
        data: { documentSnapshot: receiptDocumentSnapshot(document, evidencePhotos) },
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

  async updatePayment(businessId: string, authUserId: string, receiptId: string, value: unknown, evidence: PaymentEvidence[] = []) {
    const id = uuid(receiptId, "receiptId");
    const body = object(value);
    const paidAmount = money(body.paidAmount, "paidAmount", 14);
    const expectedPaidAmount = money(body.expectedPaidAmount, "expectedPaidAmount", 14);
    const payment = parseSupplierPayment(body, evidence);
    const { paymentRequestId, paidAt } = payment;
    const amount = paidAmount.minus(expectedPaidAmount);
    if (amount.lte(0)) throw new HttpError(400, "Số tiền trả lần này phải lớn hơn 0.");
    return atomic(async (tx) => {
      const createdBy = await ownerActor(tx, businessId, authUserId);
      const receipt = await tx.purchaseReceipt.findFirst({ where: { id, businessId }, include: { po: { select: { paymentPolicy: true, maxPayments: true } }, purchaseReceiptItems: { select: { purchaseQty: true, unitsPerPurchase: true } } } });
      if (!receipt) throw new HttpError(404, "Purchase receipt not found.");
      await lockSupplier(tx, businessId, receipt.supplierId);
      if (receipt.status !== "RECEIVED") throw new HttpError(409, "Only received documents can be paid.");
      const prior = await tx.supplierPayment.findFirst({ where: { businessId, paymentRequestId } });
      if (prior) {
        if (prior.receiptId !== id || !prior.amount.eq(amount) || prior.createdBy !== createdBy || prior.paidAt?.getTime() !== paidAt.getTime() || prior.paymentReference !== payment.paymentReference || prior.paymentMethod !== payment.paymentMethod || paymentCashSource(prior) !== payment.cashSource || prior.recipient !== payment.recipient || prior.bankSource !== payment.bankSource || JSON.stringify(storedPaymentEvidence(prior.evidence).map(p => [p.sha256, p.name])) !== JSON.stringify(evidence.map(p => [p.sha256, p.name]))) throw new HttpError(409, "Mã lần trả đã được dùng cho nội dung khác.");
        return { ...receipt, ...(await receiptBalances(tx, businessId, [receipt])).get(id), repeated: true };
      }
      if (!receipt.paidAmount.eq(expectedPaidAmount)) throw new HttpError(409, "Số tiền đã trả đã thay đổi. Tải lại phiếu và kiểm tra khoản trả trước khi xác nhận.");
      await assertNoUnlinkedReturns(tx, businessId, receipt.supplierId);
      const balance = (await receiptBalances(tx, businessId, [receipt])).get(id)!;
      const payableTotal = receipt.paidAmount.plus(balance.payableAmount);
      if (paidAmount.gt(payableTotal)) throw new HttpError(400, "Khoản trả vượt số nợ thực còn mở sau giảm trừ trả hàng.");
      assertInstallment(receipt.po ?? {}, receipt.paymentCount, paidAmount, payableTotal, receipt.paidAmount);
      if (receipt.receivedAt && paidAt.getTime() < Math.floor(receipt.receivedAt.getTime() / 60_000) * 60_000) throw new HttpError(400, "Ngày thực trả không được trước thời điểm nhận hàng.");
      await recordSupplierPayment(tx, businessId, createdBy, id, amount, body.shiftId, payment);
      await changeDebt(tx, businessId, receipt.supplierId, receipt.paidAmount.minus(paidAmount));
      const updated = await tx.purchaseReceipt.update({ where: { id }, data: { paidAmount, paymentCount: receipt.paymentCount == null ? null : receipt.paymentCount + 1 } });
      return { ...updated, ...(await receiptBalances(tx, businessId, [updated])).get(id) };
    });
  }
}

export const purchasesWriteService = new PurchasesWriteService();

// An expiration date remains usable throughout that date in the shop's timezone.
export function assertUsableLot(expirationDate: Date, now = new Date()) {
  const shopToday = new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (expirationDate.toISOString().slice(0, 10) < shopToday) throw new HttpError(400, "Expired lots cannot be received.");
}

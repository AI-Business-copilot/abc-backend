import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { object, receiptInput, purchaseAmount } from "./purchases.input";
import { previewReceiptSellingPrices } from "../products/selling-price.service";
import { uuid } from "./purchases.query";
import { assertUsableLot, purchasesWriteService } from "./purchases-write.service";
import { orderFingerprint } from "./purchases-fingerprint";
import { lineTerms, returnTermsJson, supplierPolicies } from "./return-terms";
import { actor, isPurchaseOwner } from "./purchases-transaction";
import { assertCanReceive } from "./purchase-receiving-policy";
import { assertReceiptPayment } from "./purchase-payment-policy";
import { cleanFailedReceiptPhotos, saveReceiptPhotos } from "./receipt-photos";
import { parsePhotoManifest } from "./receipt-photo-manifest";
import { parseSupplierPayment, initialPaymentProofs } from "./purchases-payments.service";
import type { PaymentEvidence } from "./payment-evidence";

function secret() {
  const key = process.env.PURCHASE_DRAFT_SECRET;
  if (!key || key.length < 32) throw new HttpError(503, "Configure PURCHASE_DRAFT_SECRET (at least 32 characters) to use receipt drafts.");
  return key;
}

type Draft = {
  version: 1; businessId: string; authUserId: string; orderId: string;
  orderFingerprint: string; expiresAt: number; receipt: Record<string, unknown>;
};

export function signDraft(draft: Draft) {
  const payload = Buffer.from(JSON.stringify(draft)).toString("base64url");
  const signature = createHmac("sha256", secret()).update(payload).digest("base64url");
  const token = `${payload}.${signature}`;
  if (token.length > 90_000) throw new HttpError(400, "Draft is too large. Split counting into smaller deliveries.");
  return token;
}

export function verifyDraft(value: unknown, businessId: string, authUserId: string, orderId: string, now = Date.now()): Draft {
  const key = secret();
  if (typeof value !== "string" || value.length > 90_000) throw new HttpError(400, "Invalid draft token.");
  const parts = value.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) throw new HttpError(400, "Invalid draft token.");
  const signature = Buffer.from(parts[1], "base64url");
  const expected = createHmac("sha256", key).update(parts[0]).digest();
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) throw new HttpError(400, "Draft signature is invalid.");
  let draft: Draft;
  try { draft = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); }
  catch { throw new HttpError(400, "Invalid draft data."); }
  if (!draft || draft.version !== 1 || draft.businessId !== businessId || draft.authUserId !== authUserId || draft.orderId !== orderId) throw new HttpError(403, "Draft belongs to another user, business or purchase order.");
  if (!Number.isFinite(draft.expiresAt) || draft.expiresAt <= now) throw new HttpError(409, "Draft expired. Preview counting again.");
  return draft;
}

async function loadOrder(businessId: string, orderId: string) {
  const order = await prisma.purchaseOrder.findFirst({ where: { id: orderId, businessId }, include: { purchaseOrderItems: { orderBy: { id: "asc" } } } });
  if (!order) throw new HttpError(404, "Purchase order not found.");
  if (!["ORDERED", "PARTIALLY_RECEIVED"].includes(order.status)) throw new HttpError(409, "Purchase order is no longer open for receiving.");
  return order;
}

export class PurchasesDraftsService {
  async preview(businessId: string, authUserId: string, orderId: string, value: unknown) {
    secret();
    const id = uuid(orderId, "orderId");
    const body = object(value);
    const input = receiptInput(body);
    const order = await loadOrder(businessId, id);
    await assertCanReceive(prisma, businessId, order);
    assertReceiptPayment(order, input.totalAmount, input.paidAmount);
    const userId = await actor(prisma, authUserId);
    const owner = await isPurchaseOwner(prisma, businessId, userId);
    if (!owner && input.paidAmount.gt(0)) throw new HttpError(403, "Chỉ chủ cửa hàng được xác nhận khoản chi NCC. Nhân viên nhận hàng với số trả ngay bằng 0.");
    if (input.paidAmount.gt(0)) {
      const initial = object(body.initialPayment);
      parseSupplierPayment({ ...initial, paymentRequestId: id, paymentMethod: initial.paymentMethod ?? "CASH" }, initialPaymentProofs(initial, input.photoManifest) as PaymentEvidence[]);
    }
    const variants = await prisma.productVariant.findMany({ where: { businessId, id: { in: order.purchaseOrderItems.map((item) => item.variantId) } }, include: { template: { select: { hasLotTracking: true } } } });
    const counts = new Map<string, number>();
    for (const line of input.items) {
      const poItem = order.purchaseOrderItems.find((item) => item.id === line.poItemId);
      if (!poItem) throw new HttpError(400, "Receipt line does not belong to this purchase order.");
      if (!owner && (!line.actualCost.eq(poItem.unitPrice) || (line.purchasePrice != null && !line.purchasePrice.mul(poItem.unitsPerPurchase ?? 1).eq((poItem.purchasePrice ?? poItem.unitPrice).mul(line.unitsPerPurchase ?? 1))))) throw new HttpError(403, "Giá thực nhận khác đơn đã duyệt; cần chủ cửa hàng đối chiếu và nhận đợt này.");
      const count = (counts.get(poItem.id) ?? 0) + line.receivedQty;
      if (count + poItem.receivedQty > poItem.orderedQty) throw new HttpError(400, "Received quantity exceeds remaining ordered quantity.");
      counts.set(poItem.id, count);
      const variant = variants.find((item) => item.id === poItem.variantId);
      if (!variant?.isActive || variant.isLockedForAudit) throw new HttpError(409, "SKU inactive or locked for audit.");
      if (variant.template.hasLotTracking) {
        if (!line.lotNumber || !line.expirationDate) throw new HttpError(400, "Lot-tracked SKU requires lotNumber and expirationDate.");
        assertUsableLot(line.expirationDate);
      } else if (line.lotNumber || line.manufacturingDate || line.expirationDate) throw new HttpError(400, "SKU does not use lot tracking.");
      else if (line.returnTerms) throw new HttpError(400, "Điều kiện đổi trả cận date chỉ áp dụng cho sản phẩm theo dõi lô.");
    }
    // The terms each lot line will be received on, shown for confirmation and signed into the draft as stated values.
    const variantOf = (line: { poItemId: string }) => order.purchaseOrderItems.find((item) => item.id === line.poItemId)!.variantId;
    const lotTracked = (line: { poItemId: string }) => Boolean(variants.find((item) => item.id === variantOf(line))?.template.hasLotTracking);
    const policies = await supplierPolicies(prisma, businessId, order.supplierId, input.items.filter(lotTracked).map(variantOf));
    const orderedOf = (line: { poItemId: string }) => order.purchaseOrderItems.find((item) => item.id === line.poItemId)!.orderedQty;
    const sellingPriceSnapshot = await previewReceiptSellingPrices(prisma, businessId, order.supplierId,
      input.items.map(line => ({ variantId: variantOf(line), quantity: line.receivedQty, amount: purchaseAmount(line, line.receivedQty, line.actualCost) })));
    const receipt = {
      receiptCode: input.receiptCode, paidAmount: input.paidAmount.toFixed(2),
      ...(input.paidAmount.gt(0) ? { initialPayment: body.initialPayment } : {}),
      receivedAt: input.receivedAt.toISOString(), deliveryReference: input.deliveryReference, deliveryNote: input.deliveryNote,
      ...(input.photoManifest.length ? { photoManifest: input.photoManifest } : {}),
      ...(body.shiftId === undefined ? {} : { shiftId: uuid(body.shiftId, "shiftId") }),
      // Token có thể đọc được: nhân viên chỉ nhận dấu phiên bản để kiểm tra
      // thay đổi khi xác nhận, không nhận chính sách giá/lợi nhuận của chủ.
      ...(owner ? { sellingPriceSnapshot } : {
        sellingPriceVersions: sellingPriceSnapshot.map(({ variantId, fingerprint }) => ({ variantId, fingerprint })),
      }),
      items: input.items.map(({ returnTerms, ...item }) => ({
        ...item, actualCost: item.actualCost.toFixed(2), purchasePrice: item.purchasePrice?.toFixed(2) ?? null, manufacturingDate: item.manufacturingDate?.toISOString().slice(0, 10), expirationDate: item.expirationDate?.toISOString().slice(0, 10),
        ...(lotTracked(item) ? returnTermsJson(lineTerms(returnTerms, policies.get(variantOf(item)), orderedOf(item))) : {}),
      })),
    };
    const expiresAt = Date.now() + 60 * 60 * 1000;
    const token = signDraft({ version: 1, businessId, authUserId, orderId: id, orderFingerprint: orderFingerprint(order), expiresAt, receipt });
    return { status: "DRAFT", persisted: false, draftToken: token, expiresAt: new Date(expiresAt).toISOString(), receipt, totalAmount: input.totalAmount.toFixed(2), debtAmount: input.totalAmount.minus(input.paidAmount).toFixed(2) };
  }

  async confirm(businessId: string, authUserId: string, orderId: string, value: unknown, files: Express.Multer.File[] = []) {
    const id = uuid(orderId, "orderId");
    const draft = verifyDraft(object(value).draftToken, businessId, authUserId, id);
    let sellingPriceChoices = object(value).sellingPriceChoices;
    if (typeof sellingPriceChoices === "string") {
      try { sellingPriceChoices = JSON.parse(sellingPriceChoices); }
      catch { throw new HttpError(400, "Lựa chọn giá bán không hợp lệ."); }
    }
    const photos = await saveReceiptPhotos(businessId, id, parsePhotoManifest(draft.receipt.photoManifest), files);
    // Compare the preview inside the same serializable transaction that receives stock.
    try {
      return await purchasesWriteService.receiveOrder(businessId, authUserId, id,
        { ...draft.receipt, ...(sellingPriceChoices === undefined ? {} : { sellingPriceChoices }) }, draft.orderFingerprint, photos);
    } catch (error) {
      await cleanFailedReceiptPhotos(businessId, String(draft.receipt.receiptCode), photos);
      throw error;
    }
  }
}

export const purchasesDraftsService = new PurchasesDraftsService();

import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { money, object } from "./purchases.input";
import { uuid } from "./purchases.query";
import { actor, atomic, ownerActor, changeDebt } from "./purchases-transaction";
import { actualTime, optionalText, requiredText } from "./purchase-evidence";
import { lockSupplier, supplierLedgerReady } from "./supplier-debt";
import { storedPaymentEvidence, type PaymentEvidence } from "./payment-evidence";

export type SupplierPaymentInput = { paymentRequestId: string; paidAt: Date; paymentMethod: "CASH" | "BANK_TRANSFER"; cashSource?: "SHIFT" | "OUTSIDE_SHIFT" | null; paymentReference: string | null; recipient: string | null; bankSource: string | null; evidence: PaymentEvidence[] };

// Cash payments outside a register shift have a cash voucher and no register transaction.
export function paymentCashSource(payment: { paymentMethod?: string | null; cashTransactionId?: string | null; legacy?: boolean }) {
  if (payment.paymentMethod !== "CASH") return null;
  if (payment.cashTransactionId) return "SHIFT";
  return payment.legacy ? null : "OUTSIDE_SHIFT";
}
/** The selected proofs must be in the signed receipt manifest and in the verified uploads at commit. */
export function initialPaymentProofs<T extends { sha256: string }>(body: Record<string, unknown>, photos: T[]): T[] {
  const hashes = body.evidencePhotoHashes ?? [];
  if (!Array.isArray(hashes) || hashes.length > 5 || hashes.some(h => typeof h !== "string" || !/^[a-f0-9]{64}$/.test(h)) || new Set(hashes).size !== hashes.length || hashes.some(h => !photos.some(p => p.sha256 === h))) throw new HttpError(400, "Chọn đúng tối đa 5 ảnh minh chứng khoản trả trong bộ ảnh phiếu nhận.");
  return hashes.map(h => photos.find(p => p.sha256 === h)!);
}
export function parseSupplierPayment(body: Record<string, unknown>, evidence: PaymentEvidence[] = []): SupplierPaymentInput {
  if (body.paymentMethod !== "CASH" && body.paymentMethod !== "BANK_TRANSFER") throw new HttpError(400, "Chọn tiền mặt hoặc chuyển khoản.");
  const cashSource = body.paymentMethod === "CASH" ? body.cashSource ?? "SHIFT" : null;
  if (cashSource !== null && cashSource !== "SHIFT" && cashSource !== "OUTSIDE_SHIFT") throw new HttpError(400, "Chọn tiền mặt từ ca hoặc tiền mặt có sẵn ngoài ca.");
  if (body.paymentMethod === "BANK_TRANSFER" && body.cashSource != null) throw new HttpError(400, "Chuyển khoản không dùng nguồn tiền mặt.");
  const paymentReference = optionalText(body.paymentReference, "paymentReference", 255), recipient = optionalText(body.recipient, "recipient", 255), bankSource = body.paymentMethod === "BANK_TRANSFER" ? optionalText(body.bankSource, "bankSource", 255) : null;
  if (!paymentReference && !evidence.length) throw new HttpError(400, "Cần biên nhận hoặc căn cứ đối chiếu khoản trả.");
  if (body.paymentMethod === "BANK_TRANSFER" && (!bankSource || !paymentReference || !evidence.length)) throw new HttpError(400, "Chuyển khoản cần tài khoản nguồn, mã giao dịch và ảnh chứng từ.");
  return { paymentRequestId: uuid(body.paymentRequestId, "paymentRequestId"), paidAt: actualTime(body.paidAt, "paidAt"), paymentMethod: body.paymentMethod, cashSource, paymentReference, recipient, bankSource, evidence };
}

export async function recordSupplierPayment(tx: Prisma.TransactionClient, businessId: string, userId: string, receiptId: string, amount: Prisma.Decimal, requestedShiftId: unknown, input: SupplierPaymentInput) {
  if (amount.eq(0)) return;
  money(amount.toFixed(2), "payment transaction amount", 14);
  const receipt = await tx.purchaseReceipt.findFirst({ where: { id: receiptId, businessId }, select: { supplierId: true } });
  if (!receipt) throw new HttpError(404, "Không tìm thấy phiếu nhận.");
  let cashTransactionId: string | null = null;
  if (input.paymentMethod === "CASH" && (input.cashSource ?? "SHIFT") === "SHIFT") {
    const shiftId = requestedShiftId === undefined ? undefined : uuid(requestedShiftId, "shiftId");
    const shift = await tx.cashShift.findFirst({ where: { id: shiftId, businessId, userId, status: "OPEN" }, orderBy: [{ openedAt: "desc" }, { id: "desc" }] });
    if (!shift) throw new HttpError(409, "Mở ca tiền mặt của bạn trước khi ghi khoản chi NCC.");
    if (shift.openedAt && input.paidAt.getTime() < Math.floor(shift.openedAt.getTime() / 60000) * 60000) throw new HttpError(409, "Khoản tiền mặt không thuộc thời gian ca hiện tại; cần đối chiếu ca gốc.");
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM cash_shifts WHERE id=${shift.id}::uuid AND business_id=${businessId}::uuid AND user_id=${userId}::uuid AND status='OPEN' FOR UPDATE`;
    if (!locked.length) throw new HttpError(409, "Ca tiền mặt đã đóng.");
    const movements = await tx.cashTransaction.findMany({ where: { businessId, shiftId: shift.id } });
    const available = movements.reduce((n, m) => m.transactionType === "IN" ? n.plus(m.amount) : n.minus(m.amount), shift.openingCash);
    if (available.lt(amount)) throw new HttpError(409, "Tiền mặt trong ca không đủ chi. Nếu dùng tiền mặt có sẵn ngoài ca, quay lại và chọn đúng nguồn tiền; nếu chi từ ca, cần ghi nhận bổ sung quỹ.");
    const cash = await tx.cashTransaction.create({ data: { businessId, shiftId: shift.id, transactionType: "OUT", category: "SUPPLIER_PAYMENT", amount, refDocType: "PURCHASE_RECEIPT", refDocId: receiptId, createdBy: userId, paymentRequestId: input.paymentRequestId, paidAt: input.paidAt, paymentMethod: "CASH", paymentReference: input.paymentReference, recipientOrPayer: input.recipient } });
    cashTransactionId = cash.id;
  }
  const { cashSource, ...storedInput } = input;
  // This is a cashbook projection, never a second payment/allocation.
  const voucher = await tx.cashVoucher.create({ data: { businessId, fundType: input.paymentMethod === "CASH" ? "CASH" : "BANK", direction: "OUT", code: `NCC-${input.paymentRequestId}`, category: "SUPPLIER_PAYMENT", amount, recipientOrPayer: input.recipient, notes: `${cashSource === "OUTSIDE_SHIFT" ? "Tiền mặt có sẵn ngoài ca · " : ""}${input.paymentReference ?? "Có ảnh biên nhận"}${input.bankSource ? ` · Nguồn: ${input.bankSource}` : ""}`, createdBy: userId } });
  return tx.supplierPayment.create({ data: { businessId, supplierId: receipt.supplierId, receiptId, amount, ...storedInput, evidence: input.evidence as unknown as Prisma.InputJsonArray, createdBy: userId, cashTransactionId, cashVoucherId: voucher.id } });
}

export class PurchasesPaymentsService {
  async openShift(businessId: string, authUserId: string, value: unknown) {
    const body = object(value), openingCash = money(body.openingCash ?? 0, "openingCash");
    return atomic(async tx => {
      const userId = await actor(tx, authUserId);
      const existing = await tx.cashShift.findFirst({ where: { businessId, userId, status: "OPEN" } });
      return existing ?? tx.cashShift.create({ data: { businessId, userId, openingCash, status: "OPEN" } });
    });
  }
  async getOpenShift(businessId: string, authUserId: string) {
    const user = await prisma.user.findUnique({ where: { authUserId } });
    if (user?.status !== "ACTIVE") throw new HttpError(403, "Active user required.");
    return prisma.cashShift.findFirst({ where: { businessId, userId: user.id, status: "OPEN" }, orderBy: [{ openedAt: "desc" }, { id: "desc" }] });
  }
  async history(businessId: string, receiptId: string) {
    const id = uuid(receiptId, "receiptId"), ready = await supplierLedgerReady();
    return prisma.$transaction(async tx => {
      const receipt = await tx.purchaseReceipt.findFirst({ where: { id, businessId }, select: { paidAmount: true } });
      if (!receipt) throw new HttpError(404, "Purchase receipt not found.");
      if (!ready) {
        const items = await tx.cashTransaction.findMany({ where: { businessId, refDocType: "PURCHASE_RECEIPT", refDocId: id, category: "SUPPLIER_PAYMENT", transactionType: "OUT" }, include: { createdByUser: { select: { id: true, fullName: true } } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
        const recorded = items.reduce((n, p) => n.plus(p.amount), new Prisma.Decimal(0));
        return { receiptId: id, supplierLedgerAvailable: false, paidAmount: receipt.paidAmount.toFixed(2), recordedPaymentAmount: recorded.toFixed(2), untrackedPaidAmount: receipt.paidAmount.minus(recorded).toFixed(2), historyComplete: receipt.paidAmount.eq(recorded), items: items.map(p => ({ ...p, legacy: true, status: "POSTED", evidenceCount: 0, verification: "LEGACY_UNKNOWN" })) };
      }
      const rows = await tx.supplierPayment.findMany({ where: { businessId, receiptId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      const users = await tx.user.findMany({ where: { id: { in: [...new Set(rows.flatMap(p => [p.createdBy, ...(p.reversedBy ? [p.reversedBy] : [])]))] } }, select: { id: true, fullName: true } });
      const recorded = rows.filter(p => p.status === "POSTED").reduce((n, p) => n.plus(p.amount), new Prisma.Decimal(0));
      return { receiptId: id, supplierLedgerAvailable: true, paidAmount: receipt.paidAmount.toFixed(2), recordedPaymentAmount: recorded.toFixed(2), untrackedPaidAmount: receipt.paidAmount.minus(recorded).toFixed(2), historyComplete: receipt.paidAmount.eq(recorded), items: rows.map(({ evidence, ...p }) => ({ ...p, cashSource: paymentCashSource(p), evidenceCount: storedPaymentEvidence(evidence).length, verification: p.legacy ? "LEGACY_UNKNOWN" : "OWNER_CONFIRMED_MANUAL", createdByUser: users.find(u => u.id === p.createdBy), reversedByUser: users.find(u => u.id === p.reversedBy) })) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }
  async reverse(businessId: string, authUserId: string, paymentId: string, value: unknown) {
    const id = uuid(paymentId, "paymentId"), body = object(value), reason = requiredText(body.reason, "reason", 1000);
    return atomic(async tx => {
      const userId = await ownerActor(tx, businessId, authUserId);
      const payment = await tx.supplierPayment.findFirst({ where: { id, businessId } });
      if (!payment) throw new HttpError(404, "Không tìm thấy khoản trả.");
      await lockSupplier(tx, businessId, payment.supplierId);
      if (payment.status === "REVERSED") return { id, repeated: true };
      const receipt = await tx.purchaseReceipt.findFirst({ where: { id: payment.receiptId, businessId, status: "RECEIVED" } });
      if (!receipt || receipt.paidAmount.lt(payment.amount)) throw new HttpError(409, "Cần đối chiếu số đã trả trước khi đảo.");
      if (await tx.supplierCreditTransfer.count({ where: { businessId, sourceReceiptId: receipt.id } })) throw new HttpError(409, "Phiếu đã chuyển tín dụng. Cần đối chiếu bù trừ trước khi đảo khoản trả.");
      let reversalCashTransactionId: string | null = null;
      if (payment.cashTransactionId) {
        const cash = await tx.cashTransaction.findFirst({ where: { id: payment.cashTransactionId, businessId } });
        const shift = cash && await tx.cashShift.findFirst({ where: { id: cash.shiftId, businessId, userId, status: "OPEN" } });
        if (!shift) throw new HttpError(409, "Chỉ đảo khoản ghi sai tiền mặt khi ca gốc của bạn còn mở. Ca đã đóng cần quy trình điều chỉnh riêng.");
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM cash_shifts WHERE id=${shift.id}::uuid AND status='OPEN' FOR UPDATE`;
        if (!locked.length) throw new HttpError(409, "Ca tiền mặt đã đóng.");
        const correction = await tx.cashTransaction.create({ data: { businessId, shiftId: shift.id, transactionType: "IN", category: "SUPPLIER_PAYMENT_REVERSAL", amount: payment.amount, refDocType: "SUPPLIER_PAYMENT_REVERSAL", refDocId: id, createdBy: userId, notes: `Đảo khoản ghi sai: ${reason}`, paymentRequestId: randomUUID(), paidAt: new Date(), paymentMethod: "CASH" } });
        reversalCashTransactionId = correction.id;
      }
      if (payment.cashVoucherId) await tx.cashVoucher.update({ where: { id: payment.cashVoucherId }, data: { status: "CANCELLED" } });
      await tx.supplierPayment.update({ where: { id }, data: { status: "REVERSED", reversedAt: new Date(), reversedBy: userId, reversalReason: reason, reversalCashTransactionId } });
      await tx.purchaseReceipt.update({ where: { id: receipt.id }, data: { paidAmount: receipt.paidAmount.minus(payment.amount), paymentCount: receipt.paymentCount == null ? null : Math.max(0, receipt.paymentCount - 1) } });
      await changeDebt(tx, businessId, payment.supplierId, payment.amount);
      return { id, reversed: true };
    });
  }
}
export const purchasesPaymentsService = new PurchasesPaymentsService();

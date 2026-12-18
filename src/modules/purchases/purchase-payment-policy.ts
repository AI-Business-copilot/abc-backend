import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";

export type PaymentPolicy = { paymentPolicy: "FULL_ON_RECEIPT" | "INSTALLMENTS" | null; maxPayments: number | null };
export type PolicySource = { paymentPolicy?: string | null; maxPayments?: number | null };
// Recalculate the tier from the debt remaining before this payment.
export function supplierPaymentMinimum(outstanding: Prisma.Decimal) {
  if (outstanding.lte(100000)) return Prisma.Decimal.max(0, outstanding);
  const minimum = outstanding.gte(20000000) ? 5000000 : outstanding.gte(10000000) ? 1000000 : outstanding.gte(2000000) ? 500000 : outstanding.gte(1000000) ? 100000 : 50000;
  return Prisma.Decimal.min(minimum, outstanding);
}

export function assertSupplierPaymentMinimum(amount: Prisma.Decimal, outstanding: Prisma.Decimal) {
  if (amount.eq(0) || amount.eq(outstanding)) return;
  const minimum = supplierPaymentMinimum(outstanding);
  if (amount.lt(minimum)) throw new HttpError(400, `Khoản trả từng phần phải từ ${minimum.toNumber().toLocaleString("vi-VN")}đ/lần; nếu nợ còn thấp hơn mức này thì trả hết để tất toán.`);
}

export function parsePaymentPolicy(mode: unknown, maximum: unknown, required = false): PaymentPolicy {
  if (mode === undefined || mode === null || mode === "") {
    if (required || maximum != null) throw new HttpError(400, "Chọn quy tắc thanh toán theo số tiền thực tế hoặc trả nhiều lần có giới hạn.");
    return { paymentPolicy: null, maxPayments: null };
  }
  if (mode === "FULL_ON_RECEIPT") {
    if (maximum != null) throw new HttpError(400, "Thanh toán theo số tiền thực tế không dùng số lần trả tối đa.");
    return { paymentPolicy: mode, maxPayments: null };
  }
  if (mode !== "INSTALLMENTS" || typeof maximum !== "number" || !Number.isInteger(maximum) || maximum < 1 || maximum > 1000) throw new HttpError(400, "Số lần trả tối đa cho mỗi phiếu nhận phải là số nguyên từ 1 đến 1000.");
  return { paymentPolicy: mode, maxPayments: maximum };
}

export function paymentPolicyText(policy: PolicySource) {
  // Keep the existing stored code compatible; the revised rule permits partial payment and debt.
  if (policy.paymentPolicy === "FULL_ON_RECEIPT") return "Thanh toán theo số tiền thực tế, được ghi nợ phần còn lại; mức trả tối thiểu theo nợ còn lại, luôn được trả hết nợ.";
  if (policy.paymentPolicy === "INSTALLMENTS") return `Mỗi phiếu nhận được thanh toán tối đa ${policy.maxPayments} lần; lần cuối phải trả hết nợ còn lại. Khoản trả ngay khi nhận tính là lần 1.`;
  return "Đơn cũ chưa có quy tắc giới hạn số lần trả.";
}

export function assertReceiptPayment(policy: PolicySource, total: Prisma.Decimal, paid: Prisma.Decimal) {
  if (policy.paymentPolicy === "INSTALLMENTS") {
    parsePaymentPolicy(policy.paymentPolicy, policy.maxPayments, true);
    if (policy.maxPayments === 1 && paid.gt(0) && !paid.eq(total)) throw new HttpError(409, "Phiếu chỉ được trả 1 lần; khoản trả ngay phải thanh toán đủ hoặc để 0 để trả đủ sau.");
  }
  // Historical orders without a recorded policy retain their original agreement.
  if (policy.paymentPolicy) assertSupplierPaymentMinimum(paid, total);
}

export function assertInstallment(policy: PolicySource, count: number | null | undefined, newPaid: Prisma.Decimal, payableTotal: Prisma.Decimal, previousPaid = new Prisma.Decimal(0)) {
  if (!policy.paymentPolicy) return; // Preserve historical agreements; never infer a rule from free text.
  parsePaymentPolicy(policy.paymentPolicy, policy.maxPayments, true);
  if (policy.paymentPolicy === "FULL_ON_RECEIPT") {
    assertSupplierPaymentMinimum(newPaid.minus(previousPaid), payableTotal.minus(previousPaid));
    return;
  }
  if (count == null) throw new HttpError(409, "Chưa xác định được số lần đã trả của phiếu. Cần đối chiếu trước khi ghi thêm khoản trả.");
  if (count >= policy.maxPayments!) throw new HttpError(409, "Phiếu đã dùng hết số lần thanh toán được thỏa thuận.");
  if (count + 1 === policy.maxPayments && !newPaid.eq(payableTotal)) throw new HttpError(409, "Đây là lần thanh toán cuối theo thỏa thuận; phải trả hết số nợ còn lại sau giảm trừ.");
  assertSupplierPaymentMinimum(newPaid.minus(previousPaid), payableTotal.minus(previousPaid));
}

export function assertCorrectedDebt(policy: PolicySource, count: number | null | undefined, total: Prisma.Decimal, paid: Prisma.Decimal) {
  if (!total.gt(paid)) return;
  if (policy.paymentPolicy === "INSTALLMENTS" && (count == null || count >= policy.maxPayments!)) throw new HttpError(409, "Điều chỉnh tạo thêm nợ sau khi đã hết số lần trả theo thỏa thuận. Cần xử lý bằng nghiệp vụ điều chỉnh/thỏa thuận riêng.");
}

import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";

export type PaymentPolicy = { paymentPolicy: "FULL_ON_RECEIPT" | "INSTALLMENTS" | null; maxPayments: number | null };
export type PolicySource = { paymentPolicy?: string | null; maxPayments?: number | null };

export function parsePaymentPolicy(mode: unknown, maximum: unknown, required = false): PaymentPolicy {
  if (mode === undefined || mode === null || mode === "") {
    if (required || maximum != null) throw new HttpError(400, "Chọn quy tắc thanh toán: trả đủ khi nhận hoặc trả nhiều lần có giới hạn.");
    return { paymentPolicy: null, maxPayments: null };
  }
  if (mode === "FULL_ON_RECEIPT") {
    if (maximum != null) throw new HttpError(400, "Trả đủ khi nhận hàng không dùng số lần trả tối đa.");
    return { paymentPolicy: mode, maxPayments: null };
  }
  if (mode !== "INSTALLMENTS" || typeof maximum !== "number" || !Number.isInteger(maximum) || maximum < 1 || maximum > 1000) throw new HttpError(400, "Số lần trả tối đa cho mỗi phiếu nhận phải là số nguyên từ 1 đến 1000.");
  return { paymentPolicy: mode, maxPayments: maximum };
}

export function paymentPolicyText(policy: PolicySource) {
  if (policy.paymentPolicy === "FULL_ON_RECEIPT") return "Thanh toán đủ khi nhận từng đợt hàng.";
  if (policy.paymentPolicy === "INSTALLMENTS") return `Mỗi phiếu nhận được thanh toán tối đa ${policy.maxPayments} lần; lần cuối phải trả hết nợ còn lại. Khoản trả ngay khi nhận tính là lần 1.`;
  return "Đơn cũ chưa có quy tắc giới hạn số lần trả.";
}

export function assertReceiptPayment(policy: PolicySource, total: Prisma.Decimal, paid: Prisma.Decimal) {
  if (policy.paymentPolicy === "FULL_ON_RECEIPT" && !paid.eq(total)) throw new HttpError(409, "Đơn yêu cầu trả đủ khi nhận: khoản trả ngay phải bằng toàn bộ tiền hàng của đợt nhận này.");
  if (policy.paymentPolicy === "INSTALLMENTS") {
    parsePaymentPolicy(policy.paymentPolicy, policy.maxPayments, true);
    if (policy.maxPayments === 1 && paid.gt(0) && !paid.eq(total)) throw new HttpError(409, "Phiếu chỉ được trả 1 lần; khoản trả ngay phải thanh toán đủ hoặc để 0 để trả đủ sau.");
  }
}

export function assertInstallment(policy: PolicySource, count: number | null | undefined, newPaid: Prisma.Decimal, payableTotal: Prisma.Decimal) {
  if (!policy.paymentPolicy) return; // Preserve historical agreements; never infer a rule from free text.
  parsePaymentPolicy(policy.paymentPolicy, policy.maxPayments, true);
  if (policy.paymentPolicy === "FULL_ON_RECEIPT") {
    if (!newPaid.eq(payableTotal)) throw new HttpError(409, "Theo thỏa thuận, khoản còn nợ phải được trả đủ trong một lần.");
    return;
  }
  if (count == null) throw new HttpError(409, "Chưa xác định được số lần đã trả của phiếu. Cần đối chiếu trước khi ghi thêm khoản trả.");
  if (count >= policy.maxPayments!) throw new HttpError(409, "Phiếu đã dùng hết số lần thanh toán được thỏa thuận.");
  if (count + 1 === policy.maxPayments && !newPaid.eq(payableTotal)) throw new HttpError(409, "Đây là lần thanh toán cuối theo thỏa thuận; phải trả hết số nợ còn lại sau giảm trừ.");
}

export function assertCorrectedDebt(policy: PolicySource, count: number | null | undefined, total: Prisma.Decimal, paid: Prisma.Decimal) {
  if (!total.gt(paid)) return;
  if (policy.paymentPolicy === "FULL_ON_RECEIPT" || (policy.paymentPolicy === "INSTALLMENTS" && (count == null || count >= policy.maxPayments!))) throw new HttpError(409, "Điều chỉnh tạo thêm nợ sau khi đã hết số lần trả theo thỏa thuận. Cần xử lý bằng nghiệp vụ điều chỉnh/thỏa thuận riêng.");
}

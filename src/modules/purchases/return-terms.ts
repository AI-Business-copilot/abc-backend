import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";
import { appliedPolicies, MAX_DAYS_LEFT, type AppliedPolicy } from "./return-policy";

/**
 * The near-expiry return terms a received lot line keeps: whether the supplier takes the lot back, the share of its cost
 * refunded, the days-left window it can go back in, and the policy's minimum order when the line was received.
 * `returnable` null means nothing was stated; the shop treats that as no return. A window is only kept on a returnable
 * line; a returnable line with no window (received before windows were kept) can go back from the handling mark on.
 */
export type ReturnTerms = {
  nearExpiryReturnable: boolean | null;
  nearExpiryRefundPct: Prisma.Decimal | null;
  nearExpiryMinDays: number | null;
  nearExpiryMaxDays: number | null;
  nearExpiryMinOrderQty: number | null;
};

export const RETURN_TERM_FIELDS = ["nearExpiryReturnable", "nearExpiryRefundPct", "nearExpiryMinDays", "nearExpiryMaxDays"] as const;

const PERCENT = /^\d{1,3}(\.\d{1,2})?$/;
const NOT_STATED: ReturnTerms = { nearExpiryReturnable: null, nearExpiryRefundPct: null, nearExpiryMinDays: null, nearExpiryMaxDays: null, nearExpiryMinOrderQty: null };

function days(value: unknown, label: string): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_DAYS_LEFT) {
    throw new HttpError(400, `${label} phải là số nguyên từ 0 đến ${MAX_DAYS_LEFT}.`);
  }
  return value;
}

/**
 * Reads terms a person states on one line (receiving or a received line). Undefined when no field is sent: the line
 * then takes the supplier's policy. Yes needs a refund of 0-100%; the window is optional (left out, the policy's
 * window applies) but must be min <= max when given. No or not stated carry nothing else.
 */
export function parseReturnTerms(body: Record<string, unknown>): ReturnTerms | undefined {
  if (RETURN_TERM_FIELDS.every((field) => body[field] === undefined)) return undefined;
  const returnable = body.nearExpiryReturnable;
  const refund = body.nearExpiryRefundPct;
  if (returnable !== null && typeof returnable !== "boolean") throw new HttpError(400, "Điều kiện đổi trả cận date không hợp lệ.");
  const minDays = days(body.nearExpiryMinDays, "Số ngày còn hạn tối thiểu để trả");
  const maxDays = days(body.nearExpiryMaxDays, "Số ngày còn hạn tối đa để trả");
  if (returnable !== true) {
    if ((refund !== undefined && refund !== null && refund !== "") || minDays !== null || maxDays !== null) {
      throw new HttpError(400, "Chỉ nhập tỷ lệ hoàn và số ngày được trả khi nhà cung cấp nhận trả hàng cận date.");
    }
    return { ...NOT_STATED, nearExpiryReturnable: returnable, nearExpiryMinOrderQty: returnable === false ? minOrder(body) : null };
  }
  if ((typeof refund !== "number" && typeof refund !== "string") || !PERCENT.test(String(refund)) || Number(refund) > 100) {
    throw new HttpError(400, "Tỷ lệ hoàn khi trả hàng cận date phải từ 0 đến 100%, tối đa 2 chữ số thập phân.");
  }
  if ((minDays === null) !== (maxDays === null)) throw new HttpError(400, "Hãy nhập đủ lô được trả khi còn từ bao nhiêu đến bao nhiêu ngày.");
  if (minDays !== null && maxDays !== null && minDays > maxDays) throw new HttpError(400, `Số ngày còn hạn tối thiểu (${minDays}) không được lớn hơn tối đa (${maxDays}).`);
  return { nearExpiryReturnable: true, nearExpiryRefundPct: new Prisma.Decimal(refund), nearExpiryMinDays: minDays, nearExpiryMaxDays: maxDays, nearExpiryMinOrderQty: minOrder(body) };
}

/**
 * The policy's minimum order a line was checked against. It only records why a line is or is not returnable, so it is
 * read when a signed receipt draft sends it back and never changes what the line is received on.
 */
function minOrder(body: Record<string, unknown>): number | null {
  const value = body.nearExpiryMinOrderQty;
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_147_483_647 ? value : null;
}

/** The terms as an API sends them: numbers as numbers. */
export const returnTermsJson = (terms: ReturnTerms) => ({
  nearExpiryReturnable: terms.nearExpiryReturnable,
  nearExpiryRefundPct: terms.nearExpiryRefundPct === null ? null : Number(terms.nearExpiryRefundPct),
  nearExpiryMinDays: terms.nearExpiryMinDays,
  nearExpiryMaxDays: terms.nearExpiryMaxDays,
  nearExpiryMinOrderQty: terms.nearExpiryMinOrderQty,
});

/**
 * What a line received on `policy` keeps. The policy is applied as it stands when the goods come in: a line whose
 * purchase order asked for fewer units than the policy's minimum order is not returnable, and keeps that minimum so the
 * screens can say why.
 */
export function termsFromPolicy(policy: AppliedPolicy | undefined, orderedQty: number | null): ReturnTerms {
  if (!policy) return NOT_STATED;
  if (!policy.returnable) return { ...NOT_STATED, nearExpiryReturnable: false };
  if (policy.minOrderQty !== null && orderedQty !== null && orderedQty < policy.minOrderQty) {
    return { ...NOT_STATED, nearExpiryReturnable: false, nearExpiryMinOrderQty: policy.minOrderQty };
  }
  return {
    nearExpiryReturnable: true, nearExpiryRefundPct: policy.refundPct, nearExpiryMinDays: policy.minDaysLeft,
    nearExpiryMaxDays: policy.maxDaysLeft, nearExpiryMinOrderQty: policy.minOrderQty,
  };
}

/**
 * The terms a line is received on: what the person stated on it, else the policy. A stated yes without a window takes
 * the policy's window when the policy has one.
 */
export function lineTerms(own: ReturnTerms | undefined, policy: AppliedPolicy | undefined, orderedQty: number | null): ReturnTerms {
  if (!own) return termsFromPolicy(policy, orderedQty);
  if (own.nearExpiryReturnable === true && own.nearExpiryMinDays === null && policy?.returnable) {
    return { ...own, nearExpiryMinDays: policy.minDaysLeft, nearExpiryMaxDays: policy.maxDaysLeft };
  }
  return own;
}

/** The policies of the SKUs of one supplier, keyed by SKU. */
export async function supplierPolicies(tx: Prisma.TransactionClient, businessId: string, supplierId: string, variantIds: string[]): Promise<Map<string, AppliedPolicy>> {
  const ids = [...new Set(variantIds)];
  const applied = await appliedPolicies(tx, businessId, ids.map((variantId) => ({ supplierId, variantId })));
  return new Map(ids.flatMap((variantId) => {
    const policy = applied.get(`${supplierId}:${variantId}`);
    return policy ? [[variantId, policy] as const] : [];
  }));
}

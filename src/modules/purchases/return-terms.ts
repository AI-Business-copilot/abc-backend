import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";

/**
 * Near-expiry return terms: whether the supplier takes a lot back once it reaches the shop's handling mark, and the
 * share of its cost it refunds. `returnable` null means the terms were never stated; the shop treats that as no return.
 * The refund share is set exactly when the answer is yes (a database CHECK holds the same rule).
 */
export type ReturnTerms = { nearExpiryReturnable: boolean | null; nearExpiryRefundPct: Prisma.Decimal | null };

const PERCENT = /^\d{1,3}(\.\d{1,2})?$/;

/**
 * Reads the terms from a request body. Undefined when neither field is sent (the caller keeps what it has); otherwise
 * both must agree: yes with a refund of 0-100%, no or not stated without one.
 */
export function parseReturnTerms(body: Record<string, unknown>): ReturnTerms | undefined {
  const returnable = body.nearExpiryReturnable;
  const refund = body.nearExpiryRefundPct;
  if (returnable === undefined && refund === undefined) return undefined;
  if (returnable !== null && typeof returnable !== "boolean") throw new HttpError(400, "Điều kiện đổi trả cận date không hợp lệ.");
  if (returnable !== true) {
    if (refund !== undefined && refund !== null && refund !== "") throw new HttpError(400, "Chỉ nhập tỷ lệ hoàn khi nhà cung cấp nhận trả hàng cận date.");
    return { nearExpiryReturnable: returnable, nearExpiryRefundPct: null };
  }
  if ((typeof refund !== "number" && typeof refund !== "string") || !PERCENT.test(String(refund)) || Number(refund) > 100) {
    throw new HttpError(400, "Tỷ lệ hoàn khi trả hàng cận date phải từ 0 đến 100%, tối đa 2 chữ số thập phân.");
  }
  return { nearExpiryReturnable: true, nearExpiryRefundPct: new Prisma.Decimal(refund) };
}

/** The terms as an API sends them: the refund as a number. */
export const returnTermsJson = (terms: ReturnTerms) => ({
  nearExpiryReturnable: terms.nearExpiryReturnable,
  nearExpiryRefundPct: terms.nearExpiryRefundPct === null ? null : Number(terms.nearExpiryRefundPct),
});

const NOT_STATED: ReturnTerms = { nearExpiryReturnable: null, nearExpiryRefundPct: null };

/** The catalog terms of each SKU from this supplier, for the lines of a receipt that state none themselves. */
export async function catalogReturnTerms(tx: Prisma.TransactionClient, businessId: string, supplierId: string, variantIds: string[]): Promise<Map<string, ReturnTerms>> {
  if (!variantIds.length) return new Map();
  const rows = await tx.supplierProduct.findMany({
    where: { businessId, supplierId, variantId: { in: [...new Set(variantIds)] } },
    select: { variantId: true, nearExpiryReturnable: true, nearExpiryRefundPct: true },
  });
  return new Map(rows.map((row) => [row.variantId, {
    nearExpiryReturnable: row.nearExpiryReturnable ?? null,
    nearExpiryRefundPct: row.nearExpiryReturnable === true ? row.nearExpiryRefundPct ?? null : null,
  }]));
}

export const termsOrCatalog = (own: ReturnTerms | undefined, catalog: ReturnTerms | undefined): ReturnTerms => own ?? catalog ?? NOT_STATED;

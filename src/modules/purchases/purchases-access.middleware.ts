import type { RequestHandler } from "express";

import { canReadFinance } from "../../shared/finance/finance-access";
import { HttpError } from "../../shared/http/http-error";

// Nhân viên chỉ dùng chứng từ mua để lập nháp và nhận hàng. Các API khác
// vẫn cần quyền tài chính, kể cả khi bổ sung route mới vào module mua hàng.
const staffRoutes = [
  { method: "GET", path: /^\/orders(?:\/[0-9a-f-]{36})?\/?$/i },
  { method: "GET", path: /^\/receipts(?:\/[0-9a-f-]{36}(?:\/photos)?)?\/?$/i },
  { method: "GET", path: /^\/suppliers\/?$/i },
  { method: "GET", path: /^\/suppliers\/[0-9a-f-]{36}\/(?:products|return-policies)\/?$/i },
  { method: "POST", path: /^\/orders\/?$/i },
  { method: "PATCH", path: /^\/orders\/[0-9a-f-]{36}\/?$/i },
  { method: "POST", path: /^\/orders\/[0-9a-f-]{36}\/(?:cancel|receipts|receipt-drafts(?:\/confirm)?)\/?$/i },
];

// Giá mua trên chứng từ/danh mục NCC phục vụ kiểm đếm; không trả giá vốn
// tổng hợp, chính sách lợi nhuận, thanh toán hoặc công nợ cho nhân viên.
const financeFields = new Set([
  "costPrice", "inventoryLedger", "vendorReturns", "lastPurchase",
  "sellingPriceSnapshot", "initialPayment", "paymentTerms", "paymentDueDate",
  "paymentDueDays", "paymentPolicy", "maxPayments", "paymentCount",
  "paidAmount", "debtAmount", "storedDebtAmount", "payableAmount",
  "netDebtAmount", "creditAmount", "returnCreditAmount", "creditAppliedAmount",
  "creditTransferredAmount", "unallocatedCreditAmount", "totalDebt",
]);

function operationalResponse(body: unknown): unknown {
  // Chuẩn hóa Date/Decimal bằng chính quy tắc JSON trước khi lọc mọi cấp.
  if (body === undefined) return body;
  return JSON.parse(JSON.stringify(body, (key, value) => financeFields.has(key) ? undefined : value));
}

export const requirePurchaseAccess: RequestHandler = (req, res, next) => {
  if (canReadFinance(res.locals)) return next();

  const codes = (res.locals.permissionCodes as string[] | undefined) ?? [];
  const method = req.method === "HEAD" ? "GET" : req.method;
  if (!codes.includes("inventory.receive") || !staffRoutes.some(route => route.method === method && route.path.test(req.path))) {
    return next(new HttpError(403, "Bạn cần quyền nhận hàng để lập nháp/nhận hàng; các thao tác tài chính dành cho chủ cửa hàng."));
  }

  const json = res.json.bind(res);
  res.json = (body: unknown) => json(operationalResponse(body));
  next();
};

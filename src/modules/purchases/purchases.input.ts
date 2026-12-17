import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";
import { uuid } from "./purchases.query";
import { parseReturnTerms } from "./return-terms";
import { actualTime, optionalText, requiredText } from "./purchase-evidence";
import { parsePhotoManifest } from "./receipt-photo-manifest";
export { requiredText } from "./purchase-evidence";

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "JSON object required.");
  return value as Record<string, unknown>;
}

export function quantity(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) throw new HttpError(400, "Quantity must be a positive 32-bit integer.");
  return value;
}

export function money(value: unknown, name: string, digits = 12): Prisma.Decimal {
  if ((typeof value !== "string" && typeof value !== "number") || !/^\d+(\.\d{1,2})?$/.test(String(value))) throw new HttpError(400, `${name} must be non-negative with at most 2 decimal places.`);
  const amount = new Prisma.Decimal(value);
  if (amount.gte(new Prisma.Decimal(10).pow(digits - 2))) throw new HttpError(400, `${name} exceeds database precision.`);
  return amount;
}

export function date(value: unknown, name: string): Date | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new HttpError(400, `${name} must use YYYY-MM-DD.`);
  const result = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(result.getTime()) || result.toISOString().slice(0, 10) !== value) throw new HttpError(400, `Invalid ${name}.`);
  return result;
}

function items(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 500) throw new HttpError(400, "items must contain 1-500 lines.");
  return value.map(object);
}

export function purchaseToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

export type PurchaseUnits = {
  purchaseUnit?: string | null; purchaseQty?: number | null; unitsPerPurchase?: number | null;
  purchasePrice?: Prisma.Decimal | null; purchaseGroup?: string | null;
  extraQty?: number | null; extraPrice?: Prisma.Decimal | null;
};

export function purchaseAmount(line: PurchaseUnits, baseQty: number, basePrice: Prisma.Decimal) {
  return line.purchaseQty != null && line.purchasePrice != null
    ? line.purchasePrice.mul(line.purchaseQty).plus(line.extraPrice?.mul(line.extraQty ?? 0) ?? 0) : basePrice.mul(baseQty);
}

export function samePurchaseUnits(a: PurchaseUnits, b: PurchaseUnits) {
  return (a.purchaseUnit ?? null) === (b.purchaseUnit ?? null)
    && (a.purchaseQty ?? null) === (b.purchaseQty ?? null)
    && (a.unitsPerPurchase ?? null) === (b.unitsPerPurchase ?? null)
    && (a.purchaseGroup ?? null) === (b.purchaseGroup ?? null)
    && (a.extraQty ?? null) === (b.extraQty ?? null)
    && (a.extraPrice?.toFixed(2) ?? null) === (b.extraPrice?.toFixed(2) ?? null)
    && (a.purchasePrice?.toFixed(2) ?? null) === (b.purchasePrice?.toFixed(2) ?? null);
}

// All conversions are explicit per document line. Never infer them from a lot or packSize.
export function purchaseLine(item: Record<string, unknown>, qtyKey: string, priceKey: string) {
  const group = item.purchaseGroup == null || item.purchaseGroup === "" ? null : requiredText(item.purchaseGroup, "purchaseGroup", 100);
  const hasUnits = ["purchaseUnit", "purchaseQty", "unitsPerPurchase", "purchasePrice"].some(key => item[key] != null);
  const hasExtra = item.extraQty != null || item.extraPrice != null;
  if (hasExtra && (qtyKey !== "orderedQty" || !hasUnits)) throw new HttpError(400, "Hàng lẻ đi kèm cần cùng dòng thùng/lô của đơn mua. Phiếu nhận ghi thành phần thùng và lẻ riêng.");
  const extra = hasExtra ? { extraQty: quantity(item.extraQty), extraPrice: money(item.extraPrice, "extraPrice") } : { extraQty: null, extraPrice: null };
  let units: PurchaseUnits = { purchaseUnit: null, purchaseQty: null, unitsPerPurchase: null, purchasePrice: null, purchaseGroup: group };
  let qty: number;
  let price: Prisma.Decimal;
  if (hasUnits) {
    const purchaseUnit = requiredText(item.purchaseUnit, "purchaseUnit", 50);
    const purchaseQty = item.purchaseQty === 0 && hasExtra ? 0 : quantity(item.purchaseQty);
    const unitsPerPurchase = quantity(item.unitsPerPurchase);
    const purchasePrice = money(item.purchasePrice, "purchasePrice");
    qty = quantity(purchaseQty * unitsPerPurchase + (extra.extraQty ?? 0));
    price = purchasePrice.div(unitsPerPurchase).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (item[qtyKey] !== undefined && quantity(item[qtyKey]) !== qty) throw new HttpError(400, "Số lượng quy đổi không khớp đơn vị mua.");
    if (item[priceKey] !== undefined && !money(item[priceKey], priceKey).eq(price)) throw new HttpError(400, "Đơn giá quy đổi không khớp giá mua.");
    units = { purchaseUnit, purchaseQty, unitsPerPurchase, purchasePrice, purchaseGroup: group, ...(qtyKey === "orderedQty" ? extra : {}) };
  } else {
    qty = quantity(item[qtyKey]); price = money(item[priceKey], priceKey);
    if (qtyKey === "orderedQty") Object.assign(units, extra);
  }
  money(purchaseAmount(units, qty, price).toFixed(2), "subtotal", 14);
  return { qty, price, ...units };
}

export function orderInput(value: unknown) {
  const body = object(value);
  const lines = items(body.items).map((item) => {
    const { qty, price, ...units } = purchaseLine(item, "orderedQty", "unitPrice");
    return { variantId: uuid(item.variantId, "variantId"), orderedQty: qty, unitPrice: price, ...units };
  });
  if (new Set(lines.map((item) => item.variantId)).size !== lines.length) throw new HttpError(400, "Duplicate SKU in purchase order.");
  const orderDate = date(body.orderDate, "orderDate") ?? new Date(`${purchaseToday()}T00:00:00.000Z`);
  if (body.expectedDeliveryDate === undefined || body.expectedDeliveryDate === null || body.expectedDeliveryDate === "") throw new HttpError(400, "Vui lòng chọn ngày giao dự kiến.");
  const expectedDeliveryDate = date(body.expectedDeliveryDate, "expectedDeliveryDate")!;
  if (expectedDeliveryDate < orderDate) throw new HttpError(400, "Ngày giao dự kiến không được trước ngày đặt.");
  money(lines.reduce((sum, line) => sum.plus(purchaseAmount(line, line.orderedQty, line.unitPrice)), new Prisma.Decimal(0)).toFixed(2), "totalAmount", 14);
  return { poCode: requiredText(body.poCode, "poCode", 50), supplierId: uuid(body.supplierId, "supplierId"), orderDate, expectedDeliveryDate, items: lines };
}

export function receiptInput(value: unknown) {
  const body = object(value);
  const receivedAt = body.receivedAt === undefined ? new Date() : actualTime(body.receivedAt, "receivedAt");
  const deliveryReference = optionalText(body.deliveryReference, "căn cứ giao nhận", 255);
  const photoManifest = parsePhotoManifest(body.photoManifest);
  if (!deliveryReference && !photoManifest.length) throw new HttpError(400, "Đính kèm ảnh giao nhận hoặc nhập mã phiếu giao hàng / người giao.");
  const deliveryNote = optionalText(body.deliveryNote, "deliveryNote", 1000);
  const lines = items(body.items).map((item) => {
    const { qty, price, ...units } = purchaseLine(item, "receivedQty", "actualCost");
    const manufacturingDate = date(item.manufacturingDate, "manufacturingDate");
    const expirationDate = date(item.expirationDate, "expirationDate");
    if (manufacturingDate && expirationDate && manufacturingDate > expirationDate) throw new HttpError(400, "Manufacturing date cannot follow expiration date.");
    return {
      poItemId: uuid(item.poItemId, "poItemId"), receivedQty: qty, actualCost: price, ...units,
      lotNumber: item.lotNumber === undefined ? undefined : requiredText(item.lotNumber, "lotNumber", 100),
      manufacturingDate, expirationDate,
      // Undefined: the supplier's catalog terms are copied when the line is received.
      returnTerms: parseReturnTerms(item),
    };
  });
  const totalAmount = lines.reduce((sum, line) => sum.plus(purchaseAmount(line, line.receivedQty, line.actualCost)), new Prisma.Decimal(0));
  money(totalAmount.toFixed(2), "totalAmount", 14);
  const paidAmount = money(body.paidAmount ?? 0, "paidAmount", 14);
  if (paidAmount.gt(totalAmount)) throw new HttpError(400, "Payment cannot exceed receipt total.");
  return { receiptCode: requiredText(body.receiptCode, "receiptCode", 50), receivedAt, deliveryReference, deliveryNote, photoManifest, paidAmount, totalAmount, items: lines };
}

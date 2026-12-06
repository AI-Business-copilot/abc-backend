import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { uuid } from "./purchases.query";

/**
 * A supplier's near-expiry return policy, as the shop types it in from the document the supplier sent. A row with no
 * SKU is the supplier's default for every product; a SKU row overrides it.
 */
/** DAYS_7 / DAYS_14: the last 7 or 14 days up to today; MONTH / YEAR: the calendar month or year. */
export type ReturnCycle = "DAYS_7" | "DAYS_14" | "MONTH" | "YEAR";
export const RETURN_CYCLES: readonly ReturnCycle[] = ["DAYS_7", "DAYS_14", "MONTH", "YEAR"];
export const CYCLE_LABEL: Record<ReturnCycle, string> = { DAYS_7: "7 ngày", DAYS_14: "14 ngày", MONTH: "tháng", YEAR: "năm" };

export type ReturnPolicyInput = {
  variantId: string | null;
  returnable: boolean;
  refundPct: Prisma.Decimal | null;
  minDaysLeft: number | null;
  maxDaysLeft: number | null;
  packSize: number | null;
  minOrderQty: number | null;
  maxReturnQty: number | null;
  returnCycle: ReturnCycle | null;
  documentRef: string | null;
  note: string | null;
};

/** The longest window a policy can state: ten years before the expiry. */
export const MAX_DAYS_LEFT = 3650;
const MAX_UNITS = 1_000_000;
const PERCENT = /^\d{1,3}(\.\d{1,2})?$/;
const FIELDS = ["id", "variantId", "returnable", "refundPct", "minDaysLeft", "maxDaysLeft", "packSize", "minOrderQty", "maxReturnQty", "returnCycle", "documentRef", "note"];

const empty = (value: unknown) => value === undefined || value === null || value === "";

function wholeNumber(value: unknown, where: string, label: string, min: number, max: number): number | null {
  if (empty(value)) return null;
  const number = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof number !== "number" || !Number.isInteger(number) || number < min || number > max) {
    throw new HttpError(400, `${where}: ${label} phải là số nguyên từ ${min.toLocaleString("vi-VN")} đến ${max.toLocaleString("vi-VN")}.`);
  }
  return number;
}

function shortText(value: unknown, where: string, label: string, max: number): string | null {
  if (empty(value)) return null;
  if (typeof value !== "string") throw new HttpError(400, `${where}: ${label} không hợp lệ.`);
  const text = value.trim();
  if (text.length > max) throw new HttpError(400, `${where}: ${label} tối đa ${max} ký tự.`);
  return text || null;
}

/**
 * Reads and checks one policy row. `where` names the row in messages ("Dòng 2"). The rules match the database CHECKs, so
 * a row that passes here is always stored:
 * - yes needs a refund of 0-100% and a window min <= max days left; no carries nothing else;
 * - the minimum order is stated per SKU, with the pack size, as a whole number of packs (12, 24, 36 for packs of 12);
 * - a return cap comes with its cycle.
 */
export function parsePolicyRow(value: unknown, where: string): ReturnPolicyInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, `${where}: dữ liệu không hợp lệ.`);
  const body = value as Record<string, unknown>;
  const unknown = Object.keys(body).find((key) => !FIELDS.includes(key));
  if (unknown) throw new HttpError(400, `${where}: trường ${unknown} không được hỗ trợ.`);
  const variantId = empty(body.variantId) ? null : uuid(body.variantId, "variantId");
  if (typeof body.returnable !== "boolean") throw new HttpError(400, `${where}: hãy chọn nhà cung cấp có nhận trả hàng cận date hay không.`);
  const documentRef = shortText(body.documentRef, where, "số hoặc tên văn bản", 255);
  const note = shortText(body.note, where, "ghi chú", 1000);
  const packSize = wholeNumber(body.packSize, where, "quy cách đóng gói", 1, MAX_UNITS);
  const minOrderQty = wholeNumber(body.minOrderQty, where, "số lượng đặt tối thiểu", 1, MAX_UNITS);
  const maxReturnQty = wholeNumber(body.maxReturnQty, where, "số lượng trả tối đa", 1, MAX_UNITS);
  const cycle = empty(body.returnCycle) ? null : body.returnCycle;
  if (cycle !== null && !RETURN_CYCLES.includes(cycle as ReturnCycle)) throw new HttpError(400, `${where}: chu kỳ trả hàng phải là 7 ngày, 14 ngày, tháng hoặc năm.`);

  if (!body.returnable) {
    const stated = [
      [body.refundPct, "tỷ lệ hoàn"], [body.minDaysLeft, "số ngày còn hạn"], [body.maxDaysLeft, "số ngày còn hạn"],
      [minOrderQty, "số lượng đặt tối thiểu"], [maxReturnQty, "số lượng trả tối đa"], [cycle, "chu kỳ trả hàng"],
    ].find(([field]) => !empty(field));
    if (stated) throw new HttpError(400, `${where}: nhà cung cấp không nhận trả thì không nhập ${stated[1]}.`);
    if (packSize !== null && !variantId) throw new HttpError(400, `${where}: quy cách đóng gói chỉ nhập cho từng sản phẩm.`);
    return { variantId, returnable: false, refundPct: null, minDaysLeft: null, maxDaysLeft: null, packSize, minOrderQty: null, maxReturnQty: null, returnCycle: null, documentRef, note };
  }

  const refund = typeof body.refundPct === "string" ? body.refundPct.trim().replace(",", ".") : body.refundPct;
  if ((typeof refund !== "number" && typeof refund !== "string") || !PERCENT.test(String(refund)) || Number(refund) > 100) {
    throw new HttpError(400, `${where}: tỷ lệ hoàn phải từ 0 đến 100%, tối đa 2 chữ số thập phân.`);
  }
  const minDaysLeft = wholeNumber(body.minDaysLeft, where, "số ngày còn hạn tối thiểu", 0, MAX_DAYS_LEFT);
  const maxDaysLeft = wholeNumber(body.maxDaysLeft, where, "số ngày còn hạn tối đa", 1, MAX_DAYS_LEFT);
  if (minDaysLeft === null || maxDaysLeft === null) throw new HttpError(400, `${where}: hãy nhập lô được trả khi còn từ bao nhiêu đến bao nhiêu ngày trước hạn dùng.`);
  if (minDaysLeft > maxDaysLeft) throw new HttpError(400, `${where}: số ngày còn hạn tối thiểu (${minDaysLeft}) không được lớn hơn tối đa (${maxDaysLeft}).`);
  if (!variantId && (packSize !== null || minOrderQty !== null)) {
    throw new HttpError(400, `${where}: quy cách và số lượng đặt tối thiểu khác nhau theo sản phẩm, hãy nhập ở dòng của từng sản phẩm.`);
  }
  if (minOrderQty !== null) {
    if (packSize === null) throw new HttpError(400, `${where}: hãy nhập quy cách đóng gói (số đơn vị trong 1 lốc/thùng) để kiểm tra số lượng đặt tối thiểu.`);
    if (minOrderQty < packSize || minOrderQty % packSize !== 0) {
      throw new HttpError(400, `${where}: số lượng đặt tối thiểu phải là bội số của quy cách ${packSize} (${[1, 2, 3].map((n) => (n * packSize).toLocaleString("vi-VN")).join(", ")}…).`);
    }
  }
  if ((maxReturnQty === null) !== (cycle === null)) throw new HttpError(400, `${where}: số lượng trả tối đa và chu kỳ (7 ngày/14 ngày/tháng/năm) phải nhập cùng nhau.`);
  return {
    variantId, returnable: true, refundPct: new Prisma.Decimal(String(refund)), minDaysLeft, maxDaysLeft, packSize, minOrderQty,
    maxReturnQty, returnCycle: cycle as ReturnCycle | null, documentRef, note,
  };
}

/** Reads the whole list of a supplier's policies: at most one default row and one row per SKU. */
export function parsePolicyList(value: unknown): ReturnPolicyInput[] {
  if (!Array.isArray(value)) throw new HttpError(400, "Danh sách chính sách đổi trả không hợp lệ.");
  if (value.length > 500) throw new HttpError(400, "Mỗi nhà cung cấp có tối đa 500 dòng chính sách đổi trả.");
  const rows = value.map((row, index) => parsePolicyRow(row, `Chính sách dòng ${index + 1}`));
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    const key = row.variantId ?? "default";
    if (seen.has(key)) {
      throw new HttpError(400, row.variantId
        ? `Chính sách dòng ${index + 1}: sản phẩm này đã có một dòng chính sách khác.`
        : `Chính sách dòng ${index + 1}: chỉ có một dòng áp dụng cho mọi sản phẩm.`);
    }
    seen.add(key);
  });
  return rows;
}

const policyInclude = {
  variant: { select: { id: true, sku: true, isActive: true, template: { select: { name: true, hasLotTracking: true } } } },
} satisfies Prisma.SupplierReturnPolicyInclude;
type PolicyRow = Prisma.SupplierReturnPolicyGetPayload<{ include: typeof policyInclude }>;

/** A policy row as the API sends it: numbers as numbers, the SKU with its product name. */
export function policyJson(row: PolicyRow) {
  return {
    id: row.id,
    variantId: row.variantId,
    variant: row.variant ? { id: row.variant.id, sku: row.variant.sku, productName: row.variant.template.name, isActive: row.variant.isActive } : null,
    returnable: row.returnable,
    refundPct: row.refundPct === null ? null : Number(row.refundPct),
    minDaysLeft: row.minDaysLeft,
    maxDaysLeft: row.maxDaysLeft,
    packSize: row.packSize,
    minOrderQty: row.minOrderQty,
    maxReturnQty: row.maxReturnQty,
    returnCycle: row.returnCycle as ReturnCycle | null,
    documentRef: row.documentRef,
    note: row.note,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listPolicies(businessId: string, supplierId: string, db: Prisma.TransactionClient = prisma) {
  const rows = await db.supplierReturnPolicy.findMany({
    where: { businessId, supplierId },
    include: policyInclude,
    orderBy: [{ variantId: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
  });
  // The default row first, then the SKUs by code.
  rows.sort((a, b) => (a.variantId === null ? -1 : b.variantId === null ? 1 : (a.variant?.sku ?? "").localeCompare(b.variant?.sku ?? "")));
  return rows.map(policyJson);
}

/**
 * Replaces the whole list of a supplier's policies with `rows`: rows left out are removed. Every SKU must be an active,
 * lot-tracked SKU of the shop (only lots can near their expiry).
 */
export async function replacePolicies(tx: Prisma.TransactionClient, businessId: string, supplierId: string, userId: string | null, rows: ReturnPolicyInput[]) {
  const variantIds = rows.flatMap((row) => (row.variantId ? [row.variantId] : []));
  if (variantIds.length) {
    const variants = await tx.productVariant.findMany({
      where: { businessId, id: { in: variantIds } },
      select: { id: true, sku: true, template: { select: { hasLotTracking: true } } },
    });
    const byId = new Map(variants.map((variant) => [variant.id, variant]));
    rows.forEach((row, index) => {
      if (!row.variantId) return;
      const variant = byId.get(row.variantId);
      if (!variant) throw new HttpError(404, `Chính sách dòng ${index + 1}: không tìm thấy sản phẩm trong cửa hàng.`);
      if (!variant.template.hasLotTracking) throw new HttpError(400, `Chính sách dòng ${index + 1}: SKU ${variant.sku} không theo dõi lô và hạn dùng, nên không áp dụng đổi trả cận date.`);
    });
  }
  await tx.supplierReturnPolicy.deleteMany({ where: { businessId, supplierId } });
  if (rows.length) {
    await tx.supplierReturnPolicy.createMany({
      data: rows.map((row) => ({ businessId, supplierId, updatedBy: userId, updatedAt: new Date(), ...row })),
    });
  }
  return listPolicies(businessId, supplierId, tx);
}

/** The policy that applies to one SKU of a supplier: the SKU's own row, else the supplier's default. */
export type AppliedPolicy = {
  returnable: boolean; refundPct: Prisma.Decimal | null; minDaysLeft: number | null; maxDaysLeft: number | null;
  minOrderQty: number | null; maxReturnQty: number | null; returnCycle: ReturnCycle | null; scope: "SKU" | "DEFAULT";
};

/** The applied policy of each (supplier, SKU) pair asked for, keyed `${supplierId}:${variantId}`; pairs with none are left out. */
export async function appliedPolicies(db: Prisma.TransactionClient, businessId: string, pairs: Array<{ supplierId: string; variantId: string }>): Promise<Map<string, AppliedPolicy>> {
  const result = new Map<string, AppliedPolicy>();
  if (!pairs.length) return result;
  const supplierIds = [...new Set(pairs.map((pair) => pair.supplierId))];
  const rows = await db.supplierReturnPolicy.findMany({
    where: { businessId, supplierId: { in: supplierIds }, OR: [{ variantId: null }, { variantId: { in: [...new Set(pairs.map((pair) => pair.variantId))] } }] },
  });
  const own = new Map(rows.filter((row) => row.variantId).map((row) => [`${row.supplierId}:${row.variantId}`, row]));
  const defaults = new Map(rows.filter((row) => !row.variantId).map((row) => [row.supplierId, row]));
  for (const pair of pairs) {
    const key = `${pair.supplierId}:${pair.variantId}`;
    const row = own.get(key) ?? defaults.get(pair.supplierId);
    if (!row) continue;
    result.set(key, {
      returnable: row.returnable, refundPct: row.refundPct, minDaysLeft: row.minDaysLeft, maxDaysLeft: row.maxDaysLeft,
      minOrderQty: row.minOrderQty, maxReturnQty: row.maxReturnQty, returnCycle: row.returnCycle as ReturnCycle | null,
      scope: row.variantId ? "SKU" : "DEFAULT",
    });
  }
  return result;
}

/** The first day (shop calendar) of the cycle `today` falls in: 7 or 14 days back including today, or the month or year. */
export function cycleStart(today: string, cycle: ReturnCycle): string {
  const [year, month] = today.split("-").map(Number);
  if (cycle === "DAYS_7" || cycle === "DAYS_14") {
    const back = cycle === "DAYS_7" ? 6 : 13;
    return new Date(Date.parse(`${today}T00:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10);
  }
  if (cycle === "YEAR") return `${year}-01-01`;
  return `${year}-${String(month).padStart(2, "0")}-01`;
}

/**
 * Units of each (supplier, SKU) already sent back in the current cycle, keyed `${supplierId}:${variantId}:${cycle}`.
 * Every return slip that was not cancelled counts, whatever the reason it was made for.
 */
export async function returnedInCycle(db: Prisma.TransactionClient, businessId: string, today: string, pairs: Array<{ supplierId: string; variantId: string; cycle: ReturnCycle }>): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const groups = new Map<string, { supplierId: string; cycle: ReturnCycle; variantIds: Set<string> }>();
  for (const pair of pairs) {
    const key = `${pair.supplierId}:${pair.cycle}`;
    const group = groups.get(key) ?? { supplierId: pair.supplierId, cycle: pair.cycle, variantIds: new Set<string>() };
    group.variantIds.add(pair.variantId);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const from = new Date(`${cycleStart(today, group.cycle)}T00:00:00+07:00`);
    const rows = await db.vendorReturnItem.groupBy({
      by: ["variantId"],
      where: {
        variantId: { in: [...group.variantIds] },
        return: { businessId, supplierId: group.supplierId, status: { not: "CANCELLED" }, createdAt: { gte: from } },
      },
      _sum: { returnQty: true },
    });
    for (const variantId of group.variantIds) result.set(`${group.supplierId}:${variantId}:${group.cycle}`, 0);
    for (const row of rows) result.set(`${group.supplierId}:${row.variantId}:${group.cycle}`, row._sum.returnQty ?? 0);
  }
  return result;
}

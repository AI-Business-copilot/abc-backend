import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { hasOverride, mergeExpiry, parseOverride, type ExpiryOverride } from "./expiry-thresholds";
import { SETTING_LIMITS } from "./settings";
import { loadInsightSettings } from "./settings-store";

/** The range the screens may offer for each threshold. */
const limits = () => ({
  planDays: { min: SETTING_LIMITS["expiry.planDays"].min, max: SETTING_LIMITS["expiry.planDays"].max },
  discountDays: { min: SETTING_LIMITS["expiry.discountDays"].min, max: SETTING_LIMITS["expiry.discountDays"].max },
  clearanceDays: { min: SETTING_LIMITS["expiry.clearanceDays"].min, max: SETTING_LIMITS["expiry.clearanceDays"].max },
});

const rowOverride = (row: { planDays: number | null; discountDays: number | null; clearanceDays: number | null }): ExpiryOverride => ({
  ...(row.planDays !== null ? { planDays: row.planDays } : {}),
  ...(row.discountDays !== null ? { discountDays: row.discountDays } : {}),
  ...(row.clearanceDays !== null ? { clearanceDays: row.clearanceDays } : {}),
});

/** The thresholds SKUs set for themselves, by SKU; all of the shop's, or only those of `variantIds`. */
export async function loadExpiryOverrides(businessId: string, variantIds?: readonly string[]): Promise<Map<string, ExpiryOverride>> {
  const rows = await prisma.skuExpiryThreshold.findMany({
    where: { businessId, ...(variantIds ? { variantId: { in: [...variantIds] } } : {}) },
    select: { variantId: true, planDays: true, discountDays: true, clearanceDays: true },
  });
  return new Map(rows.map((row) => [row.variantId, rowOverride(row)]));
}

/** A product that tracks lots and can have thresholds of its own. */
async function lotVariant(businessId: string, variantId: string) {
  const variant = await prisma.productVariant.findFirst({
    where: { id: variantId, businessId },
    select: { id: true, sku: true, template: { select: { name: true, hasLotTracking: true } } },
  });
  if (!variant) throw new HttpError(404, "Không tìm thấy sản phẩm trong cửa hàng.");
  if (!variant.template.hasLotTracking) throw new HttpError(400, "Chỉ sản phẩm theo dõi lô mới có mốc hết hạn riêng.");
  return { variantId: variant.id, sku: variant.sku, productName: variant.template.name };
}

const present = (item: { variantId: string; sku: string; productName: string }, override: ExpiryOverride | null, defaults: Awaited<ReturnType<typeof loadInsightSettings>>["expiry"], updatedAt: Date | null = null) => ({
  ...item,
  /** What the SKU set for itself; a missing one is null. */
  override: { planDays: override?.planDays ?? null, discountDays: override?.discountDays ?? null, clearanceDays: override?.clearanceDays ?? null },
  /** What applies to it now: its own, or the shop's. */
  effective: mergeExpiry(defaults, override),
  updatedAt: updatedAt?.toISOString() ?? null,
});

/** Every SKU with thresholds of its own, with what applies to each, and the shop's defaults. */
export async function listSkuThresholds(businessId: string) {
  const [settings, rows] = await Promise.all([
    loadInsightSettings(businessId),
    prisma.skuExpiryThreshold.findMany({ where: { businessId } }),
  ]);
  const variants = await prisma.productVariant.findMany({
    where: { businessId, id: { in: rows.map((row) => row.variantId) } },
    select: { id: true, sku: true, template: { select: { name: true } } },
  });
  const byId = new Map(variants.map((variant) => [variant.id, variant]));
  const items = rows
    .flatMap((row) => {
      const variant = byId.get(row.variantId);
      return variant ? [present({ variantId: row.variantId, sku: variant.sku, productName: variant.template.name }, rowOverride(row), settings.expiry, row.updatedAt)] : [];
    })
    .sort((a, b) => a.productName.localeCompare(b.productName, "vi") || a.sku.localeCompare(b.sku));
  return { defaults: settings.expiry, limits: limits(), items };
}

/** One SKU's thresholds, whether or not it has its own, for the screen that edits them. */
export async function skuThresholdOf(businessId: string, variantId: string) {
  const [item, settings, row] = await Promise.all([
    lotVariant(businessId, variantId),
    loadInsightSettings(businessId),
    prisma.skuExpiryThreshold.findUnique({ where: { businessId_variantId: { businessId, variantId } } }),
  ]);
  return { defaults: settings.expiry, limits: limits(), ...present(item, row ? rowOverride(row) : null, settings.expiry, row?.updatedAt ?? null) };
}

/** Products that track lots and match the search, for choosing which one to give thresholds of its own. */
export async function searchSkuVariants(businessId: string, search: string) {
  const text = search.trim().slice(0, 100);
  const variants = await prisma.productVariant.findMany({
    where: {
      businessId, isActive: true, template: { hasLotTracking: true, isActive: true },
      ...(text ? { OR: [{ sku: { contains: text, mode: "insensitive" } }, { template: { name: { contains: text, mode: "insensitive" } } }] } : {}),
    },
    select: { id: true, sku: true, template: { select: { name: true } } },
    orderBy: [{ template: { name: "asc" } }, { sku: "asc" }],
    take: 8,
  });
  const own = await loadExpiryOverrides(businessId, variants.map((variant) => variant.id));
  return variants.map((variant) => ({ variantId: variant.id, sku: variant.sku, productName: variant.template.name, hasOverride: own.has(variant.id) }));
}

export async function saveSkuThreshold(businessId: string, userId: string, variantId: string, input: unknown) {
  const item = await lotVariant(businessId, variantId);
  const settings = await loadInsightSettings(businessId);
  const override = parseOverride(input, settings.expiry);
  const data = { planDays: override.planDays ?? null, discountDays: override.discountDays ?? null, clearanceDays: override.clearanceDays ?? null, updatedBy: userId, updatedAt: new Date() };
  const row = await prisma.skuExpiryThreshold.upsert({
    where: { businessId_variantId: { businessId, variantId } },
    create: { businessId, variantId, ...data },
    update: data,
  });
  return { defaults: settings.expiry, limits: limits(), ...present(item, rowOverride(row), settings.expiry, row.updatedAt) };
}

/** Takes the thresholds of a SKU away, so the shop's apply again. */
export async function deleteSkuThreshold(businessId: string, variantId: string) {
  const result = await prisma.skuExpiryThreshold.deleteMany({ where: { businessId, variantId } });
  if (!result.count) throw new HttpError(404, "Sản phẩm này không có mốc riêng.");
}

export { hasOverride };

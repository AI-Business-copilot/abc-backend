import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { categoryAncestorMap, promotionRate, type PlanPromotion } from "../ai-forecast/forecast-context";
import type { VariantSnapshot } from "./types";

export type PromotionState = "ACTIVE" | "UPCOMING" | "ENDED";

/** A promotion that gives this product a price cut, as the owner needs to read it. */
export interface PromotionNote {
  id: string;
  name: string;
  discountType: string;
  discountValue: number;
  scope: string;
  /** Names of the categories the promotion is set on (scope CATEGORY). */
  categoryNames: string[];
  /** How many products the promotion is set on (scope PRODUCT). */
  productCount: number;
  /** First and last day it runs, in the shop's time zone. */
  startsOn: string;
  endsOn: string;
  state: PromotionState;
  /** It stopped early because its usage limit was reached. */
  usageLimitReached: boolean;
  /** The lot a lot promotion is set on; null for the other scopes. */
  lotItemId: string | null;
}

export interface PromotionRow {
  id: string;
  name: string;
  discountType: string;
  discountValue: number;
  scope: string;
  minOrderAmount: number | null;
  startsAt: Date;
  endsAt: Date;
  usageLimit: number | null;
  redemptions: number;
  productTemplateIds: string[];
  categories: Array<{ id: string; name: string }>;
  /** The lots a lot promotion is set on. */
  lotItemIds?: string[];
}

const SHOP_OFFSET_MS = 7 * 3_600_000;
const DAY_MS = 86_400_000;
// Vietnam has no daylight saving, so a business day is always [00:00, 24:00) at UTC+7.
const dayStart = (date: string) => Date.parse(`${date}T00:00:00+07:00`);
const shopDay = (ms: number) => new Date(ms + SHOP_OFFSET_MS).toISOString().slice(0, 10);

/**
 * The promotions that cut this product's price, newest first. Like the forecast, a promotion with a minimum basket or a
 * shared fixed amount is not a price cut on the product, so it is left out. A paused promotion is left out as well.
 * A lot promotion counts when it is set on one of the product's lots (`variantLotIds`); it cuts the price of that lot only.
 */
export function describePromotions(
  rows: readonly PromotionRow[],
  variant: Pick<VariantSnapshot, "productTemplateId" | "categoryId" | "basePrice">,
  categoryAncestors: Record<string, string[]>,
  today: string,
  variantLotIds: ReadonlySet<string> = new Set(),
): PromotionNote[] {
  const context = { promotions: [] as PlanPromotion[], categoryAncestors };
  const notes: PromotionNote[] = [];
  for (const row of rows) {
    const plan: PlanPromotion = {
      id: row.id, discountType: row.discountType, discountValue: row.discountValue, scope: row.scope, minOrderAmount: row.minOrderAmount,
      startsAt: row.startsAt.getTime(), endsAt: row.endsAt.getTime(), productTemplateIds: row.productTemplateIds, categoryIds: row.categories.map((category) => category.id),
    };
    const lotItemId = row.scope === "LOT" ? (row.lotItemIds ?? []).find((id) => variantLotIds.has(id)) ?? null : null;
    if (row.scope === "LOT" ? lotItemId === null : promotionRate(plan, variant, context) <= 0) continue;
    const startsOn = shopDay(plan.startsAt);
    // An end at exactly midnight belongs to the day before.
    const endsOn = shopDay(plan.endsAt - 1);
    const reached = row.usageLimit !== null && row.redemptions >= row.usageLimit;
    notes.push({
      id: row.id, name: row.name, discountType: row.discountType, discountValue: row.discountValue, scope: row.scope,
      categoryNames: row.categories.map((category) => category.name).sort((a, b) => a.localeCompare(b, "vi")),
      productCount: row.productTemplateIds.length,
      startsOn, endsOn,
      state: endsOn < today || reached ? "ENDED" : startsOn > today ? "UPCOMING" : "ACTIVE",
      usageLimitReached: reached,
      lotItemId,
    });
  }
  return notes.sort((a, b) => b.endsOn.localeCompare(a.endsOn) || a.name.localeCompare(b.name, "vi"));
}

/** Promotions that touched the product between `from` and `to` (shop days), including ones running now or coming up. */
export async function loadPromotionNotes(
  businessId: string,
  variant: Pick<VariantSnapshot, "variantId" | "productTemplateId" | "categoryId" | "basePrice">,
  today: string,
  from: string,
  to: string,
): Promise<PromotionNote[]> {
  const [promotions, categories, lots] = await Promise.all([
    prisma.promotion.findMany({
      where: { businessId, status: "ACTIVE", startsAt: { lt: new Date(dayStart(to) + DAY_MS) }, endsAt: { gt: new Date(dayStart(from)) } },
      include: { targets: { include: { category: { select: { id: true, name: true } } } }, _count: { select: { redemptions: true } } },
    }),
    prisma.category.findMany({ where: { businessId }, select: { id: true, parentId: true } }),
    prisma.productLotItem.findMany({ where: { businessId, variantId: variant.variantId }, select: { id: true } }),
  ]);
  const rows: PromotionRow[] = promotions.map((promotion) => ({
    id: promotion.id, name: promotion.name, discountType: promotion.discountType, discountValue: Number(promotion.discountValue), scope: promotion.scope,
    minOrderAmount: promotion.minOrderAmount === null ? null : Number(promotion.minOrderAmount),
    startsAt: promotion.startsAt, endsAt: promotion.endsAt, usageLimit: promotion.usageLimit, redemptions: promotion._count.redemptions,
    productTemplateIds: promotion.targets.flatMap((target) => (target.productTemplateId ? [target.productTemplateId] : [])),
    categories: promotion.targets.flatMap((target) => (target.category ? [target.category] : [])),
    lotItemIds: promotion.targets.flatMap((target) => (target.lotItemId ? [target.lotItemId] : [])),
  }));
  return describePromotions(rows, variant, categoryAncestorMap(categories), today, new Set(lots.map((lot) => lot.id)));
}

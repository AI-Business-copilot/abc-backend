import { prisma } from "../../shared/infrastructure/database/prisma.client";
import type { ClosedRange } from "../ai-insights/types";

/** Largest discount the forecast service accepts. */
export const MAX_FORECAST_DISCOUNT = 0.9;
export const PLAN_DAYS = 28;
const DAY_MS = 86_400_000;
// Vietnam has no daylight saving, so a business day is always [00:00, 24:00) at UTC+7.
const dayStart = (date: string) => Date.parse(`${date}T00:00:00+07:00`);

export function shiftDate(date: string, days: number): string {
  const result = new Date(`${date}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

export interface PlanPromotion {
  id: string;
  discountType: string;
  discountValue: number;
  scope: string;
  minOrderAmount: number | null;
  startsAt: number;
  endsAt: number;
  productTemplateIds: string[];
  categoryIds: string[];
}

/** Promotions that can touch the plan window plus the category tree needed to resolve CATEGORY scope. */
export interface PromotionContext {
  promotions: PlanPromotion[];
  /** Category id -> itself and all its ancestors. */
  categoryAncestors: Record<string, string[]>;
}

export interface PlanVariant {
  productTemplateId?: string;
  categoryId?: string | null;
  basePrice?: number;
}

/**
 * Discount rate a promotion gives one unit of this variant.
 * Promotions with a minimum basket and fixed amounts that are shared across a basket are not a per-product
 * price cut, so they are not turned into a rate.
 */
export function promotionRate(promotion: PlanPromotion, variant: PlanVariant, context: PromotionContext): number {
  if (promotion.minOrderAmount && promotion.minOrderAmount > 0) return 0;
  const applies = promotion.scope === "STORE"
    || (promotion.scope === "PRODUCT" && !!variant.productTemplateId && promotion.productTemplateIds.includes(variant.productTemplateId))
    || (promotion.scope === "CATEGORY" && !!variant.categoryId
      && (context.categoryAncestors[variant.categoryId] ?? []).some((id) => promotion.categoryIds.includes(id)));
  if (!applies) return 0;
  let rate = 0;
  if (promotion.discountType === "PERCENTAGE") rate = promotion.discountValue / 100;
  else if (promotion.discountType === "FIXED_AMOUNT" && promotion.scope === "PRODUCT" && (variant.basePrice ?? 0) > 0) {
    rate = promotion.discountValue / (variant.basePrice as number);
  }
  return Math.min(MAX_FORECAST_DISCOUNT, Math.max(0, rate));
}

/** Effective discount of one business day: the best applicable promotion, weighted by the share of the day it covers. */
export function effectiveDiscount(date: string, variant: PlanVariant, context: PromotionContext | undefined): number {
  if (!context?.promotions.length) return 0;
  const start = dayStart(date);
  const end = start + DAY_MS;
  let best = 0;
  for (const promotion of context.promotions) {
    const overlap = Math.min(promotion.endsAt, end) - Math.max(promotion.startsAt, start);
    if (overlap <= 0) continue;
    const rate = promotionRate(promotion, variant, context);
    if (rate > 0) best = Math.max(best, rate * Math.min(1, overlap / DAY_MS));
  }
  return Number(best.toFixed(4));
}

export function isClosed(date: string, closedRanges: readonly ClosedRange[] | undefined): boolean {
  return (closedRanges ?? []).some((range) => date >= range.from && date <= range.to);
}

export interface PlanDay {
  date: string;
  discount: number;
  store_open: boolean;
}

/** The next 28 days after `asOf` with the planned discount and shop opening of each day. */
export function buildPlan(asOf: string, variant: PlanVariant, context: PromotionContext | undefined, closedRanges: readonly ClosedRange[] | undefined): PlanDay[] {
  return Array.from({ length: PLAN_DAYS }, (_, index) => {
    const date = shiftDate(asOf, index + 1);
    return { date, discount: effectiveDiscount(date, variant, context), store_open: !isClosed(date, closedRanges) };
  });
}

/** Category id -> itself and all its ancestors, so a promotion on a category also reaches the categories below it. */
export function categoryAncestorMap(categories: ReadonlyArray<{ id: string; parentId: string | null }>): Record<string, string[]> {
  const parentById = new Map(categories.map((category) => [category.id, category.parentId]));
  const categoryAncestors: Record<string, string[]> = {};
  for (const category of categories) {
    const ancestors = new Set<string>();
    let current: string | null = category.id;
    while (current && !ancestors.has(current)) {
      ancestors.add(current);
      current = parentById.get(current) ?? null;
    }
    categoryAncestors[category.id] = [...ancestors];
  }
  return categoryAncestors;
}

export async function loadPromotionContext(businessId: string, asOf: string): Promise<PromotionContext> {
  const windowStart = dayStart(shiftDate(asOf, 1));
  const windowEnd = dayStart(shiftDate(asOf, PLAN_DAYS + 1));
  const [promotions, categories] = await Promise.all([
    prisma.promotion.findMany({
      where: { businessId, status: "ACTIVE", startsAt: { lt: new Date(windowEnd) }, endsAt: { gt: new Date(windowStart) } },
      include: { targets: true, _count: { select: { redemptions: true } } },
    }),
    prisma.category.findMany({ where: { businessId }, select: { id: true, parentId: true } }),
  ]);
  const categoryAncestors = categoryAncestorMap(categories);
  return {
    categoryAncestors,
    promotions: promotions
      .filter((promotion) => promotion.usageLimit === null || promotion._count.redemptions < promotion.usageLimit)
      .map((promotion) => ({
        id: promotion.id,
        discountType: promotion.discountType,
        discountValue: Number(promotion.discountValue),
        scope: promotion.scope,
        minOrderAmount: promotion.minOrderAmount === null ? null : Number(promotion.minOrderAmount),
        startsAt: promotion.startsAt.getTime(),
        endsAt: promotion.endsAt.getTime(),
        productTemplateIds: promotion.targets.flatMap((target) => target.productTemplateId ? [target.productTemplateId] : []),
        categoryIds: promotion.targets.flatMap((target) => target.categoryId ? [target.categoryId] : []),
      })),
  };
}

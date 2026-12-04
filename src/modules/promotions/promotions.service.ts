import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { actor } from "../purchases/purchases-transaction";
import { businessToday } from "../ai-insights/snapshot/build-snapshot";
import {
  calculatePromotion,
  chooseBestPromotion,
  type PromotionCalculation,
  type PromotionCartLine,
} from "./promotion-calculator";
import { applyLotPromotions, type LotDiscountPlan, type LotPromotion, type LotSegment, type SegmentDiscount } from "./lot-promotion";

const promotionInclude = {
  targets: {
    include: {
      category: { select: { id: true, name: true } },
      productTemplate: { select: { id: true, name: true } },
      lotItem: { select: { id: true, expirationDate: true, lot: { select: { lotNumber: true } }, variant: { select: { sku: true, template: { select: { name: true } } } } } },
    },
  },
  _count: { select: { redemptions: true } },
} as const;

type PromotionInput = {
  name: string;
  description: string | null;
  discountType: "PERCENTAGE" | "FIXED_AMOUNT";
  discountValue: Prisma.Decimal;
  scope: "STORE" | "CATEGORY" | "PRODUCT" | "LOT";
  startsAt: Date;
  endsAt: Date;
  minOrderAmount: Prisma.Decimal | null;
  usageLimit: number | null;
  priority: number;
  targetIds: string[];
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "A JSON object is required.");
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw new HttpError(400, `${field} is required and must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function parseMoney(value: unknown, field: string, optional = false): Prisma.Decimal | null {
  if (optional && (value === undefined || value === null || value === "")) return null;
  if (typeof value !== "string" && typeof value !== "number") throw new HttpError(400, `${field} must be a valid amount.`);
  const raw = String(value).trim();
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(raw)) throw new HttpError(400, `${field} must have up to 2 decimal places.`);
  return new Prisma.Decimal(raw);
}

function parseDate(value: unknown, field: string): Date {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, `${field} is required.`);
  const result = new Date(value);
  if (Number.isNaN(result.getTime())) throw new HttpError(400, `${field} must be a valid date.`);
  return result;
}

function parseUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new HttpError(400, `${field} must be a valid UUID.`);
  }
  return value;
}

function parseInput(value: unknown): PromotionInput {
  const body = object(value);
  const discountType = body.discountType;
  if (discountType !== "PERCENTAGE" && discountType !== "FIXED_AMOUNT") {
    throw new HttpError(400, "discountType must be PERCENTAGE or FIXED_AMOUNT.");
  }
  const scope = body.scope;
  if (scope !== "STORE" && scope !== "CATEGORY" && scope !== "PRODUCT" && scope !== "LOT") {
    throw new HttpError(400, "scope must be STORE, CATEGORY, PRODUCT, or LOT.");
  }
  const discountValue = parseMoney(body.discountValue, "discountValue")!;
  if (discountValue.lte(0) || (discountType === "PERCENTAGE" && discountValue.gt(100))) {
    throw new HttpError(400, "discountValue must be greater than 0 and a percentage cannot exceed 100.");
  }
  const startsAt = parseDate(body.startsAt, "startsAt");
  const endsAt = parseDate(body.endsAt, "endsAt");
  if (endsAt <= startsAt) throw new HttpError(400, "endsAt must be later than startsAt.");
  const minOrderAmount = parseMoney(body.minOrderAmount, "minOrderAmount", true);
  const usageLimit = body.usageLimit === undefined || body.usageLimit === null || body.usageLimit === ""
    ? null
    : Number(body.usageLimit);
  if (usageLimit !== null && (!Number.isSafeInteger(usageLimit) || usageLimit < 1)) {
    throw new HttpError(400, "usageLimit must be a positive whole number.");
  }
  const priority = body.priority === undefined ? 0 : Number(body.priority);
  if (!Number.isSafeInteger(priority) || priority < 0 || priority > 1_000_000) {
    throw new HttpError(400, "priority must be a whole number between 0 and 1000000.");
  }
  const rawTargets = body.targetIds === undefined ? [] : body.targetIds;
  if (!Array.isArray(rawTargets) || rawTargets.length > 100) throw new HttpError(400, "targetIds must contain at most 100 IDs.");
  const targetIds = [...new Set(rawTargets.map((id, index) => parseUuid(id, `targetIds[${index}]`)))];
  if (scope === "STORE" && targetIds.length) throw new HttpError(400, "Store-wide promotions must not have targetIds.");
  if (scope !== "STORE" && !targetIds.length) throw new HttpError(400, "Category, product and lot promotions require at least one target.");
  if (scope === "LOT") {
    // A lot promotion is limited by the lot's own stock, and a basket minimum would depend on what else is in the order.
    if (targetIds.length !== 1) throw new HttpError(400, "A lot promotion applies to exactly one lot.");
    if (minOrderAmount !== null) throw new HttpError(400, "A lot promotion cannot have a minimum order amount.");
    if (usageLimit !== null) throw new HttpError(400, "A lot promotion cannot have a usage limit; it ends when the lot is sold.");
  }
  if (body.description !== undefined && body.description !== null && typeof body.description !== "string") {
    throw new HttpError(400, "description must be text.");
  }
  const description = typeof body.description === "string" ? body.description.trim() || null : null;
  if (description && description.length > 2000) throw new HttpError(400, "description must be at most 2000 characters.");

  return {
    name: requiredText(body.name, "name", 150),
    description,
    discountType,
    discountValue,
    scope,
    startsAt,
    endsAt,
    minOrderAmount,
    usageLimit,
    priority,
    targetIds,
  };
}

const DAY_MS = 86_400_000;
const SHOP_OFFSET = "+07:00";

/**
 * A lot promotion must point at a lot of this business that tracks lots, can still be sold and ends no later than the
 * lot's expiry day. A lot that is being newly chosen must also still have stock; one that is only being kept as it is
 * may have sold out, so a finished promotion can still be edited.
 */
async function validateLotTarget(tx: Prisma.TransactionClient, businessId: string, lotItemId: string, endsAt: Date, requireStock: boolean) {
  const lot = await tx.productLotItem.findFirst({
    where: { id: lotItemId, businessId },
    select: {
      expirationDate: true, status: true,
      variant: { select: { template: { select: { hasLotTracking: true } } } },
      inventoryBalances: { select: { quantityOnHand: true, damagedQuantity: true } },
    },
  });
  if (!lot) throw new HttpError(400, "Every promotion target must belong to this business.");
  if (!lot.variant.template.hasLotTracking) throw new HttpError(400, "Only products that track lots can have a lot promotion.");
  if (lot.status === "QUARANTINED" || lot.status === "SCRAPPED") throw new HttpError(400, "A quarantined or scrapped lot cannot have a promotion.");
  const expiryDay = lot.expirationDate.toISOString().slice(0, 10);
  const lastMoment = Date.parse(`${expiryDay}T00:00:00${SHOP_OFFSET}`) + DAY_MS;
  if (endsAt.getTime() > lastMoment) throw new HttpError(400, "A lot promotion must end on or before the lot's expiry day.");
  if (requireStock) {
    if (expiryDay < await businessToday()) throw new HttpError(400, "The lot has already expired.");
    const stock = lot.inventoryBalances.reduce((sum, balance) => sum + Math.max(0, balance.quantityOnHand - balance.damagedQuantity), 0);
    if (stock <= 0) throw new HttpError(400, "The lot has no stock left to sell.");
  }
}

async function validateTargets(
  tx: Prisma.TransactionClient,
  businessId: string,
  input: PromotionInput,
  currentLotId: string | null = null,
) {
  const { scope, targetIds } = input;
  if (scope === "STORE") return;
  if (scope === "LOT") {
    await validateLotTarget(tx, businessId, targetIds[0], input.endsAt, targetIds[0] !== currentLotId);
    return;
  }
  const found = scope === "CATEGORY"
    ? await tx.category.findMany({ where: { businessId, id: { in: targetIds } }, select: { id: true } })
    : await tx.productTemplate.findMany({ where: { businessId, id: { in: targetIds } }, select: { id: true } });
  if (found.length !== targetIds.length) throw new HttpError(400, "Every promotion target must belong to this business.");
}

function targetRows(input: PromotionInput) {
  return input.targetIds.map(id => ({
    targetType: input.scope,
    ...(input.scope === "CATEGORY" ? { categoryId: id } : input.scope === "LOT" ? { lotItemId: id } : { productTemplateId: id }),
  }));
}

function promotionData(input: PromotionInput) {
  const { targetIds: _targetIds, ...data } = input;
  return data;
}

function configSnapshot(calculation: PromotionCalculation) {
  const { promotion } = calculation;
  const targets = promotion.targets
    .map(target => target.targetType === "CATEGORY" ? target.categoryId : target.productTemplateId)
    .filter((id): id is string => id !== null)
    .sort();
  return {
    promotionId: promotion.id,
    name: promotion.name,
    discountType: promotion.discountType,
    discountValue: promotion.discountValue.toString(),
    scope: promotion.scope,
    minOrderAmount: promotion.minOrderAmount?.toString() ?? null,
    startsAt: promotion.startsAt.toISOString(),
    endsAt: promotion.endsAt.toISOString(),
    priority: promotion.priority,
    updatedAt: promotion.updatedAt.toISOString(),
    targetIds: targets,
    discountAmount: calculation.discountAmount.toFixed(2),
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** What a cart costs after promotions: the order-level one, the lot ones, and which gave each part of the stock its discount. */
export interface CartPricing {
  orderLevel: PromotionCalculation | null;
  plan: LotDiscountPlan;
  /** The discount of each part of each line, in the order the stock is taken. */
  segmentsByVariant: Map<string, SegmentDiscount[]>;
  total: Prisma.Decimal;
  lineDiscounts: Map<string, Prisma.Decimal>;
  /** The promotions that gave a discount, as one name to show: "Order promotion + lot promotion". */
  label: string | null;
  /** Id of the promotion to show next to the total: the order-level one, otherwise the first lot one. */
  promotionId: string | null;
  /** What is kept on the draft so payment can tell the price has changed; null when nothing is discounted. */
  snapshot: Record<string, unknown> | null;
}

export class PromotionsService {
  async options(businessId: string) {
    const [categories, products, lots] = await Promise.all([
      prisma.category.findMany({
        where: { businessId, isActive: true },
        select: { id: true, name: true, parentId: true },
        orderBy: { name: "asc" },
      }),
      prisma.productTemplate.findMany({
        where: { businessId, isActive: true },
        select: { id: true, name: true, categoryId: true },
        orderBy: { name: "asc" },
      }),
      this.lotOptions(businessId),
    ]);
    return { categories, products, lots };
  }

  /**
   * The lots a lot promotion can be set on: products that track lots, not expired, not quarantined or scrapped, with stock.
   * `earlierLotCount` is how many other lots of the same product expire sooner and still have stock; those are sold first,
   * so a promotion on this lot only starts to sell it once they are gone.
   */
  async lotOptions(businessId: string) {
    const today = await businessToday();
    const rows = await prisma.productLotItem.findMany({
      where: {
        businessId,
        expirationDate: { gte: new Date(`${today}T00:00:00.000Z`) },
        status: { notIn: ["QUARANTINED", "SCRAPPED"] },
        variant: { isActive: true, template: { hasLotTracking: true, isActive: true } },
      },
      select: {
        id: true, variantId: true, expirationDate: true,
        lot: { select: { lotNumber: true } },
        variant: { select: { sku: true, template: { select: { id: true, name: true } } } },
        inventoryBalances: { select: { quantityOnHand: true, damagedQuantity: true } },
      },
      orderBy: [{ expirationDate: "asc" }, { id: "asc" }],
      take: 1000,
    });
    const lots = rows
      .map(row => ({
        id: row.id,
        lotNumber: row.lot.lotNumber,
        expirationDate: row.expirationDate.toISOString().slice(0, 10),
        quantity: row.inventoryBalances.reduce((sum, balance) => sum + Math.max(0, balance.quantityOnHand - balance.damagedQuantity), 0),
        variantId: row.variantId,
        sku: row.variant.sku,
        productTemplateId: row.variant.template.id,
        productName: row.variant.template.name,
      }))
      .filter(lot => lot.quantity > 0);
    return lots.map(lot => ({
      ...lot,
      earlierLotCount: lots.filter(other => other.variantId === lot.variantId && other.expirationDate < lot.expirationDate).length,
    }));
  }

  async list(businessId: string) {
    const promotions = await prisma.promotion.findMany({
      where: { businessId },
      include: promotionInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    const totals = await prisma.promotionRedemption.groupBy({
      by: ["promotionId"],
      where: { businessId },
      _sum: { discountAmount: true },
    });
    const totalById = new Map(totals.map(row => [row.promotionId, row._sum.discountAmount?.toString() ?? "0"]));
    // A lot promotion is not an order-level use; what it sold and gave away is read from the lines it discounted.
    const lotIds = promotions.filter(promotion => promotion.scope === "LOT").map(promotion => promotion.id);
    const lotSales = lotIds.length
      ? await prisma.orderItem.groupBy({
        by: ["promotionId"],
        where: { promotionId: { in: lotIds }, order: { businessId, status: "COMPLETED" } },
        _sum: { quantity: true, discountAmount: true },
      })
      : [];
    const lotSalesById = new Map(lotSales.map(row => [row.promotionId, row._sum]));
    return promotions.map(promotion => {
      const sold = lotSalesById.get(promotion.id);
      return {
        ...promotion,
        targetIds: promotion.targets
          .map(target => target.categoryId ?? target.productTemplateId ?? target.lotItemId)
          .filter((id): id is string => id !== null),
        usedCount: promotion._count.redemptions,
        /** Units sold with a lot promotion's discount; null for the other scopes. */
        soldQuantity: promotion.scope === "LOT" ? sold?.quantity ?? 0 : null,
        totalDiscountAmount: promotion.scope === "LOT" ? sold?.discountAmount?.toString() ?? "0" : totalById.get(promotion.id) ?? "0",
      };
    });
  }

  async create(businessId: string, authUserId: string, value: unknown) {
    const input = parseInput(value);
    return prisma.$transaction(async tx => {
      await validateTargets(tx, businessId, input);
      const createdBy = await actor(tx, authUserId);
      return tx.promotion.create({
        data: {
          businessId,
          createdBy,
          ...promotionData(input),
          targets: { create: targetRows(input) },
        },
        include: promotionInclude,
      });
    });
  }

  async update(businessId: string, promotionId: string, value: unknown) {
    const input = parseInput(value);
    return prisma.$transaction(async tx => {
      const current = await tx.promotion.findFirst({
        where: { id: promotionId, businessId },
        select: { id: true, scope: true, targets: { select: { lotItemId: true } } },
      });
      if (!current) throw new HttpError(404, "Promotion not found.");
      const currentLotId = current.scope === "LOT" ? current.targets[0]?.lotItemId ?? null : null;
      await validateTargets(tx, businessId, input, currentLotId);
      await tx.promotionTarget.deleteMany({ where: { businessId, promotionId } });
      return tx.promotion.update({
        where: { id: current.id },
        data: {
          ...promotionData(input),
          targets: { create: targetRows(input) },
        },
        include: promotionInclude,
      });
    });
  }

  async setStatus(businessId: string, promotionId: string, value: unknown) {
    const body = object(value);
    if (body.status !== "ACTIVE" && body.status !== "PAUSED") throw new HttpError(400, "status must be ACTIVE or PAUSED.");
    const result = await prisma.promotion.updateMany({
      where: { id: promotionId, businessId },
      data: { status: body.status },
    });
    if (!result.count) throw new HttpError(404, "Promotion not found.");
    return prisma.promotion.findFirst({ where: { id: promotionId, businessId }, include: promotionInclude });
  }

  async bestForCart(
    tx: Prisma.TransactionClient,
    businessId: string,
    cartLines: PromotionCartLine[],
    now = new Date(),
  ): Promise<PromotionCalculation | null> {
    const cartTotal = cartLines.reduce(
      (total, line) => total.plus(line.unitPrice.mul(line.quantity)),
      new Prisma.Decimal(0),
    );
    const promotions = await tx.promotion.findMany({
      where: { businessId, status: "ACTIVE", startsAt: { lte: now }, endsAt: { gt: now } },
      include: { targets: true, _count: { select: { redemptions: true } } },
    });
    const available = promotions.filter(promotion =>
      // Lot promotions are priced per lot part once the stock is allocated, not per cart line.
      promotion.scope !== "LOT" && (promotion.usageLimit === null || promotion._count.redemptions < promotion.usageLimit),
    );
    if (!available.length) return null;

    const categories = await tx.category.findMany({
      where: { businessId },
      select: { id: true, parentId: true },
    });
    const parentById = new Map(categories.map(category => [category.id, category.parentId]));
    const categoryAncestors = new Map<string, Set<string>>();
    for (const category of categories) {
      const ancestors = new Set<string>();
      let current: string | null = category.id;
      while (current && !ancestors.has(current)) {
        ancestors.add(current);
        current = parentById.get(current) ?? null;
      }
      categoryAncestors.set(category.id, ancestors);
    }

    const calculations = available
      .map(promotion => calculatePromotion({
        id: promotion.id,
        name: promotion.name,
        discountType: promotion.discountType,
        discountValue: promotion.discountValue,
        scope: promotion.scope,
        minOrderAmount: promotion.minOrderAmount,
        startsAt: promotion.startsAt,
        endsAt: promotion.endsAt,
        priority: promotion.priority,
        updatedAt: promotion.updatedAt,
        targets: promotion.targets,
      }, cartLines, cartTotal, categoryAncestors))
      .filter((value): value is PromotionCalculation => value !== null);
    return chooseBestPromotion(calculations);
  }

  snapshot(calculation: PromotionCalculation | null) {
    return calculation ? configSnapshot(calculation) : null;
  }

  /** The active lot promotions on these lot items. */
  async activeLotPromotions(tx: Prisma.TransactionClient, businessId: string, lotItemIds: readonly string[], now: Date): Promise<LotPromotion[]> {
    if (!lotItemIds.length) return [];
    const wanted = new Set(lotItemIds);
    const rows = await tx.promotion.findMany({
      where: {
        businessId, status: "ACTIVE", scope: "LOT", startsAt: { lte: now }, endsAt: { gt: now },
        targets: { some: { lotItemId: { in: [...wanted] } } },
      },
      include: { targets: true },
    });
    return rows
      .filter(row => row.scope === "LOT")
      .flatMap(row => row.targets
        .filter(target => target.lotItemId !== null && wanted.has(target.lotItemId))
        .map(target => ({
          id: row.id, name: row.name, discountType: row.discountType, discountValue: row.discountValue,
          startsAt: row.startsAt, endsAt: row.endsAt, priority: row.priority, lotItemId: target.lotItemId!, updatedAt: row.updatedAt,
        })));
  }

  /**
   * Prices a cart once the stock each line will come from is known. The order-level promotion is chosen as before; lot
   * promotions then replace it on the parts of a line where they give more (see `applyLotPromotions`).
   * `segments` says which lots each line is taken from; a line without an entry is priced as one part with no lot.
   */
  async priceCart(
    tx: Prisma.TransactionClient,
    businessId: string,
    cart: PromotionCartLine[],
    segments: ReadonlyMap<string, LotSegment[]>,
    now = new Date(),
  ): Promise<CartPricing> {
    const orderLevel = await this.bestForCart(tx, businessId, cart, now);
    const lines = cart.map(line => ({
      variantId: line.variantId, unitPrice: line.unitPrice, quantity: line.quantity,
      segments: segments.get(line.variantId) ?? [{ lotItemId: null, quantity: line.quantity }],
    }));
    const lotItemIds = [...new Set(lines.flatMap(line => line.segments.flatMap(part => part.lotItemId ? [part.lotItemId] : [])))];
    const lotPromotions = await this.activeLotPromotions(tx, businessId, lotItemIds, now);
    const plan = applyLotPromotions(lines, orderLevel?.lineDiscounts ?? new Map(), lotPromotions, now);

    const segmentsByVariant = new Map<string, SegmentDiscount[]>();
    for (const part of plan.segments) segmentsByVariant.set(part.variantId, [...(segmentsByVariant.get(part.variantId) ?? []), part]);

    const given = new Map<string, { promotion: LotPromotion; lotItemId: string; quantity: number; amount: Prisma.Decimal }>();
    for (const part of plan.segments) {
      if (!part.lotPromotionId || !part.lotItemId) continue;
      const promotion = lotPromotions.find(candidate => candidate.id === part.lotPromotionId && candidate.lotItemId === part.lotItemId)!;
      const key = `${promotion.id}:${part.lotItemId}`;
      const earlier = given.get(key);
      given.set(key, { promotion, lotItemId: part.lotItemId, quantity: (earlier?.quantity ?? 0) + part.quantity, amount: (earlier?.amount ?? new Prisma.Decimal(0)).plus(part.amount) });
    }
    const lotGiven = [...given.values()].sort((a, b) => a.promotion.id.localeCompare(b.promotion.id) || a.lotItemId.localeCompare(b.lotItemId));
    const names = [
      ...(orderLevel && plan.orderLevelAmount.gt(0) ? [orderLevel.promotion.name] : []),
      ...new Set(lotGiven.map(entry => entry.promotion.name)),
    ];
    let snapshot: Record<string, unknown> | null = orderLevel ? configSnapshot(orderLevel) : null;
    if (lotGiven.length) {
      snapshot = {
        ...(snapshot ?? {}),
        name: names.join(" + "),
        discountAmount: plan.total.toFixed(2),
        lotDiscounts: lotGiven.map(entry => ({
          promotionId: entry.promotion.id, lotItemId: entry.lotItemId, quantity: entry.quantity, amount: entry.amount.toFixed(2),
          discountType: entry.promotion.discountType, discountValue: entry.promotion.discountValue.toString(),
          updatedAt: entry.promotion.updatedAt?.toISOString() ?? null,
        })),
      };
    }
    return {
      orderLevel, plan, segmentsByVariant, total: plan.total, lineDiscounts: plan.lineDiscounts,
      label: names.length ? names.join(" + ") : null,
      promotionId: orderLevel?.promotion.id ?? lotGiven[0]?.promotion.id ?? null,
      snapshot,
    };
  }

  /**
   * Checks a draft's price still stands: its stored snapshot must equal what the cart is priced as now (so a changed
   * lot split or edited promotion is caught), and the order-level promotion must still have uses left.
   */
  async assertPricingStillValid(tx: Prisma.TransactionClient, businessId: string, pricing: CartPricing, storedSnapshot: Prisma.JsonValue | null) {
    await this.assertSnapshotStillValid(tx, businessId, pricing.orderLevel, storedSnapshot, pricing.snapshot);
  }

  async assertSnapshotStillValid(
    tx: Prisma.TransactionClient,
    businessId: string,
    calculation: PromotionCalculation | null,
    snapshot: Prisma.JsonValue | null,
    currentSnapshot: unknown = this.snapshot(calculation),
  ) {
    if (canonicalJson(currentSnapshot) !== canonicalJson(snapshot)) {
      throw new HttpError(409, "Eligible promotions changed after this draft was created. Reload the order and confirm the updated total.");
    }
    if (!calculation) return;

    await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "promotions"
       WHERE "id" = ${calculation.promotion.id}::uuid
         AND "business_id" = ${businessId}::uuid
       FOR UPDATE
    `;
    const usedCount = await tx.promotionRedemption.count({
      where: { businessId, promotionId: calculation.promotion.id },
    });
    const limit = await tx.promotion.findFirst({
      where: { id: calculation.promotion.id, businessId },
      select: { usageLimit: true },
    });
    if (!limit || (limit.usageLimit !== null && usedCount >= limit.usageLimit)) {
      throw new HttpError(409, "This promotion has reached its usage limit. Reload the order before charging the customer.");
    }
  }
}

export const promotionsService = new PromotionsService();

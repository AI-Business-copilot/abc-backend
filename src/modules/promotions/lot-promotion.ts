import { Prisma } from "@prisma/client";

/** A promotion on one lot: only the units sold from that lot get the discount. */
export interface LotPromotion {
  id: string;
  name: string;
  discountType: string;
  discountValue: Prisma.Decimal;
  startsAt: Date;
  endsAt: Date;
  priority: number;
  lotItemId: string;
  /** When the promotion was last edited; part of the fingerprint that tells a draft its price has changed. */
  updatedAt?: Date;
}

/** A part of a cart line that will be taken from one lot; a product without lot tracking has a single part with no lot. */
export interface LotSegment {
  lotItemId: string | null;
  quantity: number;
}

export interface LotCartLine {
  variantId: string;
  unitPrice: Prisma.Decimal;
  quantity: number;
  /** In the order the stock will be taken (first-expired-first-out); the quantities add up to the line's quantity. */
  segments: LotSegment[];
}

export interface SegmentDiscount {
  variantId: string;
  lotItemId: string | null;
  quantity: number;
  amount: Prisma.Decimal;
  /** What the lot promotion alone would give this part, and what the order-level promotion would. */
  lotAmount: Prisma.Decimal;
  orderAmount: Prisma.Decimal;
  /** The lot promotion that gave the discount; null when the order-level promotion gave it, or there is none. */
  lotPromotionId: string | null;
}

export interface LotDiscountPlan {
  segments: SegmentDiscount[];
  total: Prisma.Decimal;
  /** The discount of each line, to show next to it. */
  lineDiscounts: Map<string, Prisma.Decimal>;
  /** What the order-level promotion actually gave once lot promotions took the parts they beat it on. */
  orderLevelAmount: Prisma.Decimal;
  /** What lot promotions gave. */
  lotAmount: Prisma.Decimal;
}

const zero = () => new Prisma.Decimal(0);
const cents = (value: Prisma.Decimal) => value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

/** What a lot promotion gives `quantity` units at `unitPrice`: a percentage of their price, or a fixed amount per unit, never more than the price. */
function promotionAmount(promotion: LotPromotion, unitPrice: Prisma.Decimal, quantity: number): Prisma.Decimal {
  const gross = unitPrice.mul(quantity);
  const requested = promotion.discountType === "PERCENTAGE"
    ? cents(gross.mul(promotion.discountValue).div(100))
    : promotion.discountValue.mul(quantity);
  return Prisma.Decimal.min(requested, gross);
}

/** The promotion on this lot that gives the most; a tie goes to the higher priority, then to the lower id so the choice never flips. */
export function bestLotPromotion(promotions: readonly LotPromotion[], lotItemId: string, unitPrice: Prisma.Decimal, quantity: number, now: Date): { promotion: LotPromotion; amount: Prisma.Decimal } | null {
  let best: { promotion: LotPromotion; amount: Prisma.Decimal } | null = null;
  for (const promotion of promotions) {
    if (promotion.lotItemId !== lotItemId || promotion.startsAt > now || promotion.endsAt <= now) continue;
    const amount = promotionAmount(promotion, unitPrice, quantity);
    if (amount.lte(0)) continue;
    if (!best) { best = { promotion, amount }; continue; }
    const order = amount.comparedTo(best.amount) || promotion.priority - best.promotion.priority || best.promotion.id.localeCompare(promotion.id);
    if (order > 0) best = { promotion, amount };
  }
  return best;
}

/**
 * Puts lot promotions together with the order-level promotion the cart already got. Every unit gets the bigger of the two
 * discounts, never both: a lot promotion does not stack on a store, category or product one. The order-level discount of a
 * line is first shared over its lot parts in proportion to their quantity (the last part takes the rounding remainder),
 * so the lot parts add up to exactly what the line was given.
 */
export function applyLotPromotions(
  lines: readonly LotCartLine[],
  orderLevelLineDiscounts: ReadonlyMap<string, Prisma.Decimal>,
  lotPromotions: readonly LotPromotion[],
  now: Date,
): LotDiscountPlan {
  const segments: SegmentDiscount[] = [];
  const lineDiscounts = new Map<string, Prisma.Decimal>();
  let total = zero();
  let orderLevelAmount = zero();
  let lotAmount = zero();

  for (const line of lines) {
    const quantity = line.segments.reduce((sum, part) => sum + part.quantity, 0);
    if (quantity !== line.quantity || line.segments.some((part) => !Number.isInteger(part.quantity) || part.quantity <= 0)) {
      throw new Error(`The lot parts of ${line.variantId} (${quantity}) do not add up to its quantity (${line.quantity}).`);
    }
    const orderLine = orderLevelLineDiscounts.get(line.variantId) ?? zero();
    let remainingOrder = orderLine;
    let lineTotal = zero();

    line.segments.forEach((part, index) => {
      const gross = line.unitPrice.mul(part.quantity);
      const share = index === line.segments.length - 1
        ? remainingOrder
        : Prisma.Decimal.min(remainingOrder, cents(orderLine.mul(part.quantity).div(line.quantity)));
      remainingOrder = remainingOrder.minus(share);
      const orderAmount = Prisma.Decimal.min(share, gross);
      const lot = part.lotItemId ? bestLotPromotion(lotPromotions, part.lotItemId, line.unitPrice, part.quantity, now) : null;
      // The order-level promotion keeps a tie, so a lot promotion that adds nothing is not credited.
      const lotWins = lot !== null && lot.amount.gt(orderAmount);
      const amount = lotWins ? lot.amount : orderAmount;
      segments.push({
        variantId: line.variantId, lotItemId: part.lotItemId, quantity: part.quantity, amount,
        lotAmount: lot?.amount ?? zero(), orderAmount, lotPromotionId: lotWins ? lot.promotion.id : null,
      });
      lineTotal = lineTotal.plus(amount);
      total = total.plus(amount);
      if (lotWins) lotAmount = lotAmount.plus(amount);
      else orderLevelAmount = orderLevelAmount.plus(amount);
    });
    if (lineTotal.gt(0)) lineDiscounts.set(line.variantId, lineTotal);
  }
  return { segments, total, lineDiscounts, orderLevelAmount, lotAmount };
}

import { Prisma } from "@prisma/client";
import { calculateSellingPrice, type PriceCalculation, type SellingPricePolicy } from "./selling-price-policy";

export type StorePriceCalculation = PriceCalculation & { requiresReview?: boolean };

function reviewBelowCost(calculation: PriceCalculation, costValue: Prisma.Decimal.Value): StorePriceCalculation {
  const cost = new Prisma.Decimal(costValue);
  if (calculation.price !== null && cost.gt(0) && new Prisma.Decimal(calculation.price).lt(cost)) {
    return { ...calculation, requiresReview: true,
      notice: "Giá tính được thấp hơn tiền nhập/giá vốn dùng làm căn cứ. Giữ giá đang bán và chờ chủ cửa hàng xem xét; không tự áp dụng theo thiết lập chung." };
  }
  return calculation;
}

// Keep the existing formulas. Only inherited store rules require review below their cost basis.
export function calculateStoreSellingPrice(policy: SellingPricePolicy, costValue: Prisma.Decimal.Value, recommendedPrice?: Prisma.Decimal.Value | null): StorePriceCalculation {
  return reviewBelowCost(calculateSellingPrice(policy, costValue, recommendedPrice), costValue);
}

/** Round an existing manual price only in an explicitly previewed store-wide update. */
export function roundManualStoreSellingPrice(priceValue: Prisma.Decimal.Value, costValue: Prisma.Decimal.Value): StorePriceCalculation {
  const raw = new Prisma.Decimal(priceValue);
  const price = raw.div(5000).toDecimalPlaces(0, Prisma.Decimal.ROUND_CEIL).mul(5000);
  if (!raw.isFinite() || raw.lt(0) || !price.isFinite() || price.gte("10000000000")) {
    return { rawPrice: null, price: null, formula: "", notice: "Giá sau làm tròn vượt giới hạn hỗ trợ; giữ giá đang bán.",
      actualMarkup: null, actualMargin: null, actualNetRate: null };
  }
  const cost = new Prisma.Decimal(costValue);
  return reviewBelowCost({ rawPrice: raw.toFixed(12), price: price.toFixed(2),
    formula: `Giá đang bán ${raw.toFixed(2)}đ → làm tròn lên bội số 5.000đ: ${price.toFixed(2)}đ`,
    notice: "Làm tròn lên từ giá đang bán; giá đã tròn 5.000đ giữ nguyên. Không tính lại giá từ tiền nhập.",
    actualMarkup: cost.gt(0) ? price.minus(cost).div(cost).mul(100).toFixed(4) : null,
    actualMargin: cost.gt(0) && price.gt(0) ? price.minus(cost).div(price).mul(100).toFixed(4) : null,
    actualNetRate: null }, cost);
}

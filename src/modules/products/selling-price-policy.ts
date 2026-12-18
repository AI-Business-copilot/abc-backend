import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";
import { object } from "../purchases/purchases.input";
import { uuid } from "../purchases/purchases.query";

export type SellingPricePolicy = {
  mode: "MANUAL" | "SUPPLIER" | "MARKUP" | "MARGIN" | "COST_PLUS";
  automatic: boolean;
  rate: string | null;
  referenceCost: string | null;
  referencePrice: string | null;
  supplierId: string | null;
  fixedCost: string;
  feeRate: string;
  targetRate: string;
  rounding: "NONE" | "NEAREST_1000" | "NEAREST_5000" | "UP_5000";
};

function decimal(value: unknown, label: string, maximum = "10000000000", nullable = false): string | null {
  if (nullable && (value === undefined || value === null || value === "")) return null;
  if ((typeof value !== "string" && typeof value !== "number") || !/^\d+(\.\d{1,12})?$/.test(String(value))) {
    throw new HttpError(400, `${label} phải là số không âm, tối đa 12 chữ số thập phân.`);
  }
  const result = new Prisma.Decimal(value);
  if (!result.isFinite() || result.gte(maximum)) throw new HttpError(400, `${label} vượt giới hạn hỗ trợ.`);
  return result.toString();
}

export function parseSellingPricePolicy(value: unknown): SellingPricePolicy {
  const body = object(value);
  const mode = body.mode as SellingPricePolicy["mode"];
  const rounding = body.rounding as SellingPricePolicy["rounding"];
  if (!["MANUAL", "SUPPLIER", "MARKUP", "MARGIN", "COST_PLUS"].includes(mode)) throw new HttpError(400, "Chọn cách định giá hợp lệ.");
  if (!["NONE", "NEAREST_1000", "NEAREST_5000", "UP_5000"].includes(rounding)) throw new HttpError(400, "Chọn quy tắc làm tròn hợp lệ.");
  if (typeof body.automatic !== "boolean") throw new HttpError(400, "Chọn rõ chế độ tự động áp dụng.");
  const referenceCost = decimal(body.referenceCost, "Giá nhập tham chiếu", undefined, true);
  const referencePrice = decimal(body.referencePrice, "Giá bán tham chiếu", undefined, true);
  let rate = decimal(body.rate, "Tỷ lệ", mode === "MARGIN" ? "100" : "100000", true);
  if (body.deriveRate === true) {
    if (!referenceCost || !referencePrice || new Prisma.Decimal(referenceCost).lte(0)) throw new HttpError(400, "Cần giá nhập tham chiếu lớn hơn 0 và giá bán tham chiếu để suy tỷ lệ.");
    const cost = new Prisma.Decimal(referenceCost), price = new Prisma.Decimal(referencePrice);
    if (price.lt(cost) || (mode === "MARGIN" && price.lte(0))) throw new HttpError(400, "Giá bán tham chiếu phải từ giá nhập trở lên để suy tỷ lệ lãi không âm.");
    rate = price.minus(cost).div(mode === "MARGIN" ? price : cost).mul(100).toDecimalPlaces(12).toString();
  }
  if ((mode === "MARKUP" || mode === "MARGIN") && rate === null) throw new HttpError(400, "Nhập tỷ lệ hoặc suy từ bộ giá tham chiếu.");
  if (mode === "MARGIN" && new Prisma.Decimal(rate!).gte(100)) throw new HttpError(400, "Margin phải nhỏ hơn 100%.");
  if (rate !== null && new Prisma.Decimal(rate).gte("100000")) throw new HttpError(400, "Tỷ lệ vượt giới hạn hỗ trợ.");
  const fixedCost = decimal(body.fixedCost ?? "0", "Chi phí cố định")!;
  const feeRate = decimal(body.feeRate ?? "0", "Tỷ lệ phí", "100")!;
  const targetRate = decimal(body.targetRate ?? "0", "Tỷ lệ lãi mục tiêu", "100")!;
  if (mode === "COST_PLUS" && new Prisma.Decimal(feeRate).plus(targetRate).gte(100)) throw new HttpError(400, "Tổng tỷ lệ phí và lãi mục tiêu phải nhỏ hơn 100%.");
  const supplierId = mode === "SUPPLIER" ? uuid(body.supplierId, "NCC tham chiếu") : null;
  return { mode, automatic: mode !== "MANUAL" && body.automatic, rate, referenceCost, referencePrice, supplierId, fixedCost, feeRate, targetRate, rounding };
}

export type PriceCalculation = {
  rawPrice: string | null; price: string | null; formula: string; notice: string;
  actualMarkup: string | null; actualMargin: string | null; actualNetRate: string | null;
};

/** Decimal calculations only. Never derive the saved rate from a rounded result. */
export function calculateSellingPrice(policy: SellingPricePolicy, costValue: Prisma.Decimal.Value, recommendedPrice?: Prisma.Decimal.Value | null): PriceCalculation {
  const unavailable = (notice: string): PriceCalculation => ({ rawPrice: null, price: null, formula: "", notice, actualMarkup: null, actualMargin: null, actualNetRate: null });
  if (policy.mode === "MANUAL") return unavailable("Giữ giá thủ công; không tự thay đổi giá bán.");
  const cost = new Prisma.Decimal(costValue);
  let raw: Prisma.Decimal;
  let formula: string;
  const recommended = policy.mode === "SUPPLIER" && recommendedPrice != null;
  if (recommended) {
    raw = new Prisma.Decimal(recommendedPrice!);
    formula = `Giá NCC đề xuất: ${raw.toFixed(2)}đ / sản phẩm`;
  } else {
    if (!cost.isFinite() || cost.lte(0)) return unavailable("Chưa có giá nhập thực nhận lớn hơn 0; giữ giá bán hiện tại.");
    if (policy.mode === "SUPPLIER" || policy.mode === "MARKUP") {
      if (policy.rate === null) return unavailable("NCC không gửi giá bán mới và SKU chưa có tỷ lệ tham chiếu; giữ giá hiện tại.");
      raw = cost.mul(new Prisma.Decimal(1).plus(new Prisma.Decimal(policy.rate).div(100)));
      formula = `${cost.toFixed(4)} × (1 + ${policy.rate}%)`;
    } else if (policy.mode === "MARGIN") {
      const divisor = new Prisma.Decimal(1).minus(new Prisma.Decimal(policy.rate!).div(100));
      if (divisor.lte(0)) return unavailable("Margin phải nhỏ hơn 100%.");
      raw = cost.div(divisor);
      formula = `${cost.toFixed(4)} / (1 − ${policy.rate}%)`;
    } else {
      const divisor = new Prisma.Decimal(1).minus(new Prisma.Decimal(policy.feeRate).plus(policy.targetRate).div(100));
      if (divisor.lte(0)) return unavailable("Tổng phí và tỷ lệ lãi mục tiêu phải nhỏ hơn 100%.");
      raw = cost.plus(policy.fixedCost).div(divisor);
      formula = `(${cost.toFixed(4)} + ${policy.fixedCost}) / (1 − ${policy.feeRate}% − ${policy.targetRate}%)`;
    }
  }
  let price = raw;
  if (!recommended && policy.rounding !== "NONE") {
    const step = policy.rounding === "NEAREST_1000" ? 1000 : 5000;
    price = raw.div(step).toDecimalPlaces(0, policy.rounding === "UP_5000" ? Prisma.Decimal.ROUND_CEIL : Prisma.Decimal.ROUND_HALF_UP).mul(step);
  }
  price = price.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!raw.isFinite() || raw.lt(0) || price.lt(0) || price.gte("10000000000")) return unavailable("Giá bán tính được vượt giới hạn hỗ trợ; cần chủ cửa hàng kiểm tra.");
  return { rawPrice: raw.toFixed(12), price: price.toFixed(2), formula,
    notice: recommended ? "Giữ nguyên giá NCC đề xuất." : "Tỷ lệ gốc được giữ nguyên. Làm tròn có thể thay đổi tỷ lệ lãi thực tế.",
    actualMarkup: cost.gt(0) ? price.minus(cost).div(cost).mul(100).toFixed(4) : null,
    actualMargin: price.gt(0) ? price.minus(cost).div(price).mul(100).toFixed(4) : null,
    actualNetRate: policy.mode === "COST_PLUS" && price.gt(0)
      ? price.minus(cost).minus(policy.fixedCost).minus(price.mul(policy.feeRate).div(100)).div(price).mul(100).toFixed(4) : null };
}

export function reverseDiscount(listPrice: unknown, discountRate: unknown) {
  const price = decimal(listPrice, "Giá niêm yết")!;
  const discount = decimal(discountRate, "Chiết khấu", "100.000000000001")!;
  return new Prisma.Decimal(price).mul(new Prisma.Decimal(1).minus(new Prisma.Decimal(discount).div(100))).toFixed(2);
}

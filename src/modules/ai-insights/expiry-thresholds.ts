import { HttpError } from "../../shared/http/http-error";
import { SETTING_LIMITS } from "./settings";
import type { ExpiryThresholds } from "./types";

/** The thresholds one SKU sets for itself; a missing one means the shop's setting applies. */
export type ExpiryOverride = Partial<ExpiryThresholds>;

const LIMITS = {
  planDays: SETTING_LIMITS["expiry.planDays"],
  discountDays: SETTING_LIMITS["expiry.discountDays"],
  clearanceDays: SETTING_LIMITS["expiry.clearanceDays"],
};

export const hasOverride = (override: ExpiryOverride | null | undefined): override is ExpiryOverride =>
  Boolean(override && (override.planDays != null || override.discountDays != null || override.clearanceDays != null));

/**
 * The thresholds that apply to a SKU: its own where it has one, the shop's otherwise. Settings can change after a SKU's
 * thresholds were saved, so the result is always brought back into order (plan > discount > clearance) instead of trusted.
 */
export function mergeExpiry(defaults: ExpiryThresholds, override?: ExpiryOverride | null): ExpiryThresholds {
  const plan = override?.planDays ?? defaults.planDays;
  const discount = Math.max(LIMITS.discountDays.min, Math.min(override?.discountDays ?? defaults.discountDays, plan - 1));
  const clearance = Math.max(LIMITS.clearanceDays.min, Math.min(override?.clearanceDays ?? defaults.clearanceDays, discount - 1));
  return { planDays: plan, discountDays: discount, clearanceDays: clearance };
}

const FIELDS = [
  ["planDays", "Mốc lên kế hoạch"],
  ["discountDays", "Mốc giảm giá"],
  ["clearanceDays", "Mốc xử lý"],
] as const;

/**
 * Reads the thresholds a SKU asks for. Each is a whole number in the shop's allowed range or empty; at least one must be
 * set, and together with the shop's defaults they must keep their order (plan, then discount, then clearance).
 */
export function parseOverride(input: unknown, defaults: ExpiryThresholds): ExpiryOverride {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Mốc của sản phẩm không hợp lệ.");
  const body = input as Record<string, unknown>;
  const override: ExpiryOverride = {};
  for (const [key, label] of FIELDS) {
    const value = body[key];
    if (value === undefined || value === null || value === "") continue;
    const { min, max } = LIMITS[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new HttpError(400, `${label} phải là số nguyên từ ${min} đến ${max} ngày.`);
    }
    override[key] = value;
  }
  if (!hasOverride(override)) throw new HttpError(400, "Hãy nhập ít nhất một mốc, hoặc xóa mốc riêng để dùng mốc mặc định.");

  const plan = override.planDays ?? defaults.planDays;
  const discount = override.discountDays ?? defaults.discountDays;
  const clearance = override.clearanceDays ?? defaults.clearanceDays;
  const own = (key: keyof ExpiryThresholds) => (override[key] != null ? "" : " (mặc định của cửa hàng)");
  if (discount >= plan) throw new HttpError(400, `Mốc giảm giá${own("discountDays")} ${discount} ngày phải ít hơn mốc lên kế hoạch${own("planDays")} ${plan} ngày.`);
  if (clearance >= discount) throw new HttpError(400, `Mốc xử lý${own("clearanceDays")} ${clearance} ngày phải ít hơn mốc giảm giá${own("discountDays")} ${discount} ngày.`);
  return override;
}

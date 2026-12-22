import type { ForecastResult } from "../ai-forecast/forecast";
import type { Importance } from "../ai-forecast/safety-stock";
import type { LotHandling } from "../inventory/services/lot-handling";

export const INSIGHT_TYPES = [
  "LOW_STOCK",
  "SLOW_MOVING",
  "DECLINING_SALES",
  "OVERSTOCK",
  "EXPIRATION_RISK",
  "STOCKOUT_RISK",
] as const;
export type InsightType = (typeof INSIGHT_TYPES)[number];

/** Owner-facing groups: each one answers a single question and has its own value-at-risk meaning. */
export const INSIGHT_GROUPS = ["out_of_stock", "expiry", "excess", "declining"] as const;
export type InsightGroup = (typeof INSIGHT_GROUPS)[number];
export const INSIGHT_GROUP_TYPES: Record<InsightGroup, readonly InsightType[]> = {
  out_of_stock: ["STOCKOUT_RISK", "LOW_STOCK"],
  expiry: ["EXPIRATION_RISK"],
  excess: ["OVERSTOCK", "SLOW_MOVING"],
  declining: ["DECLINING_SALES"],
};
export const groupOfType = (type: InsightType): InsightGroup =>
  INSIGHT_GROUPS.find((group) => INSIGHT_GROUP_TYPES[group].includes(type)) ?? "excess";

export const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const INSIGHT_STATUSES = ["OPEN", "ACKNOWLEDGED", "DISMISSED", "RESOLVED"] as const;
export type InsightStatus = (typeof INSIGHT_STATUSES)[number];

export const SALES_WINDOW_DAYS = 60;
/**
 * The sales history sent to the forecast, longer than the rules' window: the model reads up to 400 days, so a shop with
 * more than a year of sales gets the same season of last year into its forecast. A shorter history is sent as it is.
 * The service also re-runs each forecast on six past weeks, which needs 28 days before the oldest. The rules still see 60 days.
 */
export const FORECAST_HISTORY_DAYS = 400;

/** Where a lot stands as its expiry day nears: time to plan, to discount, or to clear it out. */
export type ExpiryStage = "PLAN" | "DISCOUNT" | "CLEARANCE";

export interface IncomingSupply {
  poId: string;
  poCode: string;
  qty: number;
  /** Expected arrival (YYYY-MM-DD); falls back to order date + lead time when the PO has none. */
  arrivalDate: string;
  /** The expected date is already in the past but the goods are not received yet. */
  overdue: boolean;
  /** The PO has no expected date, so `arrivalDate` is the order date plus the usual lead time. */
  estimatedArrival?: boolean;
  /** Part of the line was already received; `qty` is what is still to come. */
  partlyReceived?: boolean;
  /** What the order line asked for and what was received so far (base units); absent from older callers. */
  orderedQty?: number;
  receivedQty?: number;
  orderDate?: string;
  supplierName?: string | null;
  /** Each receipt against the line so far, oldest first. */
  receipts?: OrderReceipt[];
}

/** One receipt against an order line: the day (shop time), its code and how much came in. */
export interface OrderReceipt {
  date: string;
  code: string;
  qty: number;
}

export interface SupplyProfile {
  supplierId: string | null;
  supplierName: string | null;
  /** Purchase price from the chosen supplier, or the product's cost price when no supplier is set up. */
  unitCost: number;
  minOrderQty: number;
  orderMultiple: number;
  leadTimeDays: number;
  leadTimeSource: "SUPPLIER" | "HISTORY" | "VARIANT";
  /** Spread (standard deviation, days) of this supplier's past delivery times; null until enough receipts have been seen. */
  leadTimeSpreadDays: number | null;
  /** How many past receipts the observed delivery times come from. */
  leadTimeReceipts: number;
  reviewPeriodDays: number;
  /** True when the product has no active supplier, so a PO cannot be drafted without choosing one. */
  noSupplier: boolean;
  /** How many active suppliers carry the product (optional for older callers). */
  supplierCount?: number;
}

export interface LotSnapshot {
  lotItemId: string;
  lotNumber: string;
  expirationDate: string;
  quantity: number;
  alertDaysBefore: number;
  status: string;
  /**
   * Near-expiry return terms the lot was bought on: true, the supplier takes what is left at the handling mark back and
   * refunds `refundPct`% of its cost; false or null (never stated), it is quarantined and written off. Optional so
   * hand-built snapshots can leave it out (read as null).
   */
  returnable?: boolean | null;
  refundPct?: number | null;
  /**
   * The lot's handling: its own mark (moved up when the supplier's return window opens earlier), whether it can go back
   * and when, and how much of it is off the shelf. Optional so hand-built snapshots can leave it out.
   */
  handling?: LotHandling;
}

export interface VariantSnapshot {
  variantId: string;
  sku: string;
  name: string;
  category: string | null;
  /** The product's category and the categories above it, nearest first; used to tell the forecast model what kind of product it is. */
  categoryPath?: string[];
  costPrice: number;
  leadTimeDays: number;
  safetyStockQty: number;
  stockAvailable: number;
  ageDays: number;
  /** Net units sold per day, oldest first, last element is the as-of day. Length SALES_WINDOW_DAYS. */
  dailySales: number[];
  /** Gross POS units sold per day, oldest first, used as the demand forecasting target. Length FORECAST_HISTORY_DAYS. */
  grossDailySales?: number[];
  sold7: number;
  sold14: number;
  sold30: number;
  sold60: number;
  /** Average units/day over the last 30 days, excluding days that closed with no stock (demand was cut). */
  avgDaily30: number;
  /** Per day, oldest first, same length as dailySales: true when end-of-day stock was zero. */
  stockoutDays: boolean[];
  /** Forecast-only closing-stock evidence, aligned with grossDailySales; null means the ledger cannot verify the day. */
  forecastStockoutDays: Array<boolean | null>;
  daysSinceLastSale: number | null;
  possibleStockoutBias: boolean;
  lots: LotSnapshot[];
  /** Expiry thresholds this SKU sets for itself; a missing one falls back to the shop's setting. */
  expiryOverride?: Partial<ExpiryThresholds>;
  /** Open purchase orders not yet received. Draft POs are not counted. */
  incoming?: IncomingSupply[];
  basePrice?: number;
  productTemplateId?: string;
  categoryId?: string | null;
  /** Realised average discount per day (0–0.9), aligned with grossDailySales. */
  historyDiscount?: number[];
  /** List price per unit before discounts on each day with a sale (gross sales / units), null on days without one; aligned with grossDailySales. */
  historyRegularPrice?: Array<number | null>;
  supply?: SupplyProfile;
  /** Set by attachForecasts before analysis. */
  forecast?: ForecastResult;
  /** How much the product matters to the shop's profit (A best sellers .. C), from the last 60 days; B when it cannot be told. */
  importance?: Importance;
}

export interface Snapshot {
  /** Last complete sales day (YYYY-MM-DD). */
  asOf: string;
  /** Today in the business timezone (YYYY-MM-DD). */
  today: string;
  variants: VariantSnapshot[];
}

export interface Finding {
  type: InsightType;
  variantId: string;
  lotItemId: string | null;
  severity: Severity;
  reasonCode: string;
  suggestedAction: string;
  metrics: Record<string, unknown>;
  valueAtRisk: number | null;
}

/** Days the shop is closed (holidays, renovation); inclusive dates YYYY-MM-DD. */
export interface ClosedRange {
  from: string;
  to: string;
  note?: string;
}

export interface InsightSettings {
  minHistoryDays: number;
  slowMoving: { noSaleDays: number; maxUnitsInWindow: number };
  declining: { periodDays: number; minBaseUnits: number; mediumPct: number; highPct: number };
  overstock: { thresholdDays: number; targetDays: number };
  forecast: { minSeriesDays: number; serviceLevelPct: number; closedRanges: ClosedRange[] };
  stockout: { highSlackDays: number; mediumSlackDays: number };
  /** Days before expiry at which a lot enters each stage: planning, discounting, clearance. Each is shorter than the one before. */
  expiry: ExpiryThresholds;
}

export interface ExpiryThresholds { planDays: number; discountDays: number; clearanceDays: number }

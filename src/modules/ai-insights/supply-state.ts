import { mergeStockoutWithLowStock } from "./engine";
import { detectLowStock } from "./rules/low-stock";
import { detectStockoutRisk } from "./rules/stockout-risk";
import { suggestReplenishment, type ReplenishmentSuggestion } from "../ai-forecast/replenishment";
import { sellableStockOf } from "../ai-forecast/sellable-stock";
import { addDays } from "./snapshot/build-snapshot";
import { buildStockProjection, type StockProjection } from "./stock-projection";
import type { Finding, IncomingSupply, InsightSettings, Severity, VariantSnapshot } from "./types";

/**
 * Where a product stands today, worked out from the stock and open orders as they are now:
 * - NEEDS_ORDER: at risk and nothing is on the way.
 * - ORDER_LATE: an order exists but arrives after the product runs out.
 * - ORDER_PARTIAL: an order exists but the goods on the way still do not cover the need.
 * - ORDER_TIGHT: an order exists and arrives before the product runs out, but with little margin.
 * - COVERED: no risk left, because an order covers it or the stock is enough.
 * Nothing here is stored: it changes with every sale, receipt, new order or cancellation.
 */
export type SupplyState = "NEEDS_ORDER" | "ORDER_LATE" | "ORDER_PARTIAL" | "ORDER_TIGHT" | "COVERED";

export interface SupplyEvaluation {
  state: SupplyState;
  /** For COVERED: what covers it. */
  coveredBy: "ORDER" | "STOCK" | null;
  /** The worse of the stock-out risk and the suggestion's urgency; null when nothing is at risk. */
  severity: Severity | null;
  /** The stock-out or low-stock alert as it stands now. */
  finding: Finding | null;
  /** The quantity to order now, already net of what is on the way. */
  suggestion: ReplenishmentSuggestion | null;
  stockAvailable: number;
  /** What can be sold today: lots before their handling mark and the stock outside lots. */
  sellableNow: number;
  /** Units of lots already at or past their handling mark, still in stock (to hand back or pull, not to sell). */
  atMarkUnits: number;
  /** What can be sold today less what is expected to reach its mark unsold (the stock the order position counts). */
  sellableStock: number;
  incoming: IncomingSupply[];
  onOrder: number;
  hasOverdueOrder: boolean;
  /** The stock over the next days; null without a forecast or sales average to walk with. */
  projection: StockProjection | null;
  /** The days the replenishment rule looks ahead (lead time plus review period); null without supplier terms. */
  coverDays: number | null;
  /** How many active suppliers carry the product; null when unknown. */
  supplierCount: number | null;
}

/** Sales-based facts a live stock check does not read; they come from the stored alert instead. */
export interface StoredDemand {
  avgDaily30?: number;
  sold30?: number;
  possibleStockoutBias?: boolean;
}

const RANK: Record<Severity, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
const worse = (a: Severity | null, b: Severity | null) => (a === null ? b : b === null ? a : RANK[b] > RANK[a] ? b : a);

/**
 * Runs the same rules as the nightly analysis (stock-out risk, low stock, replenishment) on the given product,
 * so the nightly run and the live view cannot disagree about identical data.
 */
export function evaluateSupply(
  variant: VariantSnapshot,
  today: string,
  settings: InsightSettings,
  demand: StoredDemand = {},
): SupplyEvaluation {
  const v: VariantSnapshot = {
    ...variant,
    avgDaily30: demand.avgDaily30 ?? variant.avgDaily30,
    sold30: demand.sold30 ?? variant.sold30,
    possibleStockoutBias: demand.possibleStockoutBias ?? variant.possibleStockoutBias,
  };
  const snapshot = { asOf: addDays(today, -1), today, variants: [v] };
  // Like the nightly run, the demand rules skip products that are too new to judge.
  const mature = v.ageDays >= settings.minHistoryDays ? snapshot : { ...snapshot, variants: [] };
  const merged = mergeStockoutWithLowStock(detectStockoutRisk(mature, settings), detectLowStock(mature, settings));
  const lowStock = merged.lowStock[0] ?? null;
  const finding = merged.stockout[0] ?? lowStock;
  const suggestion = suggestReplenishment(v, today, settings);

  const incoming = v.incoming ?? [];
  const forecast = v.forecast?.status === "OK" ? v.forecast : null;
  const { opening, sellableStock } = sellableStockOf(v, today, settings, forecast && forecast.dailyRate > 0 ? forecast.dailyRates : v.avgDaily30);
  const severity = worse(finding?.severity ?? null, suggestion?.urgency ?? null);

  let state: SupplyState;
  let coveredBy: SupplyEvaluation["coveredBy"] = null;
  if (!finding && !suggestion) {
    state = "COVERED";
    coveredBy = incoming.length ? "ORDER" : "STOCK";
  } else if (!incoming.length) state = "NEEDS_ORDER";
  else if (finding?.type === "STOCKOUT_RISK" && finding.severity === "CRITICAL") state = "ORDER_LATE";
  else if (suggestion || lowStock) state = "ORDER_PARTIAL";
  else state = "ORDER_TIGHT";

  return {
    state, coveredBy, severity, finding, suggestion,
    stockAvailable: v.stockAvailable, sellableNow: opening.sellableNow, atMarkUnits: opening.atMarkUnits, sellableStock, incoming,
    onOrder: incoming.reduce((sum, po) => sum + po.qty, 0),
    hasOverdueOrder: incoming.some((po) => po.overdue),
    projection: buildStockProjection(v, today, suggestion, settings),
    coverDays: v.supply ? v.supply.leadTimeDays + v.supply.reviewPeriodDays : null,
    supplierCount: v.supply?.supplierCount ?? null,
  };
}

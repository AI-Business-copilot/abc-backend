import { Prisma } from "@prisma/client";

import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { insightHiddenWhere, type HideRow } from "./alert-hides";
import { loadLiveSupply, presentSupply, type LiveSupply, type SupplyView } from "./live-supply.service";
import { INSIGHT_GROUP_TYPES, type InsightType, type Severity } from "./types";

/** The alert types that depend on stock and orders on the way, and so are shown as they stand now. */
export const STOCK_RISK_TYPES: readonly InsightType[] = INSIGHT_GROUP_TYPES.out_of_stock;
export const isStockRiskType = (type: string) => (STOCK_RISK_TYPES as readonly string[]).includes(type);

const WEIGHT: Record<Severity, number> = { CRITICAL: 100, HIGH: 70, MEDIUM: 40, LOW: 10 };
const MAX_VALUE_SHARE = 30;

export interface StoredInsight {
  id: string;
  type: string;
  variantId: string;
  severity: string;
  valueAtRisk: { toString(): string } | number | null;
  priorityScore: number;
  metrics: unknown;
}

export interface LiveInsight {
  severity: Severity;
  valueAtRisk: number | null;
  priorityScore: number;
  metrics: Record<string, unknown>;
  supply: SupplyView;
  /** No risk left: stock or the orders on the way cover it. */
  covered: boolean;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const severityOf = (value: string): Severity => (value in WEIGHT ? value as Severity : "LOW");

/**
 * The alert as it stands now. When the live rule still reports the same kind of alert, its numbers replace the stored
 * ones (same fields, so the screens read them unchanged); if the kind changed during the day the stored numbers stay
 * until the next analysis, and the state still follows the live stock and orders.
 */
export function overlayInsight(row: StoredInsight, live: LiveSupply): LiveInsight {
  const stored = severityOf(row.severity);
  const storedValue = row.valueAtRisk === null ? null : Number(row.valueAtRisk.toString());
  const sameKind = live.finding?.type === row.type;
  const covered = live.state === "COVERED";
  const severity = covered ? stored : sameKind ? live.finding!.severity : live.severity ?? stored;
  const valueAtRisk = sameKind ? live.finding!.valueAtRisk : storedValue;
  // Keep the stored value share (up to 30 points) and rescale it by how the value at risk moved.
  const storedShare = Math.min(MAX_VALUE_SHARE, Math.max(0, row.priorityScore - WEIGHT[stored]));
  const share = !valueAtRisk || valueAtRisk <= 0 ? 0
    : storedValue && storedValue > 0 ? Math.min(MAX_VALUE_SHARE, storedShare * (valueAtRisk / storedValue)) : storedShare;
  return {
    severity,
    valueAtRisk,
    priorityScore: Math.round(WEIGHT[severity] + share),
    metrics: sameKind ? live.finding!.metrics : asRecord(row.metrics),
    supply: presentSupply(live),
    covered,
  };
}

/**
 * How many alerts are open and not hidden, counting stock-risk alerts as they stand now (the ones stock or orders on
 * the way already cover are not open). If the live view cannot be read the stored alerts are counted.
 */
export async function countOpenInsights(businessId: string, hides: readonly HideRow[]): Promise<number> {
  const hiddenWhere = insightHiddenWhere(hides);
  const notHidden: Prisma.AiInsightWhereInput[] = hiddenWhere ? [{ NOT: hiddenWhere }] : [];
  const active: Prisma.AiInsightWhereInput = { businessId, status: { not: "RESOLVED" } };
  const [others, stockRows] = await Promise.all([
    prisma.aiInsight.count({ where: { AND: [{ ...active, type: { notIn: [...STOCK_RISK_TYPES] } }, ...notHidden] } }),
    prisma.aiInsight.findMany({
      where: { AND: [{ ...active, type: { in: [...STOCK_RISK_TYPES] } }, ...notHidden] },
      select: { id: true, type: true, severity: true, valueAtRisk: true, priorityScore: true, variantId: true, metrics: true },
    }),
  ]);
  let live = new Map<string, LiveInsight>();
  try {
    live = await liveInsightsFor(businessId, stockRows);
  } catch (error) {
    console.error(`Live stock view unavailable for business ${businessId}.`, error);
  }
  return others + stockRows.filter((row) => !live.get(row.id)?.covered).length;
}

const demandOf = (row: StoredInsight) => {
  // A low-stock alert carries the sales averages a stock-only read does not have.
  if (row.type !== "LOW_STOCK") return undefined;
  const metrics = asRecord(row.metrics);
  return {
    avgDaily30: typeof metrics.avgDaily30 === "number" ? metrics.avgDaily30 : undefined,
    sold30: typeof metrics.sold30 === "number" ? metrics.sold30 : undefined,
    possibleStockoutBias: typeof metrics.possibleStockoutBias === "boolean" ? metrics.possibleStockoutBias : undefined,
  };
};

/**
 * Live view of the stock-risk alerts among these rows, by row id. Alerts whose product cannot be re-evaluated
 * (an out-of-date forecast, an inactive product) are left out, so callers keep what was stored for them.
 */
export async function liveInsightsFor(businessId: string, rows: readonly StoredInsight[]): Promise<Map<string, LiveInsight>> {
  const result = new Map<string, LiveInsight>();
  const stockRows = rows.filter((row) => isStockRiskType(row.type));
  if (!stockRows.length) return result;

  const demand = new Map<string, ReturnType<typeof demandOf>>();
  for (const row of stockRows) if (row.type === "LOW_STOCK") demand.set(row.variantId, demandOf(row));
  const live = await loadLiveSupply(businessId, [...new Set(stockRows.map((row) => row.variantId))].map((variantId) => ({ variantId, demand: demand.get(variantId) })));
  for (const row of stockRows) {
    const supply = live.get(row.variantId);
    if (supply) result.set(row.id, overlayInsight(row, supply));
  }
  return result;
}

/** The live stock picture behind one stock-risk alert; undefined when the product cannot be re-evaluated now. */
export async function liveSupplyOf(businessId: string, row: StoredInsight): Promise<LiveSupply | undefined> {
  const live = await loadLiveSupply(businessId, [{ variantId: row.variantId, demand: demandOf(row) }]);
  return live.get(row.variantId);
}

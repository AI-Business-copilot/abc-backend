import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { SIMPLE_METHODS, type BacktestScore, type ForecastResult, type SimpleMethod } from "./forecast";

/** SERVED: the forecast as the owner gets it, with the shop's corrections of each week's time; MODEL: the model alone. */
export type ComparedMethod = "SERVED" | "MODEL" | "WEEKDAY_MEAN" | "MEAN_28" | "SES" | "CROSTON_SBA";

const SIMPLE_NAMES: Record<SimpleMethod, ComparedMethod> = { weekday: "WEEKDAY_MEAN", ses: "SES", croston: "CROSTON_SBA" };
/** Two errors closer than this are called equal: a few weeks of one product cannot tell them apart. */
export const EQUAL_MARGIN = 0.05;
/** Past weeks a product needs before it counts. */
export const MIN_WEEKS = 2;

export interface MethodComparison {
  asOf: string | null;
  /** Products every method was scored on, and their weeks and units sold over those weeks. */
  products: number;
  weeks: number;
  units: number;
  /** Error and lean of each method pooled over the products, best first. */
  methods: Array<{ method: ComparedMethod; wape: number; bias: number }>;
  /**
   * Products where the forecast as served (the model alone when that was not scored) was closer than the weekday reference,
   * about as close, or further off.
   */
  versusReference: { better: number; equal: number; worse: number };
  /** Products of the analysis whose forecast in use is the 28-day mean, not the model (too few sales or clean days). */
  fallbackProducts: number;
}

const round = (value: number) => Math.round(value * 10_000) / 10_000;

/**
 * Pools the per-product backtests of one analysis: every method is scored on the same past weeks of the same products,
 * weighted by what each product sold, so a fast seller counts more than a slow one.
 */
export function compareMethods(backtests: Array<BacktestScore | null | undefined>): Omit<MethodComparison, "asOf" | "fallbackProducts"> {
  type Score = { mae: number; wape: number; bias: number };
  const usable = (score: BacktestScore["model"] | undefined): score is Score => !!score && score.wape !== null && score.bias !== null;
  const counted: Array<{ actual: number; count: number; scores: Map<ComparedMethod, Score>; served: Score | null }> = [];
  for (const backtest of backtests) {
    if (!backtest || backtest.count < MIN_WEEKS || !backtest.actual || !backtest.simple) continue;
    const scores: Array<[ComparedMethod, BacktestScore["model"]]> = [
      ["MODEL", backtest.model], ["MEAN_28", backtest.mean28],
      ...SIMPLE_METHODS.map((name): [ComparedMethod, BacktestScore["model"]] => [SIMPLE_NAMES[name], backtest.simple?.[name] ?? null]),
    ];
    if (!scores.every(([, score]) => usable(score))) continue;
    counted.push({
      actual: backtest.actual, count: backtest.count, scores: new Map(scores as Array<[ComparedMethod, Score]>),
      served: usable(backtest.served) ? backtest.served : null,
    });
  }
  // The served forecast is listed only when every product has it, so all rows rest on the same products.
  const withServed = counted.length > 0 && counted.every((product) => product.served);
  const sums = new Map<ComparedMethod, { error: number; lean: number }>();
  const versusReference = { better: 0, equal: 0, worse: 0 };
  let weeks = 0, units = 0;
  for (const product of counted) {
    weeks += product.count; units += product.actual;
    if (withServed) product.scores.set("SERVED", product.served!);
    for (const [method, score] of product.scores) {
      const sum = sums.get(method) ?? { error: 0, lean: 0 };
      sum.error += score.wape * product.actual;
      sum.lean += score.bias * product.actual;
      sums.set(method, sum);
    }
    const gap = product.scores.get(withServed ? "SERVED" : "MODEL")!.wape - product.scores.get("WEEKDAY_MEAN")!.wape;
    if (Math.abs(gap) <= EQUAL_MARGIN) versusReference.equal += 1;
    else if (gap < 0) versusReference.better += 1;
    else versusReference.worse += 1;
  }
  const products = counted.length;
  const methods = units > 0
    ? [...sums].map(([method, sum]) => ({ method, wape: round(sum.error / units), bias: round(sum.lean / units) }))
      .sort((a, b) => a.wape - b.wape)
    : [];
  return { products, weeks, units: round(units), methods, versusReference };
}

/** The comparison of the newest forecasts of a shop. */
export async function latestMethodComparison(businessId: string): Promise<MethodComparison> {
  const rows = await prisma.aiForecast.findMany({ where: { businessId, status: "OK" }, select: { asOf: true, result: true } });
  if (!rows.length) return { asOf: null, ...compareMethods([]), fallbackProducts: 0 };
  const newest = Math.max(...rows.map((row) => row.asOf.getTime()));
  const current = rows.filter((row) => row.asOf.getTime() === newest).map((row) => (row.result as unknown as ForecastResult | null)?.details);
  return {
    asOf: new Date(newest).toISOString().slice(0, 10),
    ...compareMethods(current.map((details) => details?.backtest)),
    fallbackProducts: current.filter((details) => details?.selectionReason && details.selectionReason !== "MODEL").length,
  };
}

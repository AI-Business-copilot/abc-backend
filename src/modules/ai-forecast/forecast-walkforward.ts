import { addDays, daysBetween } from "../ai-insights/snapshot/build-snapshot";
import type { ForecastAdjustments } from "./forecast";
import { chanceError, computeCorrection, ordinaryWindows, SALES_DISPERSION } from "./forecast-accuracy";
import { adjustmentsOf, FACTOR_RULES, type FactorDay } from "./forecast-factors";
import { factorsAsOf, type FactorEvidence, type DailySales } from "./forecast-factors.service";
import { measureIntervals, quantileLoss, scaleBand, scalesFor, type IntervalWeek } from "./forecast-intervals";

/**
 * A walk-forward check of the forecast with the rules as they stand now, read from the shop's own past: every judged week of
 * a product's official forecast is forecast again with only what was known before it (factors and level learned from weeks
 * that had ended), and scored against what sold, beside the model alone, the forecast as it was served then and the 28-day
 * mean. Errors are split by the kind of day, so a change that helps promotion days and hurts ordinary ones shows as such.
 * Nothing is written anywhere; the model's own daily forecasts are the stored ones, so the model itself is not re-run.
 */

export const WALK_METHODS = ["MODEL", "SERVED_THEN", "FACTORS", "LEVEL", "CURRENT", "MEAN_28"] as const;
export type WalkMethod = (typeof WALK_METHODS)[number];
export const DAY_KINDS = ["ORDINARY", "PROMOTION", "EVENT", "PROMO_EVENT"] as const;
export type DayKind = (typeof DAY_KINDS)[number];
export type Slice = DayKind | "ALL";

/** The bounds the forecast service keeps a day's product of factors in (abc-ml `adjustments.py`). */
const SERVED_BOUNDS = { min: 0.5, max: 2 } as const;
/** Days the 28-day mean needs that ended in stock before it is trusted. */
const MEAN_MIN_DAYS = 7;
const WEEK_DAYS = 7;

export const dayKind = (day: FactorDay): DayKind => {
  const promoted = Math.max(day.plannedDiscount, day.actualDiscount) >= FACTOR_RULES.promotion.minDiscount;
  return promoted ? (day.events.length ? "PROMO_EVENT" : "PROMOTION") : day.events.length ? "EVENT" : "ORDINARY";
};

/** What the forecast service multiplies a day by for the shop's factors, as `day_multipliers` does it. */
export function dayMultiplier(adjustments: ForecastAdjustments | undefined, day: FactorDay): number {
  if (!adjustments) return 1;
  let factor = adjustments.weekday?.[day.weekday] ?? 1;
  const promoted = day.plannedDiscount >= FACTOR_RULES.promotion.minDiscount;
  if (promoted && adjustments.promotion !== undefined) factor *= adjustments.promotion;
  for (const event of day.events) {
    const key = event.phase === "BUILDUP" ? "buildup" : "after";
    factor *= adjustments.events?.[event.group]?.[key] ?? 1;
    if (promoted) factor *= adjustments.overlaps?.[event.group]?.[key] ?? 1;
  }
  return Math.min(SERVED_BOUNDS.max, Math.max(SERVED_BOUNDS.min, factor));
}

/** The mean of the 28 days up to `asOf` that ended in stock; null with fewer than a week of them. */
export function mean28(record: DailySales | undefined, asOf: string): number | null {
  if (!record) return null;
  let total = 0, count = 0;
  for (let back = 0; back < 28; back++) {
    const index = daysBetween(record.firstDay, addDays(asOf, -back));
    if (index < 0 || index >= record.sales.length || record.stockout[index] === true) continue;
    total += record.sales[index]; count += 1;
  }
  return count >= MEAN_MIN_DAYS ? total / count : null;
}

export interface WalkForwardReport {
  from: string | null;
  to: string | null;
  /** Product-weeks scored, and products. */
  weeks: number;
  products: number;
  /** Units sold on the scored days, by kind of day. */
  sold: Record<Slice, number>;
  /** Sum of |forecast - sold| over sold, the days of one kind in one product-week summed first; null without sales. */
  error: Record<WalkMethod, Record<Slice, number | null>>;
  /** (forecast - sold) / sold over all scored days: positive when forecasts ran high. */
  bias: Record<WalkMethod, number | null>;
  /**
   * The error chance alone gives at these sales (`chanceError` of each summed group, at the dispersion the code assumes):
   * no forecast does much better.
   */
  chance: Record<Slice, number | null>;
  /**
   * Squared miss of the best method's product-weeks over what it forecast. Were that forecast exact it would be the true
   * dispersion of sales (variance over mean); any forecast error only adds to it, so it is an upper bound on it, and
   * `chanceAtBound` is the chance error at that bound when it is below the dispersion assumed.
   */
  dispersionBound: number | null;
  chanceAtBound: number | null;
}

const slices: readonly Slice[] = ["ALL", ...DAY_KINDS];
const round = (value: number) => Number(value.toFixed(3));

/**
 * Scores every judged product-week of the evidence from `from` on (all of them by default). Weeks whose 28-day mean cannot be
 * read are left out for every method, so all are scored on the same days.
 */
export function walkForward(evidence: FactorEvidence, options: { from?: string } = {}): WalkForwardReport {
  const byCut = new Map<string, { adjustments: Map<string, ForecastAdjustments>; scales: Map<string, number> }>();
  const ids = [...new Set(evidence.days.map((day) => day.variantId))];
  const rulesAt = (cut: string) => {
    let entry = byCut.get(cut);
    if (!entry) {
      const known = evidence.days.filter((day) => addDays(day.asOf, WEEK_DAYS) <= cut);
      const windows = ordinaryWindows(known);
      entry = {
        adjustments: adjustmentsOf(factorsAsOf(evidence, cut), ids),
        scales: new Map(ids.map((id) => [id, computeCorrection(windows.get(id) ?? []).scale])),
      };
      byCut.set(cut, entry);
    }
    return entry;
  };

  const blocks = new Map<string, FactorDay[]>();
  for (const day of evidence.days) {
    if (options.from && day.asOf < options.from) continue;
    blocks.set(day.block, [...(blocks.get(day.block) ?? []), day]);
  }

  // Per method and slice: sold, forecast and absolute error, summed over (product-week, kind) groups.
  const totals = new Map<string, { sold: number; forecast: number; error: number; chance: number }>();
  const add = (method: string, slice: Slice, sold: number, forecast: number) => {
    const entry = totals.get(`${method}|${slice}`) ?? { sold: 0, forecast: 0, error: 0, chance: 0 };
    entry.sold += sold; entry.forecast += forecast; entry.error += Math.abs(forecast - sold); entry.chance += chanceError(sold);
    totals.set(`${method}|${slice}`, entry);
  };
  const squares = new Map<WalkMethod, { squared: number; forecast: number }>();
  let weeks = 0, from: string | null = null, to: string | null = null;
  const products = new Set<string>();
  for (const days of blocks.values()) {
    const { variantId, asOf } = days[0];
    const mean = mean28(evidence.sales?.get(variantId), asOf);
    if (mean === null) continue;
    const rules = rulesAt(asOf);
    const adjustments = rules.adjustments.get(variantId);
    const scale = rules.scales.get(variantId) ?? 1;
    const forecastOf: Record<WalkMethod, (day: FactorDay) => number> = {
      MODEL: (day) => day.predicted,
      SERVED_THEN: (day) => day.predicted * day.factor * (day.scale ?? 1),
      FACTORS: (day) => day.predicted * dayMultiplier(adjustments, day),
      LEVEL: (day) => day.predicted * scale,
      CURRENT: (day) => day.predicted * dayMultiplier(adjustments, day) * scale,
      MEAN_28: () => mean,
    };
    for (const method of WALK_METHODS) {
      const groups = new Map<Slice, { sold: number; forecast: number }>();
      for (const day of days) {
        for (const slice of ["ALL", dayKind(day)] as const) {
          const group = groups.get(slice) ?? { sold: 0, forecast: 0 };
          group.sold += day.actual; group.forecast += forecastOf[method](day);
          groups.set(slice, group);
        }
      }
      for (const [slice, group] of groups) add(method, slice, group.sold, group.forecast);
      const all = groups.get("ALL")!;
      const square = squares.get(method) ?? { squared: 0, forecast: 0 };
      square.squared += (all.sold - all.forecast) ** 2; square.forecast += all.forecast;
      squares.set(method, square);
    }
    weeks += 1; products.add(variantId);
    if (from === null || asOf < from) from = asOf;
    if (to === null || asOf > to) to = asOf;
  }

  const read = (method: string, slice: Slice) => totals.get(`${method}|${slice}`);
  const share = (value: number | undefined, sold: number | undefined) => (sold && sold > 0 && value !== undefined ? round(value / sold) : null);
  const record = <T>(make: (slice: Slice) => T) => Object.fromEntries(slices.map((slice) => [slice, make(slice)])) as Record<Slice, T>;
  const errors = WALK_METHODS.map((method) => ({ method, error: read(method, "ALL")?.error ?? Infinity }));
  const best = errors.reduce((a, b) => (b.error < a.error ? b : a)).method;
  const square = squares.get(best);
  const bound = square && square.forecast > 0 ? square.squared / square.forecast : null;
  const allChance = read("MODEL", "ALL");
  return {
    from, to, weeks, products: products.size,
    dispersionBound: bound === null ? null : round(bound),
    chanceAtBound: bound !== null && bound < SALES_DISPERSION && allChance && allChance.sold > 0
      ? round(allChance.chance * Math.sqrt(bound / SALES_DISPERSION) / allChance.sold) : null,
    sold: record((slice) => read("MODEL", slice)?.sold ?? 0),
    error: Object.fromEntries(WALK_METHODS.map((method) => [method, record((slice) => share(read(method, slice)?.error, read(method, slice)?.sold))])) as WalkForwardReport["error"],
    bias: Object.fromEntries(WALK_METHODS.map((method) => {
      const all = read(method, "ALL");
      return [method, all && all.sold > 0 ? round((all.forecast - all.sold) / all.sold) : null];
    })) as WalkForwardReport["bias"],
    chance: record((slice) => share(read("MODEL", slice)?.chance, read("MODEL", slice)?.sold)),
  };
}

export type Band = "p25_p75" | "p10_p90" | "p05_p95";
export const BANDS: Record<Band, { low: "p25" | "p10" | "p05"; high: "p75" | "p90" | "p95"; nominal: number }> = {
  p25_p75: { low: "p25", high: "p75", nominal: 0.5 },
  p10_p90: { low: "p10", high: "p90", nominal: 0.8 },
  p05_p95: { low: "p05", high: "p95", nominal: 0.9 },
};

export interface CoverageWeek {
  actual: number;
  quantiles: Record<"p05" | "p10" | "p25" | "p50" | "p75" | "p90" | "p95", number>;
  /** Whether the week held a promotion or event day. */
  special: boolean;
}

export interface CoverageReport {
  weeks: number;
  /** Per band and kind of week: share of weeks whose sales fell inside, below and above it, against what it promises. */
  bands: Record<Band, Record<"ALL" | "ORDINARY" | "SPECIAL", { weeks: number; inside: number | null; below: number | null; above: number | null }> & { nominal: number }>;
}

/**
 * How often what sold in a week fell inside the expected range shown for it: a 10-90 range should hold about 80% of weeks,
 * with the misses split evenly below and above. Read on whole weeks only (every day judged), as the range is for the week.
 */
export function intervalCoverage(weeks: readonly CoverageWeek[]): CoverageReport {
  const bands = {} as CoverageReport["bands"];
  for (const [band, spec] of Object.entries(BANDS) as Array<[Band, (typeof BANDS)[Band]]>) {
    const of = (list: readonly CoverageWeek[]) => {
      const n = list.length;
      const below = list.filter((week) => week.actual < week.quantiles[spec.low]).length;
      const above = list.filter((week) => week.actual > week.quantiles[spec.high]).length;
      return { weeks: n, inside: n ? round((n - below - above) / n) : null, below: n ? round(below / n) : null, above: n ? round(above / n) : null };
    };
    bands[band] = { nominal: spec.nominal, ALL: of(weeks), ORDINARY: of(weeks.filter((week) => !week.special)), SPECIAL: of(weeks.filter((week) => week.special)) };
  }
  return { weeks: weeks.length, bands };
}

export interface IntervalWalkForward {
  /** Coverage of the ranges as the service gave them, and as calibrated with only the weeks ended before each one. */
  before: CoverageReport;
  after: CoverageReport;
  /** Quantile loss per unit sold, by kind of week: lower is a better range. */
  loss: Record<"ALL" | "ORDINARY" | "SPECIAL", { before: number; after: number }>;
  /** Weeks whose range the calibration moved. */
  moved: number;
}

/** Walks the shop's whole weeks forward: each one's range calibrated as the rules would have done on its day. */
export function intervalWalkForward(weeks: readonly IntervalWeek[], options: { from?: string } = {}): IntervalWalkForward {
  const sorted = [...weeks].sort((a, b) => a.asOf.localeCompare(b.asOf));
  const byCut = new Map<string, ReturnType<typeof measureIntervals>>();
  const scored = sorted.filter((week) => !options.from || week.asOf >= options.from);
  const calibrated: IntervalWeek[] = [];
  let moved = 0;
  for (const week of scored) {
    let calibration = byCut.get(week.asOf);
    if (!calibration) {
      calibration = measureIntervals(sorted.filter((item) => addDays(item.asOf, WEEK_DAYS) <= week.asOf));
      byCut.set(week.asOf, calibration);
    }
    const scales = scalesFor(calibration, week.special ? "SPECIAL" : "ORDINARY");
    if (scales) moved += 1;
    calibrated.push({ ...week, quantiles: scaleBand(week.quantiles, scales) });
  }
  const lossOf = (list: readonly IntervalWeek[]) => Number(quantileLoss(list, null).toFixed(4));
  const loss = {} as IntervalWalkForward["loss"];
  for (const kind of ["ALL", "ORDINARY", "SPECIAL"] as const) {
    const pick = (week: IntervalWeek) => kind === "ALL" || (kind === "SPECIAL") === week.special;
    loss[kind] = { before: lossOf(scored.filter(pick)), after: lossOf(calibrated.filter(pick)) };
  }
  return { before: intervalCoverage(scored), after: intervalCoverage(calibrated), loss, moved };
}

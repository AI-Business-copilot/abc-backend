import type { ForecastQuantiles, QuantileBand } from "./forecast";

/**
 * The shop's own calibration of the expected range. The forecast service learned its ranges on simulated worlds, and tells
 * apart only weeks with a promotion or a closed day: around gift days and sales a shop can sell well above its range while
 * its ordinary weeks stay well inside. So the backend reads how often what sold in a past week fell inside the range shown
 * for it, separately for ordinary weeks and weeks with a promotion or event day, and widens or narrows each side of the range
 * (the distance of every quantile from the median) until it held as often as it promises. Only a calibration that would
 * have made the newest weeks' ranges better (by the quantile loss) is used. The median itself never moves.
 */

export type IntervalStratum = "ORDINARY" | "SPECIAL";
export type SideLevel = "p05" | "p10" | "p25" | "p75" | "p90" | "p95";
export type BandScales = Record<SideLevel, number>;
export type IntervalStatus = "READY" | "NO_CHANGE" | "NOT_HELPFUL" | "WAITING";

export const SIDE_LEVELS: ReadonlyArray<[SideLevel, number]> = [
  ["p05", 0.05], ["p10", 0.1], ["p25", 0.25], ["p75", 0.75], ["p90", 0.9], ["p95", 0.95],
];

export const INTERVAL_RULES = {
  /** Whole weeks of a kind needed before its range is recalibrated. */
  minWeeks: 60,
  /** A thin estimate is pulled towards no change: with `prior` weeks it moves halfway. */
  prior: 60,
  /** The newest share of the weeks the calibration learned from the older ones is checked on, at least `minCheckWeeks`. */
  checkShare: 0.25,
  minCheckWeeks: 30,
  /** Relative drop of the quantile loss the check must show. */
  minImprovement: 0.01,
  /** A scale closer to 1 than this everywhere is not worth a change. */
  minDeviation: 0.05,
  min: 0.5,
  max: 2.5,
} as const;

/** One past whole week of a product (every day judged): what sold, the range shown before any calibration, its kind. */
export interface IntervalWeek {
  asOf: string;
  actual: number;
  quantiles: QuantileBand;
  special: boolean;
}

export interface StratumCalibration {
  status: IntervalStatus;
  waitingFor?: "DATA" | "CHECK";
  weeks: number;
  /** Whole weeks of the kind needed before it is measured. */
  requiredWeeks: number;
  /** The scale of each quantile's distance from the median; null until there is enough data. */
  scales: BandScales | null;
  /** Share of the weeks inside the 10-90 range as shown (all weeks of the kind). */
  coverage80: number | null;
  /** On the newest weeks: quantile loss and 10-90 coverage with the range as shown and as calibrated from the older weeks. */
  check: { weeks: number; before: number; after: number; coverageBefore: number; coverageAfter: number } | null;
}

export interface IntervalCalibration {
  ORDINARY: StratumCalibration;
  SPECIAL: StratumCalibration;
}

const round = (value: number, digits = 3) => Number(value.toFixed(digits));

function quantile(sorted: readonly number[], level: number): number {
  const position = (sorted.length - 1) * level;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

/** Each quantile moved `scale` times its distance from the median, kept in order and not below zero. */
export function scaleBand(band: QuantileBand, scales: BandScales | null | undefined): QuantileBand {
  if (!scales) return band;
  const out = { ...band };
  for (const [key] of SIDE_LEVELS) out[key] = Math.max(0, band.p50 + scales[key] * (band[key] - band.p50));
  const order: Array<keyof QuantileBand> = ["p05", "p10", "p25", "p50", "p75", "p90", "p95"];
  for (let index = order.indexOf("p50") - 1; index >= 0; index--) out[order[index]] = Math.min(out[order[index]], out[order[index + 1]]);
  for (let index = order.indexOf("p50") + 1; index < order.length; index++) out[order[index]] = Math.max(out[order[index]], out[order[index - 1]]);
  return out;
}

/**
 * The scales that make each quantile hold as often as it promises over the weeks: for an upper quantile, the share of weeks
 * whose sales went beyond the median by more than `scale` times its distance must be 1 - level. Pulled towards 1.
 */
function learnScales(weeks: readonly IntervalWeek[]): BandScales {
  // The median is left where the service put it: moving it as well made the newest weeks' ranges no better.
  const shrink = (raw: number, n: number) => 1 + (raw - 1) * (n / (n + INTERVAL_RULES.prior));
  const scales = {} as BandScales;
  for (const [key, level] of SIDE_LEVELS) {
    const upper = level > 0.5;
    const ratios: number[] = [];
    for (const week of weeks) {
      const distance = upper ? week.quantiles[key] - week.quantiles.p50 : week.quantiles.p50 - week.quantiles[key];
      if (!(distance > 1e-9)) continue;
      ratios.push((upper ? week.actual - week.quantiles.p50 : week.quantiles.p50 - week.actual) / distance);
    }
    if (!ratios.length) { scales[key] = 1; continue; }
    ratios.sort((a, b) => a - b);
    const raw = Math.max(0, quantile(ratios, upper ? level : 1 - level));
    const shrunk = shrink(raw, ratios.length);
    scales[key] = round(Math.min(INTERVAL_RULES.max, Math.max(INTERVAL_RULES.min, shrunk)));
  }
  return scales;
}

/** Mean quantile (pinball) loss of the bands over the weeks, per unit sold: lower is a better range. */
export function quantileLoss(weeks: readonly IntervalWeek[], scales: BandScales | null): number {
  let loss = 0, sold = 0;
  for (const week of weeks) {
    const band = scaleBand(week.quantiles, scales);
    for (const [key, level] of SIDE_LEVELS) {
      const miss = week.actual - band[key];
      loss += miss >= 0 ? level * miss : (level - 1) * miss;
    }
    sold += week.actual;
  }
  return sold > 0 ? loss / sold : 0;
}

const coverage80 = (weeks: readonly IntervalWeek[], scales: BandScales | null) => {
  if (!weeks.length) return 0;
  const inside = weeks.filter((week) => {
    const band = scaleBand(week.quantiles, scales);
    return week.actual >= band.p10 && week.actual <= band.p90;
  }).length;
  return inside / weeks.length;
};

function calibrateStratum(weeks: readonly IntervalWeek[]): StratumCalibration {
  const rules = INTERVAL_RULES;
  const base = { weeks: weeks.length, requiredWeeks: rules.minWeeks, coverage80: weeks.length ? round(coverage80(weeks, null)) : null };
  if (weeks.length < rules.minWeeks) return { ...base, status: "WAITING", waitingFor: "DATA", scales: null, check: null };
  const scales = learnScales(weeks);
  const sorted = [...weeks].sort((a, b) => a.asOf.localeCompare(b.asOf));
  const days = [...new Set(sorted.map((week) => week.asOf))];
  // The newest forecast days, whole, as many as it takes to hold the check's share of the weeks.
  const wanted = Math.max(rules.minCheckWeeks, Math.ceil(weeks.length * rules.checkShare));
  let cut = days.length;
  while (cut > 1 && sorted.filter((week) => week.asOf >= days[cut - 1]).length < wanted) cut -= 1;
  const test = sorted.filter((week) => week.asOf >= days[cut - 1]);
  const train = sorted.filter((week) => week.asOf < days[cut - 1]);
  const learned = train.length >= rules.minWeeks ? learnScales(train) : null;
  const check = learned && test.length >= rules.minCheckWeeks ? {
    weeks: test.length, before: round(quantileLoss(test, null), 4), after: round(quantileLoss(test, learned), 4),
    coverageBefore: round(coverage80(test, null)), coverageAfter: round(coverage80(test, learned)),
  } : null;
  const deviation = Math.max(...SIDE_LEVELS.map(([key]) => Math.abs(scales[key] - 1)));
  if (deviation < rules.minDeviation) return { ...base, status: "NO_CHANGE", scales, check };
  if (!check) return { ...base, status: "WAITING", waitingFor: "CHECK", scales, check };
  return { ...base, status: check.after < check.before * (1 - rules.minImprovement) ? "READY" : "NOT_HELPFUL", scales, check };
}

/** The shop's calibration of the expected range, per kind of week, from its past whole weeks. */
export function measureIntervals(weeks: readonly IntervalWeek[]): IntervalCalibration {
  return { ORDINARY: calibrateStratum(weeks.filter((week) => !week.special)), SPECIAL: calibrateStratum(weeks.filter((week) => week.special)) };
}

/** What the next forecast's ranges are moved by: the scales of the kinds that passed the check. */
export function scalesFor(calibration: IntervalCalibration | null | undefined, stratum: IntervalStratum): BandScales | null {
  const entry = calibration?.[stratum];
  return entry?.status === "READY" ? entry.scales : null;
}

/**
 * The forecast's ranges calibrated: each window takes the scales of its kind (special when any of its days holds a planned
 * promotion or event). Returns null when nothing moves.
 */
export function calibrateQuantiles(
  quantiles: ForecastQuantiles, calibration: IntervalCalibration | null | undefined, specialWithin: (days: number) => boolean,
): { quantiles: ForecastQuantiles; strata: Record<keyof ForecastQuantiles, IntervalStratum> } | null {
  const windows = [["d7", 7], ["d14", 14], ["d28", 28]] as const;
  const strata = Object.fromEntries(windows.map(([key, days]) => [key, specialWithin(days) ? "SPECIAL" : "ORDINARY"])) as Record<keyof ForecastQuantiles, IntervalStratum>;
  if (!windows.some(([key]) => scalesFor(calibration, strata[key]))) return null;
  const out = { ...quantiles };
  for (const [key] of windows) out[key] = scaleBand(quantiles[key], scalesFor(calibration, strata[key]));
  return { quantiles: out, strata };
}

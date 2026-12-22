import { addDays, daysBetween } from "../ai-insights/snapshot/build-snapshot";
import type { ClosedRange } from "../ai-insights/types";
import type { Dimension, Segment } from "./forecast-behaviour";
import type { ForecastAdjustments, QuantileBand } from "./forecast";
import type { IntervalCalibration } from "./forecast-intervals";
import { publishedTooLateFor } from "./forecast-publication";
import { isClosed, MAX_FORECAST_DISCOUNT, promotionRate, type PlanPromotion, type PlanVariant, type PromotionContext } from "./forecast-context";

/**
 * The shop's own corrections beyond the level: for every factor that moves demand (weekday, promotion, calendar events and
 * promotions inside an event) it measures how far the model's past forecasts were off for this shop, and whether correcting
 * it would have helped on the newest occasions. The READY ones are sent with the forecast (`adjustmentsOf`) and change it.
 *
 * Every factor is measured against the level of the same product in the same week (its ordinary days), so a forecast that
 * is simply too high or too low, which the level correction already handles, is not counted again as a weekday or promotion
 * effect.
 */

export type EventGroup = "tet" | "gift" | "shopping_day" | "school";
export type EventPhase = "BUILDUP" | "AFTER";
export type FactorKey = "WEEKDAY" | "MONTH_CYCLE" | "PROMOTION" | "EVENT" | "PROMO_EVENT";
export type FactorStatus = "READY" | "NO_CHANGE" | "NOT_HELPFUL" | "WAITING";

/** The calendar events of the simulated worlds the model learned from (abc-ml `simulator/config.py`): group and days around. */
export const EVENT_SPECS: Record<string, { group: EventGroup; pre: number; during: number; post: number }> = {
  tet: { group: "tet", pre: 21, during: 7, post: 14 },
  valentine: { group: "gift", pre: 5, during: 1, post: 2 },
  womens_day_intl: { group: "gift", pre: 5, during: 1, post: 2 },
  womens_day_vn: { group: "gift", pre: 5, during: 1, post: 2 },
  mothers_day: { group: "gift", pre: 5, during: 1, post: 2 },
  teachers_day: { group: "gift", pre: 4, during: 1, post: 1 },
  trung_thu: { group: "gift", pre: 7, during: 1, post: 3 },
  christmas: { group: "gift", pre: 10, during: 3, post: 7 },
  double_9_9: { group: "shopping_day", pre: 2, during: 1, post: 2 },
  double_10_10: { group: "shopping_day", pre: 2, during: 1, post: 2 },
  singles_day: { group: "shopping_day", pre: 2, during: 1, post: 2 },
  double_12_12: { group: "shopping_day", pre: 2, during: 1, post: 2 },
  black_friday: { group: "shopping_day", pre: 3, during: 3, post: 3 },
  back_to_school: { group: "school", pre: 14, during: 1, post: 5 },
};

/**
 * What each factor needs before it is trusted, and how strongly a thin estimate is pulled back to "no change". `prior` counts
 * independent evidence, not product-days: weeks for the weekday pattern, occasions (a promotion, one coming round of an
 * event) for the others. Products sold on the same days share whatever moved the shop then (a crowd, the weather), so a shop
 * with fifty products has not seen a promotion fifty times more often than a shop with one.
 */
export const FACTOR_RULES = {
  weekday: { minWeeks: 8, minBlocks: 40, minPlainDays: 5, prior: 4, min: 0.7, max: 1.3 },
  /**
   * Three phases of the month (days 1–10, 11–20, 21 to the end) for the whole shop, in months: six to learn from and the
   * newest two kept aside for the check. A month counts when at least `minWeekdays` weekdays have ordinary days in all three
   * phases, and only those weekdays are compared, so a phase holding more weekends is not read as a busier phase.
   */
  monthCycle: { minMonths: 8, checkMonths: 2, minWeekdays: 5, minProductDays: 7, prior: 3, min: 0.8, max: 1.2 },
  promotion: { minOccasions: 3, minDays: 30, minDiscount: 0.05, planTolerance: 0.05, prior: 3, min: 0.5, max: 2 },
  event: { minOccasions: 2, minDays: 20, prior: 3, min: 0.5, max: 2 },
  /**
   * Promotion days inside an event phase, as a context of their own: what they sold beyond the weekday, promotion and event
   * factors multiplied together. Pulled towards 1 (the plain product) until its own occasions say otherwise.
   */
  promoEvent: { minOccasions: 2, minDays: 20, prior: 3, min: 0.5, max: 2 },
  /** A factor closer to 1 than this is not worth a correction. */
  minDeviation: 0.05,
  /** The newest weeks are kept aside to check that a weekday pattern learned from the older ones would have helped. */
  checkWeeks: 2,
  /** Relative drop of the error on the kept-aside weeks a factor must bring. */
  minImprovement: 0.05,
  /** Product-days the check needs before its verdict counts. A promotion or event is checked on its newest occasions. */
  minCheckDays: 40,
  /** Ordinary days a product-week needs for its own level to be measured. */
  minLevelDays: 3,
} as const;

const SPACING_DAYS = 7;
const WINDOW_DAYS = 7;
const round = (value: number, digits = 3) => Number(value.toFixed(digits));
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export interface FactorPromotion extends PlanPromotion {
  /** When the promotion was created: a forecast made before that could not know about it. */
  createdAt: number;
}

export interface ShopEvent { id: string; date: string }

/** One past official forecast of a product as stored. */
export interface RecordForecast {
  asOf: string;
  issuedAt: Date;
  /** When the forecast became visible; null when the run never finished. */
  availableAt: Date | null;
  /** The 28 daily forecasts as made (with the product's level correction in them). */
  dailyRates: number[];
  /** The level correction the forecast was made with; the model's own figure is the forecast divided by it. */
  scale: number;
  /** Whether the model made it (the fallback has no weekday, promotion or event shape to measure). */
  byModel: boolean;
  events: ShopEvent[];
  /** The discount of each planned day the forecast was made with, when it was recorded. */
  plannedDiscounts?: number[];
  /** What each day was multiplied by for the shop's factors; the model's own forecast is the forecast divided by it. */
  factorMultipliers?: number[];
  /** The 7-day range as the forecast service gave it, before the shop's own calibration moved it. */
  serviceBand7?: QuantileBand;
  /** The model that made it, as the service named it. */
  modelVersion?: string;
}

export interface VariantRecord {
  variantId: string;
  /** The segment of products that react alike the product is in, per promotion and event group; missing: the whole shop. */
  segments: Partial<Record<Dimension, string | null>>;
  plan: PlanVariant;
  firstDay: string;
  completeThrough: string;
  /** Units sold per day from `firstDay`. */
  sales: number[];
  /** Whether each day from `firstDay` ended out of stock; null when the stock is not known. */
  stockout: Array<boolean | null>;
  forecasts: RecordForecast[];
}

export interface FactorDay {
  /** The product-week the day belongs to. */
  block: string;
  variantId: string;
  segments: Partial<Record<Dimension, string | null>>;
  asOf: string;
  day: string;
  /** Monday 0 … Sunday 6. */
  weekday: number;
  /** The model's forecast of the day, before the level correction. */
  predicted: number;
  /** What the shop's factors multiplied the day by when it was forecast (1: none); the forecast before its level is predicted x factor. */
  factor: number;
  /** The product's level correction the forecast was made with: the forecast as served is predicted x factor x scale. */
  scale: number;
  actual: number;
  plannedDiscount: number;
  actualDiscount: number;
  promotionId: string | null;
  events: Array<{ group: EventGroup; phase: EventPhase; occasion: string }>;
  /** The model that made the forecast, when it was recorded. */
  modelVersion?: string;
}

const weekdayOf = (day: string) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
const dayStart = (day: string) => Date.parse(`${day}T00:00:00+07:00`);

/** The best promotion on one day for one product, like the forecast plan reads it, with which promotion it was. */
export function promotionOn(day: string, variant: PlanVariant, promotions: readonly FactorPromotion[], context: Pick<PromotionContext, "categoryAncestors">) {
  const start = dayStart(day);
  const end = start + 86_400_000;
  let best = { rate: 0, id: null as string | null };
  for (const promotion of promotions) {
    const overlap = Math.min(promotion.endsAt, end) - Math.max(promotion.startsAt, start);
    if (overlap <= 0) continue;
    const rate = Math.min(MAX_FORECAST_DISCOUNT, promotionRate(promotion, variant, { promotions: [], ...context }) * Math.min(1, overlap / 86_400_000));
    if (rate > best.rate) best = { rate: Number(rate.toFixed(4)), id: promotion.id };
  }
  return best;
}

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;

/** The events whose build-up or after days hold this day. */
export function eventsOn(day: string, events: readonly ShopEvent[]): FactorDay["events"] {
  return eventsAround(events)(day);
}

/** A forecast whose days can be judged: made by the model, a full window long, with its level known. */
export const judgeable = (forecast: RecordForecast): boolean =>
  Boolean(forecast.byModel) && forecast.dailyRates.length >= WINDOW_DAYS && forecast.scale > 0;

/** `eventsOn` for many days: the events' dates are read once. */
function eventsAround(events: readonly ShopEvent[]): (day: string) => FactorDay["events"] {
  const known = events.flatMap((event) => (EVENT_SPECS[event.id] ? [{ event, spec: EVENT_SPECS[event.id], at: dayNumber(event.date) }] : []));
  return (day) => {
    const today = dayNumber(day);
    const found: FactorDay["events"] = [];
    for (const { event, spec, at } of known) {
      const offset = today - at;
      const phase: EventPhase | null = offset >= -spec.pre && offset < spec.during ? "BUILDUP"
        : offset >= spec.during && offset < spec.during + spec.post ? "AFTER" : null;
      if (phase) found.push({ group: spec.group, phase, occasion: `${event.id}:${event.date}` });
    }
    return found;
  };
}

/**
 * The days a product's past forecasts can be judged on: the first week of model forecasts a week apart (newest first, as the
 * weekly comparison does), keeping only days that ended in stock, with the shop open, and not begun before the forecast came
 * out (decided by the time alone, see `publishedTooLateFor`). Unlike the weekly comparison a stockout day drops only itself,
 * not its whole week.
 */
export function observedDays(
  record: VariantRecord, promotions: readonly FactorPromotion[], context: Pick<PromotionContext, "categoryAncestors">,
  closedRanges: readonly ClosedRange[], events: readonly ShopEvent[],
): FactorDay[] {
  const days: FactorDay[] = [];
  const eventsOf = eventsAround(events);
  let last: string | null = null;
  const sorted = [...record.forecasts].sort((a, b) => b.asOf.localeCompare(a.asOf));
  for (const forecast of sorted) {
    if (!judgeable(forecast)) continue;
    if (addDays(forecast.asOf, WINDOW_DAYS) > record.completeThrough) continue;
    if (last !== null && daysBetween(forecast.asOf, last) < SPACING_DAYS) continue;
    last = forecast.asOf;
    const known = promotions.filter((promotion) => promotion.createdAt <= forecast.issuedAt.getTime());
    for (let step = 0; step < WINDOW_DAYS; step++) {
      const day = addDays(forecast.asOf, step + 1);
      const index = daysBetween(record.firstDay, day);
      if (index < 0 || index >= record.sales.length || record.stockout[index] !== false) continue;
      if (isClosed(day, closedRanges)) continue;
      if (step === 0 && forecast.availableAt && publishedTooLateFor(day, forecast.availableAt)) continue;
      const actual = promotionOn(day, record.plan, promotions, context);
      const plannedDiscount = forecast.plannedDiscounts?.[step] ?? promotionOn(day, record.plan, known, context).rate;
      days.push({
        block: `${record.variantId}|${forecast.asOf}`, variantId: record.variantId, segments: record.segments,
        asOf: forecast.asOf, day, weekday: weekdayOf(day),
        // Measured against the model's own forecast: a factor already applied must not hide what it corrects.
        predicted: Math.max(0, forecast.dailyRates[step] / forecast.scale / (forecast.factorMultipliers?.[step] || 1)),
        factor: forecast.factorMultipliers?.[step] || 1, scale: forecast.scale, actual: record.sales[index],
        plannedDiscount, actualDiscount: actual.rate, promotionId: actual.id, events: eventsOf(day),
        ...(forecast.modelVersion ? { modelVersion: forecast.modelVersion } : {}),
      });
    }
  }
  return days;
}

export const plain = (day: FactorDay) => day.plannedDiscount === 0 && day.actualDiscount === 0 && day.events.length === 0;

/**
 * The level each product-week sold at against its forecast, read on its ordinary days; a week without enough of them takes
 * the level of the product over all its ordinary days. A factor is then measured as what sold over forecast x level.
 */
export function levelsOf(days: readonly FactorDay[], base: (day: FactorDay) => number = () => 1): (day: FactorDay) => number | null {
  const sums = (key: (day: FactorDay) => string) => {
    const map = new Map<string, { actual: number; predicted: number; count: number }>();
    for (const day of days) {
      if (!plain(day)) continue;
      const entry = map.get(key(day)) ?? { actual: 0, predicted: 0, count: 0 };
      entry.actual += day.actual; entry.predicted += day.predicted * base(day); entry.count += 1;
      map.set(key(day), entry);
    }
    return map;
  };
  const byBlock = sums((day) => day.block);
  const byProduct = sums((day) => day.variantId);
  const level = (entry: { actual: number; predicted: number; count: number } | undefined) =>
    entry && entry.count >= FACTOR_RULES.minLevelDays && entry.predicted > 0 && entry.actual > 0 ? entry.actual / entry.predicted : null;
  return (day) => level(byBlock.get(day.block)) ?? level(byProduct.get(day.variantId));
}

type DayFactor = (day: FactorDay) => number;
const none: DayFactor = () => 1;

/** What sold over what the level-adjusted forecast said (times `base`, the factors already applied), summed over the days. */
function ratio(days: readonly FactorDay[], level: (day: FactorDay) => number | null, base: DayFactor = none) {
  let actual = 0, expected = 0, count = 0;
  for (const day of days) {
    const value = level(day);
    if (value === null) continue;
    actual += day.actual; expected += day.predicted * value * base(day); count += 1;
  }
  return { raw: expected > 0 ? actual / expected : null, count };
}

/** Pulls a thin estimate towards `toward`: with n weeks or occasions as many as `prior` it moves halfway. */
const shrink = (raw: number, n: number, prior: number, toward = 1) => toward + (raw - toward) * (n / (n + prior));

/** The distinct weeks or occasions among the days that count, `key` naming the ones each day belongs to. */
function independent(days: readonly FactorDay[], level: (day: FactorDay) => number | null, key: (day: FactorDay) => string[]) {
  return new Set(days.filter((day) => level(day) !== null).flatMap(key)).size;
}
const weekOf = (day: FactorDay) => [day.asOf];

/**
 * Scales positive multipliers by one common k and clamps them to [min, max], with k found by bisection so that their mean
 * is exactly 1 (clamping after a plain rescale would move the mean). The mean only grows with k and runs from `min` (k = 0)
 * to `max` (every value clamped high), so a k exists whenever min <= 1 <= max. With `weights` the mean is weighted (the
 * month's phases by their days).
 */
export function boundedNormalize(values: readonly number[], min: number, max: number, weights?: readonly number[]): number[] {
  const weightOf = (index: number) => weights?.[index] ?? 1;
  const total = values.reduce((sum, _, index) => sum + weightOf(index), 0);
  const scaled = (k: number) => values.map((value) => clamp(k * value, min, max));
  const meanAt = (k: number) => scaled(k).reduce((sum, value, index) => sum + value * weightOf(index), 0) / total;
  let low = 0;
  let high = max / Math.max(Math.min(...values), 1e-9);
  for (let step = 0; step < 100 && high - low > 1e-12; step += 1) {
    const middle = (low + high) / 2;
    if (meanAt(middle) < 1) low = middle;
    else high = middle;
  }
  return scaled((low + high) / 2);
}

/**
 * Rounds to three decimals and puts the rounding drift (a few thousandths) on the value with the most evidence that stays
 * within [min, max], so the rounded multipliers still average exactly 1.
 */
export function roundKeepingMean(values: readonly number[], counts: readonly number[], min: number, max: number): number[] {
  const milli = values.map((value) => Math.round(value * 1000));
  const drift = values.length * 1000 - milli.reduce((sum, value) => sum + value, 0);
  if (drift !== 0) {
    const order = milli.map((_, index) => index).sort((a, b) => counts[b] - counts[a]);
    const target = order.find((index) => milli[index] + drift >= min * 1000 && milli[index] + drift <= max * 1000);
    if (target !== undefined) milli[target] += drift;
  }
  return milli.map((value) => value / 1000);
}

/**
 * Error of the level-adjusted forecast over the days (times `base`, what applies anyway), with and without the factor,
 * summed by `groupOf` before it is compared:
 * a factor is judged on the totals it moves (a product's promotion or event days in one week, the whole shop on one weekday),
 * as ordering reads them, not on single days of one or two units where chance hides any correction.
 */
function checkOn(
  days: readonly FactorDay[], level: (day: FactorDay) => number | null, factor: DayFactor, groupOf: (day: FactorDay) => string,
  base: DayFactor = none,
) {
  const groups = new Map<string, { actual: number; before: number; after: number }>();
  let count = 0;
  for (const day of days) {
    const value = level(day);
    if (value === null) continue;
    const expected = day.predicted * value * base(day);
    const entry = groups.get(groupOf(day)) ?? { actual: 0, before: 0, after: 0 };
    entry.actual += day.actual; entry.before += expected; entry.after += expected * factor(day);
    groups.set(groupOf(day), entry);
    count += 1;
  }
  let actual = 0, before = 0, after = 0;
  for (const entry of groups.values()) {
    actual += entry.actual; before += Math.abs(entry.actual - entry.before); after += Math.abs(entry.actual - entry.after);
  }
  return count && actual > 0 ? { before: round(before / actual), after: round(after / actual), days: count } : null;
}

/**
 * What a factor's own check kept aside and what it learned without them, so the check of the whole forecast
 * (`systemCheck`) can run on the same days. `applies`: whether the factor moves a day of the groups kept aside.
 */
interface HeldOut { test: readonly FactorDay[]; learned: DayFactor; applies: (day: FactorDay) => boolean; groupOf: (day: FactorDay) => string }
const HELD_OUT = new WeakMap<FactorEstimate, HeldOut>();
const held = (estimate: FactorEstimate, heldOut: HeldOut | null) => {
  if (heldOut && heldOut.test.length) HELD_OUT.set(estimate, heldOut);
  return estimate;
};

export interface FactorEstimate {
  key: FactorKey;
  scope: "SHOP" | "SEGMENT";
  /** The segment of products that react alike (as `PROMOTION:UP`, `gift:STRONG_UP`) for a SEGMENT factor. */
  segment: string | null;
  group?: EventGroup;
  phase?: EventPhase;
  status: FactorStatus;
  /** Why a factor still waits: too little data, or nothing recent to check it on. */
  waitingFor?: "DATA" | "CHECK";
  /** The multiplier on the days the factor covers; null while waiting for data. */
  value: number | null;
  /** Weekday multipliers, Monday first. */
  values?: number[];
  /**
   * PROMO_EVENT: what the shop's promotion days in this event phase sell against the model, all told: its promotion and event
   * factors times this one (which is the part the two alone miss). Null while waiting for data.
   */
  combined?: number | null;
  evidence: { days: number; occasions: number; weeks: number };
  required: { days: number; occasions: number; weeks: number };
  /** Error (share of what sold) on the newest weeks without and with the factor learned from the older ones. */
  check: { before: number; after: number; days: number } | null;
  /**
   * The check of the whole forecast on the same kept-aside days: as served then with the factors taken up before this one,
   * without and with it (`systemCheck`). Groups: shop-days or product-weeks summed. Absent when the factor did not pass its own check.
   */
  systemCheck?: { before: number; after: number; groups: number } | null;
  /** SYSTEM: it passed its own check but did not make the whole forecast closer, so it is not used. */
  rejectedBy?: "SYSTEM";
}

export interface ForecastFactors {
  measuredAt: string;
  /** Days of past model forecasts the measure rests on, and products they belong to. */
  days: number;
  products: number;
  factors: FactorEstimate[];
  /** How each product reacts and which segment it is measured in, per promotion and event group. */
  behaviour?: Record<string, Record<Dimension, Segment>>;
  /** The shop's calibration of the expected range per kind of week (`forecast-intervals.ts`). */
  intervals?: IntervalCalibration;
}

function decide(
  enough: boolean, deviation: number | null, check: FactorEstimate["check"],
): Pick<FactorEstimate, "status" | "waitingFor"> {
  if (!enough || deviation === null) return { status: "WAITING", waitingFor: "DATA" };
  if (deviation < FACTOR_RULES.minDeviation) return { status: "NO_CHANGE" };
  if (!check || check.days < FACTOR_RULES.minCheckDays) return { status: "WAITING", waitingFor: "CHECK" };
  return check.after < check.before * (1 - FACTOR_RULES.minImprovement) ? { status: "READY" } : { status: "NOT_HELPFUL" };
}

function splitByWeeks(days: readonly FactorDay[]) {
  const weeks = [...new Set(days.map((day) => day.asOf))].sort().reverse();
  const recent = new Set(weeks.slice(0, FACTOR_RULES.checkWeeks));
  // With too few weeks the check would leave nothing to learn from.
  if (weeks.length <= FACTOR_RULES.checkWeeks) return { train: [...days], test: [] as FactorDay[] };
  return { train: days.filter((day) => !recent.has(day.asOf)), test: days.filter((day) => recent.has(day.asOf)) };
}

/**
 * A promotion or event factor is checked on its own newest occasions, as many as it takes to hold `minCheckDays` counted
 * days, and learned from the older ones; at least one occasion is always left to learn from. So the verdict of the last
 * Christmas still stands in the weeks before the next one, when the factor is needed, instead of waiting for gift days to
 * fall in the newest weeks.
 */
function splitByOccasions(scoped: readonly FactorDay[], occasionsOf: (day: FactorDay) => string[], level: (day: FactorDay) => number | null) {
  const lastDay = new Map<string, string>();
  for (const day of scoped) for (const occasion of occasionsOf(day)) if ((lastDay.get(occasion) ?? "") < day.day) lastDay.set(occasion, day.day);
  const newestFirst = [...lastDay.entries()].sort((a, b) => b[1].localeCompare(a[1]) || b[0].localeCompare(a[0])).map(([occasion]) => occasion);
  const kept = new Set<string>();
  const inCheck = (day: FactorDay) => occasionsOf(day).some((occasion) => kept.has(occasion));
  for (const occasion of newestFirst.slice(0, -1)) {
    kept.add(occasion);
    if (scoped.filter((day) => inCheck(day) && level(day) !== null).length >= FACTOR_RULES.minCheckDays) break;
  }
  return { kept, train: scoped.filter((day) => !inCheck(day)), test: scoped.filter(inCheck) };
}

/** Weekday pattern of the whole shop: one multiplier per day of the week, averaging 1 so the level is untouched. */
function weekdayFactor(days: readonly FactorDay[], level: (day: FactorDay) => number | null): FactorEstimate {
  const rules = FACTOR_RULES.weekday;
  const plainCount = new Map<string, number>();
  for (const day of days) if (plain(day)) plainCount.set(day.block, (plainCount.get(day.block) ?? 0) + 1);
  const usable = days.filter((day) => plain(day) && (plainCount.get(day.block) ?? 0) >= rules.minPlainDays);
  const blocks = new Set(usable.map((day) => day.block)).size;
  const weeks = new Set(usable.map((day) => day.asOf)).size;
  const fit = (subset: readonly FactorDay[]) => {
    const lv = levelsOf(subset);
    const raw = Array.from({ length: 7 }, (_, weekday) => ratio(subset.filter((day) => day.weekday === weekday), lv));
    if (raw.some((entry) => entry.raw === null)) return null;
    const mean = raw.reduce((sum, entry) => sum + (entry.raw as number), 0) / 7;
    // Shrinking weekdays with unequal evidence and clamping both move the mean, so the pattern is normalized last.
    const weeksOf = (weekday: number) => independent(subset.filter((day) => day.weekday === weekday), lv, weekOf);
    const shrunk = raw.map((entry, weekday) => shrink((entry.raw as number) / mean, weeksOf(weekday), rules.prior));
    return boundedNormalize(shrunk, rules.min, rules.max);
  };
  const values = fit(usable);
  const counts = Array.from({ length: 7 }, (_, weekday) => usable.filter((day) => day.weekday === weekday).length);
  const { train, test } = splitByWeeks(usable);
  const learned = fit(train);
  const check = learned && test.length ? checkOn(test, levelsOf(test), (day) => learned[day.weekday], (day) => day.day) : null;
  const deviation = values ? Math.max(...values.map((value) => Math.abs(value - 1))) : null;
  const enough = weeks >= rules.minWeeks && blocks >= rules.minBlocks;
  return held({
    key: "WEEKDAY", scope: "SHOP", segment: null, ...decide(enough, deviation, check),
    value: null, values: enough && values ? roundKeepingMean(values, counts, rules.min, rules.max) : undefined,
    evidence: { days: usable.length, occasions: blocks, weeks }, required: { days: 0, occasions: rules.minBlocks, weeks: rules.minWeeks }, check,
  }, learned ? { test, learned: (day) => learned[day.weekday], applies: () => true, groupOf: (day) => day.day } : null);
}

/** The phase of the month a day is in: days 1–10, 11–20, 21 to the end. */
export const monthPhaseOf = (day: string): 0 | 1 | 2 => {
  const date = Number(day.slice(8, 10));
  return date <= 10 ? 0 : date <= 20 ? 1 : 2;
};
/** The days of each phase in an average month: the month factor averages 1 weighted by them. */
export const MONTH_PHASE_DAYS = [10, 10, 365.25 / 12 - 20] as const;
const daysInMonth = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
/** Fixed public holidays (Tết is an event already). Hùng Kings' day follows the lunar calendar and is not listed. */
const FIXED_HOLIDAYS = new Set(["01-01", "04-30", "05-01", "09-01", "09-02"]);
/** Days that sell for the calendar rather than for the time of the month: public holidays and the double days (1/1 … 12/12). */
const calendarDay = (day: string) => FIXED_HOLIDAYS.has(day.slice(5)) || day.slice(5, 7) === day.slice(8, 10);
const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const monthOf = (day: FactorDay) => day.day.slice(0, 7);

/**
 * When in the month the shop sells beyond what the model foresaw: one multiplier per phase of the month, measured on top of
 * the weekday pattern the forecast applies anyway (`base`).
 *
 * - Each product's level is read over its whole month, not its week: a week sits inside one phase, so a weekly level would
 *   take up the very lift of its phase.
 * - Within a month, every phase is compared on the same weekdays (those with ordinary days in all three phases, at least
 *   `minWeekdays`), each weekday weighing alike: a phase that held more weekends is not thereby a busier phase.
 * - Months are the independent evidence: each gives its own three ratios averaging 1, and the factor is their median,
 *   pulled towards 1 by the number of months, clamped and averaged back to 1 by the days of each phase.
 */
function monthCycleFactor(days: readonly FactorDay[], base: DayFactor): FactorEstimate {
  const rules = FACTOR_RULES.monthCycle;
  const usable = days.filter((day) => plain(day) && !calendarDay(day.day));
  const levelOf = (subset: readonly FactorDay[]) => {
    const sums = new Map<string, { actual: number; expected: number; count: number }>();
    for (const day of subset) {
      const key = `${day.variantId}|${monthOf(day)}`;
      const entry = sums.get(key) ?? { actual: 0, expected: 0, count: 0 };
      entry.actual += day.actual; entry.expected += day.predicted * base(day); entry.count += 1;
      sums.set(key, entry);
    }
    return (day: FactorDay) => {
      const entry = sums.get(`${day.variantId}|${monthOf(day)}`);
      return entry && entry.count >= rules.minProductDays && entry.expected > 0 && entry.actual > 0 ? entry.actual / entry.expected : null;
    };
  };
  const ratios = (monthDays: readonly FactorDay[], level: (day: FactorDay) => number | null) => {
    const cells = Array.from({ length: 3 }, () => Array.from({ length: 7 }, () => ({ actual: 0, expected: 0 })));
    for (const day of monthDays) {
      const value = level(day);
      if (value === null) continue;
      const cell = cells[monthPhaseOf(day.day)][day.weekday];
      cell.actual += day.actual; cell.expected += day.predicted * value * base(day);
    }
    const common = Array.from({ length: 7 }, (_, weekday) => weekday).filter((weekday) => cells.every((phase) => phase[weekday].expected > 0));
    if (common.length < rules.minWeekdays) return null;
    const raw = cells.map((phase) => common.reduce((sum, weekday) => sum + phase[weekday].actual / phase[weekday].expected, 0) / common.length);
    const weights = [10, 10, daysInMonth(monthOf(monthDays[0])) - 20];
    const mean = raw.reduce((sum, value, index) => sum + value * weights[index], 0) / weights.reduce((sum, value) => sum + value, 0);
    return mean > 0 ? raw.map((value) => value / mean) : null;
  };
  const byMonth = (subset: readonly FactorDay[]) => {
    const groups = new Map<string, FactorDay[]>();
    for (const day of subset) groups.set(monthOf(day), [...(groups.get(monthOf(day)) ?? []), day]);
    return groups;
  };
  const counted = (subset: readonly FactorDay[]) => {
    const level = levelOf(subset);
    return [...byMonth(subset).entries()].flatMap(([month, monthDays]) => {
      const values = ratios(monthDays, level);
      return values ? [{ month, values }] : [];
    });
  };
  const fit = (months: ReadonlyArray<{ values: number[] }>) => {
    if (!months.length) return null;
    const shrunk = [0, 1, 2].map((phase) => shrink(median(months.map((month) => month.values[phase])), months.length, rules.prior));
    return boundedNormalize(shrunk, rules.min, rules.max, MONTH_PHASE_DAYS);
  };
  const months = counted(usable);
  const values = fit(months);
  // The newest months that counted are kept aside; months after them (the one still running) are neither learned nor checked.
  const kept = months.length > rules.checkMonths ? months.map((month) => month.month).sort().slice(-rules.checkMonths) : [];
  const learned = kept.length ? fit(counted(usable.filter((day) => monthOf(day) < kept[0]))) : null;
  const test = usable.filter((day) => kept.includes(monthOf(day)));
  const check = learned && test.length ? checkOn(test, levelOf(test), (day) => learned[monthPhaseOf(day.day)], (day) => day.day, base) : null;
  const enough = months.length >= rules.minMonths;
  return held({
    key: "MONTH_CYCLE", scope: "SHOP", segment: null,
    ...decide(enough, values ? Math.max(...values.map((value) => Math.abs(value - 1))) : null, check),
    value: null, values: enough && values ? values.map((value) => round(value)) : undefined,
    evidence: { days: usable.length, occasions: months.length, weeks: 0 }, required: { days: 0, occasions: rules.minMonths, weeks: 0 }, check,
  }, learned ? { test, learned: (day) => learned[monthPhaseOf(day.day)], applies: () => true, groupOf: (day) => day.day } : null);
}

/**
 * One multiplier for a set of days (a promotion or an event phase), for the shop and, when it has its own evidence, per segment
 * of products that reacted alike on this dimension in their sales history.
 */
function setFactors(
  key: "PROMOTION" | "EVENT", days: readonly FactorDay[], level: (day: FactorDay) => number | null,
  pick: (day: FactorDay) => boolean, occasionsOf: (day: FactorDay) => string[],
  rules: { minOccasions: number; minDays: number; prior: number; min: number; max: number }, dimension: Dimension,
  extra: Pick<FactorEstimate, "group" | "phase"> = {}, base: DayFactor = none,
): FactorEstimate[] {
  const chosen = days.filter(pick);
  const estimate = (subset: readonly FactorDay[], lv: (day: FactorDay) => number | null, toward: number) => {
    const { raw } = ratio(subset, lv, base);
    return raw === null ? null : clamp(shrink(raw, independent(subset, lv, occasionsOf), rules.prior, toward), rules.min, rules.max);
  };
  const segmentOf = (day: FactorDay) => day.segments[dimension] ?? null;
  const describe = (subset: readonly FactorDay[], scope: "SHOP" | "SEGMENT", segment: string | null, toward: number): FactorEstimate => {
    const occasions = new Set(subset.flatMap(occasionsOf)).size;
    const counted = subset.filter((day) => level(day) !== null).length;
    const value = estimate(subset, level, toward);
    const { kept, train, test } = splitByOccasions(subset, occasionsOf, level);
    // A segment learns towards what the shop showed on the same older occasions.
    const towardTrain = scope === "SHOP" ? 1 : estimate(chosen.filter((day) => !occasionsOf(day).some((occasion) => kept.has(occasion))), level, 1) ?? 1;
    const learned = estimate(train, level, towardTrain);
    const check = learned !== null && test.length ? checkOn(test, level, () => learned, (day) => day.block, base) : null;
    const enough = occasions >= rules.minOccasions && counted >= rules.minDays;
    const inTest = new Set(test);
    return held({
      key, scope, segment, ...extra, ...decide(enough, value === null ? null : Math.abs(value - 1), check),
      value: enough && value !== null ? round(value) : null,
      evidence: { days: counted, occasions, weeks: new Set(subset.map((day) => day.asOf)).size },
      required: { days: rules.minDays, occasions: rules.minOccasions, weeks: 0 }, check,
    }, learned !== null ? { test, learned: () => learned, applies: (day) => inTest.has(day), groupOf: (day) => day.block } : null);
  };
  const shop = describe(chosen, "SHOP", null, 1);
  const results = [shop];
  // A segment is pulled towards the shop: it only stands apart once its own days say so.
  const shopValue = estimate(chosen, level, 1) ?? 1;
  const segments = [...new Set(chosen.map(segmentOf))].filter((id): id is string => id !== null);
  for (const segment of segments.sort()) {
    results.push(describe(chosen.filter((day) => segmentOf(day) === segment), "SEGMENT", segment, shopValue));
  }
  return results;
}

const EVENT_GROUPS = ["tet", "gift", "shopping_day", "school"] as const;
const EVENT_PHASES = ["BUILDUP", "AFTER"] as const;

/** A promotion day the forecast knew about: planned at least `minDiscount` deep and run as planned. */
const promotedAsPlanned = (day: FactorDay) => day.plannedDiscount >= FACTOR_RULES.promotion.minDiscount
  && Math.abs(day.actualDiscount - day.plannedDiscount) <= FACTOR_RULES.promotion.planTolerance;

/**
 * What the forecast multiplies a promotion day inside an event phase by without the context of its own: the weekday, the
 * product's promotion factor and the factor of every event phase the day is in, as `adjustmentsOf` sends them and the service
 * applies them (their product kept within the service's bounds).
 */
function plainProduct(factors: readonly FactorEstimate[]): DayFactor {
  const weekday = factors.find((factor) => factor.key === "WEEKDAY");
  const values = weekday?.status === "READY" ? weekday.values : undefined;
  const month = factors.find((factor) => factor.key === "MONTH_CYCLE");
  const phases = month?.status === "READY" ? month.values : undefined;
  return (day) => {
    let product = (values?.[day.weekday] ?? 1) * (phases?.[monthPhaseOf(day.day)] ?? 1);
    product *= applicable(factors, day.segments.PROMOTION, (factor) => factor.key === "PROMOTION") ?? 1;
    for (const event of day.events) {
      product *= applicable(factors, day.segments[event.group], (factor) => factor.key === "EVENT" && factor.group === event.group && factor.phase === event.phase) ?? 1;
    }
    return clamp(product, SERVED_BOUNDS.min, SERVED_BOUNDS.max);
  };
}

/** The bounds the forecast service keeps a day's product of factors in. */
const SERVED_BOUNDS = { min: 0.5, max: 2 } as const;

/**
 * Promotion days inside one event phase, measured as a context of their own. Shops run promotions on the very days around
 * gift days and sales, so these are not rare, and the promotion and event factors (each measured on days without the other)
 * cannot tell whether the two add up, saturate or feed each other. What sold is read against the forecast with everything
 * it would apply anyway (`base`); the factor is the part left, pulled towards 1 so that with little evidence the forecast
 * stays the plain product, and checked on the newest occasions against that product.
 */
function promoEventFactor(
  days: readonly FactorDay[], level: (day: FactorDay) => number | null, base: DayFactor, group: EventGroup, phase: EventPhase,
  shopProduct: number,
): FactorEstimate | null {
  const rules = FACTOR_RULES.promoEvent;
  const chosen = days.filter((day) => promotedAsPlanned(day) && day.events.some((event) => event.group === group && event.phase === phase));
  if (!chosen.length) return null;
  const occasionsOf = (day: FactorDay) => day.events.filter((event) => event.group === group && event.phase === phase).map((event) => event.occasion);
  const estimate = (subset: readonly FactorDay[]) => {
    const { raw } = ratio(subset, level, base);
    return raw === null ? null : clamp(shrink(raw, independent(subset, level, occasionsOf), rules.prior), rules.min, rules.max);
  };
  const value = estimate(chosen);
  const { train, test } = splitByOccasions(chosen, occasionsOf, level);
  const learned = estimate(train);
  const check = learned !== null && test.length ? checkOn(test, level, () => learned, (day) => day.block, base) : null;
  const occasions = new Set(chosen.flatMap(occasionsOf)).size;
  const counted = chosen.filter((day) => level(day) !== null).length;
  const enough = occasions >= rules.minOccasions && counted >= rules.minDays;
  const shown = enough && value !== null ? round(value) : null;
  const inTest = new Set(test);
  return held({
    key: "PROMO_EVENT", scope: "SHOP", segment: null, group, phase, ...decide(enough, value === null ? null : Math.abs(value - 1), check),
    value: shown, combined: shown === null ? null : round(clamp(shopProduct * shown, SERVED_BOUNDS.min, SERVED_BOUNDS.max)),
    evidence: { days: counted, occasions, weeks: new Set(chosen.map((day) => day.asOf)).size },
    required: { days: rules.minDays, occasions: rules.minOccasions, weeks: 0 }, check,
  }, learned !== null ? { test, learned: () => learned, applies: (day) => inTest.has(day), groupOf: (day) => day.block } : null);
}

/**
 * The check of the whole forecast a factor must also pass, on the days its own check kept aside: the forecast as it was
 * served then (the model times the product's level correction of that time) times the factors already taken up, with and
 * without this one learned from the older days. Totals are read as its own check reads them (the whole shop per day for the
 * weekday and month patterns, a product's week for a promotion or an event), but over every day of those groups, so a factor
 * that only repeats what an earlier one or the level already corrects does not pass.
 */
function systemCheck(days: readonly FactorDay[], estimate: FactorEstimate, admitted: readonly FactorEstimate[]): FactorEstimate["systemCheck"] {
  const heldOut = HELD_OUT.get(estimate);
  if (!heldOut) return null;
  const groups = new Set(heldOut.test.map(heldOut.groupOf));
  const cache = new Map<string, ForecastAdjustments>();
  const sums = new Map<string, { actual: number; before: number; after: number }>();
  for (const day of days) {
    const group = heldOut.groupOf(day);
    if (!groups.has(group)) continue;
    const key = JSON.stringify(day.segments);
    if (!cache.has(key)) cache.set(key, adjustmentsFor(admitted, (dimension) => day.segments[dimension]));
    const raw = rawMultiplier(cache.get(key), day);
    const served = day.predicted * day.scale;
    const entry = sums.get(group) ?? { actual: 0, before: 0, after: 0 };
    entry.actual += day.actual;
    entry.before += served * clamp(raw, SERVED_BOUNDS.min, SERVED_BOUNDS.max);
    entry.after += served * clamp(raw * (heldOut.applies(day) ? heldOut.learned(day) : 1), SERVED_BOUNDS.min, SERVED_BOUNDS.max);
    sums.set(group, entry);
  }
  let actual = 0, before = 0, after = 0;
  for (const entry of sums.values()) {
    actual += entry.actual; before += Math.abs(entry.actual - entry.before); after += Math.abs(entry.actual - entry.after);
  }
  return actual > 0 ? { before: round(before / actual), after: round(after / actual), groups: sums.size } : null;
}

/** Every factor of a shop from its observed days. */
export function measureFactors(days: readonly FactorDay[], measuredAt: string): ForecastFactors {
  let level = levelsOf(days);
  const promo = FACTOR_RULES.promotion;
  // Taken up one at a time in a fixed order (weekday, month, promotion, events, promotions inside events): each that passed
  // its own check must also make the whole forecast closer on top of those taken before it.
  const factors: FactorEstimate[] = [];
  const admit = (estimate: FactorEstimate) => {
    if (estimate.status === "READY") {
      const system = systemCheck(days, estimate, factors);
      estimate.systemCheck = system;
      if (system && !(system.after < system.before * (1 - FACTOR_RULES.minImprovement))) {
        estimate.status = "NOT_HELPFUL";
        estimate.rejectedBy = "SYSTEM";
      }
    }
    factors.push(estimate);
    return estimate;
  };
  const weekday = admit(weekdayFactor(days, level));
  // The month's phases are measured on top of the weekday pattern the forecast applies anyway.
  const weekdayBase: DayFactor = weekday.status === "READY" && weekday.values ? (day) => weekday.values![day.weekday] : none;
  const monthCycle = admit(monthCycleFactor(days, weekdayBase));
  const phases = monthCycle.status === "READY" ? monthCycle.values : undefined;
  // Promotions and events are measured on top of the weekday pattern and the month's phases the forecast applies anyway, so
  // a sale that fell on a weekend is not credited with the weekend's own lift.
  const shopBase: DayFactor = phases ? (day) => weekdayBase(day) * phases[monthPhaseOf(day.day)] : weekdayBase;
  // The level of a week is read on top of them too: a week whose ordinary days were all weekdays is not thereby a slow week.
  if (shopBase !== none) level = levelsOf(days, shopBase);
  setFactors("PROMOTION", days, level,
    (day) => day.events.length === 0 && promotedAsPlanned(day),
    (day) => (day.promotionId ? [day.promotionId] : []), promo, "PROMOTION", {}, shopBase).forEach(admit);
  for (const group of EVENT_GROUPS) {
    for (const phase of EVENT_PHASES) {
      const pick = (day: FactorDay) => day.plannedDiscount === 0 && day.actualDiscount === 0
        && day.events.some((event) => event.group === group && event.phase === phase);
      if (!days.some(pick)) continue;
      setFactors("EVENT", days, level, pick,
        (day) => day.events.filter((event) => event.group === group && event.phase === phase).map((event) => event.occasion),
        FACTOR_RULES.event, group, { group, phase }, shopBase).forEach(admit);
    }
  }
  // Measured last: against everything the forecast applies without it.
  const base = plainProduct(factors);
  const shopValue = (matches: (factor: FactorEstimate) => boolean) => applicable(factors, null, matches) ?? 1;
  const shopPromotion = shopValue((factor) => factor.key === "PROMOTION");
  const contexts: FactorEstimate[] = [];
  for (const group of EVENT_GROUPS) {
    for (const phase of EVENT_PHASES) {
      const shopProduct = shopPromotion * shopValue((factor) => factor.key === "EVENT" && factor.group === group && factor.phase === phase);
      const factor = promoEventFactor(days, level, base, group, phase, shopProduct);
      if (factor) contexts.push(factor);
    }
  }
  contexts.forEach(admit);
  return { measuredAt, days: days.length, products: new Set(days.map((day) => day.variantId)).size, factors };
}

/**
 * The factor that applies to a product on one dimension: its segment's when that segment has evidence of its own, otherwise
 * the shop's. Only a factor that passed the check (READY) moves a forecast.
 */
function applicable(factors: readonly FactorEstimate[], segment: string | null | undefined, matches: (factor: FactorEstimate) => boolean) {
  const own = segment ? factors.find((factor) => matches(factor) && factor.scope === "SEGMENT" && factor.segment === segment) : undefined;
  const chosen = own && own.status !== "WAITING" ? own : factors.find((factor) => matches(factor) && factor.scope === "SHOP");
  return chosen?.status === "READY" && chosen.value !== null ? chosen.value : undefined;
}

/**
 * What each product's next forecast is sent with: the weekday, promotion and event factors that passed the check, and for
 * promotion days inside an event phase the shop's own context factor on top of them.
 */
export function adjustmentsOf(factors: ForecastFactors | null, variantIds: readonly string[]): Map<string, ForecastAdjustments> {
  const result = new Map<string, ForecastAdjustments>();
  if (!factors) return result;
  for (const variantId of variantIds) {
    const segments = factors.behaviour?.[variantId];
    const adjustments = adjustmentsFor(factors.factors, (dimension) => segments?.[dimension]?.segment);
    if (Object.keys(adjustments).length) result.set(variantId, adjustments);
  }
  return result;
}

/** The factors of the list that passed the check, as sent for a product whose segment on each dimension is `segmentOf`. */
function adjustmentsFor(factors: readonly FactorEstimate[], segmentOf: (dimension: Dimension) => string | null | undefined): ForecastAdjustments {
  const adjustments: ForecastAdjustments = {};
  const weekday = factors.find((factor) => factor.key === "WEEKDAY");
  const month = factors.find((factor) => factor.key === "MONTH_CYCLE");
  if (weekday?.status === "READY" && weekday.values) adjustments.weekday = weekday.values;
  if (month?.status === "READY" && month.values) adjustments.month_cycle = month.values;
  const promotion = applicable(factors, segmentOf("PROMOTION"), (factor) => factor.key === "PROMOTION");
  if (promotion !== undefined) adjustments.promotion = promotion;
  for (const group of EVENT_GROUPS) {
    for (const phase of EVENT_PHASES) {
      const key = phase === "BUILDUP" ? "buildup" : "after";
      const value = applicable(factors, segmentOf(group), (factor) => factor.key === "EVENT" && factor.group === group && factor.phase === phase);
      if (value !== undefined) adjustments.events = { ...adjustments.events, [group]: { ...adjustments.events?.[group], [key]: value } };
      const overlap = applicable(factors, null, (factor) => factor.key === "PROMO_EVENT" && factor.group === group && factor.phase === phase);
      if (overlap !== undefined) adjustments.overlaps = { ...adjustments.overlaps, [group]: { ...adjustments.overlaps?.[group], [key]: overlap } };
    }
  }
  return adjustments;
}

/** What the forecast service multiplies a day by for the shop's factors (abc-ml `day_multipliers`), before its bounds. */
function rawMultiplier(adjustments: ForecastAdjustments | undefined, day: Pick<FactorDay, "weekday" | "day" | "plannedDiscount" | "events">): number {
  if (!adjustments) return 1;
  let factor = (adjustments.weekday?.[day.weekday] ?? 1) * (adjustments.month_cycle?.[monthPhaseOf(day.day)] ?? 1);
  const promoted = day.plannedDiscount >= FACTOR_RULES.promotion.minDiscount;
  if (promoted && adjustments.promotion !== undefined) factor *= adjustments.promotion;
  for (const event of day.events) {
    const key = event.phase === "BUILDUP" ? "buildup" : "after";
    factor *= adjustments.events?.[event.group]?.[key] ?? 1;
    if (promoted) factor *= adjustments.overlaps?.[event.group]?.[key] ?? 1;
  }
  return factor;
}

/** What the forecast service multiplies a day by for the shop's factors, as `day_multipliers` does it, within its bounds. */
export function servedMultiplier(adjustments: ForecastAdjustments | undefined, day: Pick<FactorDay, "weekday" | "day" | "plannedDiscount" | "events">): number {
  return clamp(rawMultiplier(adjustments, day), SERVED_BOUNDS.min, SERVED_BOUNDS.max);
}

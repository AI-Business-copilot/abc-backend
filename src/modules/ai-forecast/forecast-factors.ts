import { addDays, daysBetween } from "../ai-insights/snapshot/build-snapshot";
import type { ClosedRange } from "../ai-insights/types";
import type { Dimension, Segment } from "./forecast-behaviour";
import type { ForecastAdjustments } from "./forecast";
import { isClosed, MAX_FORECAST_DISCOUNT, promotionRate, type PlanPromotion, type PlanVariant, type PromotionContext } from "./forecast-context";

/**
 * Stage 1 of the shop's own corrections beyond the level: for every factor that moves demand (weekday, promotion, calendar
 * events) it measures how far the model's past forecasts were off for this shop, and whether correcting it would have
 * helped. Nothing here changes a forecast; it says which factors have enough evidence and what they would be.
 *
 * Every factor is measured against the level of the same product in the same week (its ordinary days), so a forecast that
 * is simply too high or too low, which the level correction already handles, is not counted again as a weekday or promotion
 * effect.
 */

export type EventGroup = "tet" | "gift" | "shopping_day" | "school";
export type EventPhase = "BUILDUP" | "AFTER";
export type FactorKey = "WEEKDAY" | "PROMOTION" | "EVENT";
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

/** What each factor needs before it is trusted, and how strongly a thin estimate is pulled back to "no change". */
export const FACTOR_RULES = {
  weekday: { minWeeks: 8, minBlocks: 40, minPlainDays: 5, prior: 30, min: 0.7, max: 1.3 },
  promotion: { minOccasions: 3, minDays: 30, minDiscount: 0.05, planTolerance: 0.05, prior: 20, min: 0.5, max: 2 },
  event: { minOccasions: 2, minDays: 20, prior: 15, min: 0.5, max: 2 },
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
  firstSale: (day: string) => Date | null;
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
  actual: number;
  plannedDiscount: number;
  actualDiscount: number;
  promotionId: string | null;
  events: Array<{ group: EventGroup; phase: EventPhase; occasion: string }>;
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
 * weekly comparison does), keeping only days that ended in stock, with the shop open, and not already selling when the
 * forecast came out. Unlike the weekly comparison a stockout day drops only itself, not its whole week.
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
    if (!forecast.byModel || forecast.dailyRates.length < WINDOW_DAYS || !(forecast.scale > 0)) continue;
    if (addDays(forecast.asOf, WINDOW_DAYS) > record.completeThrough) continue;
    if (last !== null && daysBetween(forecast.asOf, last) < SPACING_DAYS) continue;
    last = forecast.asOf;
    const known = promotions.filter((promotion) => promotion.createdAt <= forecast.issuedAt.getTime());
    for (let step = 0; step < WINDOW_DAYS; step++) {
      const day = addDays(forecast.asOf, step + 1);
      const index = daysBetween(record.firstDay, day);
      if (index < 0 || index >= record.sales.length || record.stockout[index] !== false) continue;
      if (isClosed(day, closedRanges)) continue;
      if (step === 0 && forecast.availableAt && forecast.availableAt.getTime() >= dayStart(day)) {
        const first = record.firstSale(day);
        if (first && first.getTime() < forecast.availableAt.getTime()) continue;
      }
      const actual = promotionOn(day, record.plan, promotions, context);
      const plannedDiscount = forecast.plannedDiscounts?.[step] ?? promotionOn(day, record.plan, known, context).rate;
      days.push({
        block: `${record.variantId}|${forecast.asOf}`, variantId: record.variantId, segments: record.segments,
        asOf: forecast.asOf, day, weekday: weekdayOf(day),
        // Measured against the model's own forecast: a factor already applied must not hide what it corrects.
        predicted: Math.max(0, forecast.dailyRates[step] / forecast.scale / (forecast.factorMultipliers?.[step] || 1)), actual: record.sales[index],
        plannedDiscount, actualDiscount: actual.rate, promotionId: actual.id, events: eventsOf(day),
      });
    }
  }
  return days;
}

const plain = (day: FactorDay) => day.plannedDiscount === 0 && day.actualDiscount === 0 && day.events.length === 0;

/**
 * The level each product-week sold at against its forecast, read on its ordinary days; a week without enough of them takes
 * the level of the product over all its ordinary days. A factor is then measured as what sold over forecast x level.
 */
export function levelsOf(days: readonly FactorDay[]): (day: FactorDay) => number | null {
  const sums = (key: (day: FactorDay) => string) => {
    const map = new Map<string, { actual: number; predicted: number; count: number }>();
    for (const day of days) {
      if (!plain(day)) continue;
      const entry = map.get(key(day)) ?? { actual: 0, predicted: 0, count: 0 };
      entry.actual += day.actual; entry.predicted += day.predicted; entry.count += 1;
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

/** What sold over what the level-adjusted forecast said, summed over the days. */
function ratio(days: readonly FactorDay[], level: (day: FactorDay) => number | null) {
  let actual = 0, expected = 0, count = 0;
  for (const day of days) {
    const value = level(day);
    if (value === null) continue;
    actual += day.actual; expected += day.predicted * value; count += 1;
  }
  return { raw: expected > 0 ? actual / expected : null, count };
}

/** Pulls a thin estimate towards `toward`: with n days as strong as `prior` it moves halfway. */
const shrink = (raw: number, n: number, prior: number, toward = 1) => toward + (raw - toward) * (n / (n + prior));

/**
 * Error of the level-adjusted forecast over the days, with and without the factor, summed by `groupOf` before it is compared:
 * a factor is judged on the totals it moves (a product's promotion or event days in one week, the whole shop on one weekday),
 * as ordering reads them, not on single days of one or two units where chance hides any correction.
 */
function checkOn(
  days: readonly FactorDay[], level: (day: FactorDay) => number | null, factor: (day: FactorDay) => number, groupOf: (day: FactorDay) => string,
) {
  const groups = new Map<string, { actual: number; before: number; after: number }>();
  let count = 0;
  for (const day of days) {
    const value = level(day);
    if (value === null) continue;
    const expected = day.predicted * value;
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
  evidence: { days: number; occasions: number; weeks: number };
  required: { days: number; occasions: number; weeks: number };
  /** Error (share of what sold) on the newest weeks without and with the factor learned from the older ones. */
  check: { before: number; after: number; days: number } | null;
}

export interface ForecastFactors {
  measuredAt: string;
  /** Days of past model forecasts the measure rests on, and products they belong to. */
  days: number;
  products: number;
  factors: FactorEstimate[];
  /** How each product reacts and which segment it is measured in, per promotion and event group. */
  behaviour?: Record<string, Record<Dimension, Segment>>;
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
    return raw.map((entry) => clamp(shrink((entry.raw as number) / mean, entry.count, rules.prior), rules.min, rules.max));
  };
  const values = fit(usable);
  const { train, test } = splitByWeeks(usable);
  const learned = fit(train);
  const check = learned && test.length ? checkOn(test, levelsOf(test), (day) => learned[day.weekday], (day) => day.day) : null;
  const deviation = values ? Math.max(...values.map((value) => Math.abs(value - 1))) : null;
  const enough = weeks >= rules.minWeeks && blocks >= rules.minBlocks;
  return {
    key: "WEEKDAY", scope: "SHOP", segment: null, ...decide(enough, deviation, check),
    value: null, values: enough && values ? values.map((value) => round(value)) : undefined,
    evidence: { days: usable.length, occasions: blocks, weeks }, required: { days: 0, occasions: rules.minBlocks, weeks: rules.minWeeks }, check,
  };
}

/**
 * One multiplier for a set of days (a promotion or an event phase), for the shop and, when it has its own evidence, per segment
 * of products that reacted alike on this dimension in their sales history.
 */
function setFactors(
  key: "PROMOTION" | "EVENT", days: readonly FactorDay[], level: (day: FactorDay) => number | null,
  pick: (day: FactorDay) => boolean, occasionsOf: (day: FactorDay) => string[],
  rules: { minOccasions: number; minDays: number; prior: number; min: number; max: number }, dimension: Dimension,
  extra: Pick<FactorEstimate, "group" | "phase"> = {},
): FactorEstimate[] {
  const chosen = days.filter(pick);
  const estimate = (subset: readonly FactorDay[], lv: (day: FactorDay) => number | null, toward: number) => {
    const { raw, count } = ratio(subset, lv);
    return raw === null ? null : clamp(shrink(raw, count, rules.prior, toward), rules.min, rules.max);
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
    const check = learned !== null && test.length ? checkOn(test, level, () => learned, (day) => day.block) : null;
    const enough = occasions >= rules.minOccasions && counted >= rules.minDays;
    return {
      key, scope, segment, ...extra, ...decide(enough, value === null ? null : Math.abs(value - 1), check),
      value: enough && value !== null ? round(value) : null,
      evidence: { days: counted, occasions, weeks: new Set(subset.map((day) => day.asOf)).size },
      required: { days: rules.minDays, occasions: rules.minOccasions, weeks: 0 }, check,
    };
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

/** Every factor of a shop from its observed days. */
export function measureFactors(days: readonly FactorDay[], measuredAt: string): ForecastFactors {
  const level = levelsOf(days);
  const promo = FACTOR_RULES.promotion;
  const factors: FactorEstimate[] = [weekdayFactor(days, level)];
  factors.push(...setFactors("PROMOTION", days, level,
    (day) => day.events.length === 0 && day.plannedDiscount >= promo.minDiscount && Math.abs(day.actualDiscount - day.plannedDiscount) <= promo.planTolerance,
    (day) => (day.promotionId ? [day.promotionId] : []), promo, "PROMOTION"));
  for (const group of ["tet", "gift", "shopping_day", "school"] as const) {
    for (const phase of ["BUILDUP", "AFTER"] as const) {
      const pick = (day: FactorDay) => day.plannedDiscount === 0 && day.actualDiscount === 0
        && day.events.some((event) => event.group === group && event.phase === phase);
      if (!days.some(pick)) continue;
      factors.push(...setFactors("EVENT", days, level, pick,
        (day) => day.events.filter((event) => event.group === group && event.phase === phase).map((event) => event.occasion),
        FACTOR_RULES.event, group, { group, phase }));
    }
  }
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

/** What each product's next forecast is sent with: the weekday, promotion and event factors that passed the check. */
export function adjustmentsOf(factors: ForecastFactors | null, variantIds: readonly string[]): Map<string, ForecastAdjustments> {
  const result = new Map<string, ForecastAdjustments>();
  if (!factors) return result;
  const weekday = factors.factors.find((factor) => factor.key === "WEEKDAY");
  for (const variantId of variantIds) {
    const segments = factors.behaviour?.[variantId];
    const adjustments: ForecastAdjustments = {};
    if (weekday?.status === "READY" && weekday.values) adjustments.weekday = weekday.values;
    const promotion = applicable(factors.factors, segments?.PROMOTION?.segment, (factor) => factor.key === "PROMOTION");
    if (promotion !== undefined) adjustments.promotion = promotion;
    for (const group of ["tet", "gift", "shopping_day", "school"] as const) {
      for (const phase of ["BUILDUP", "AFTER"] as const) {
        const value = applicable(factors.factors, segments?.[group]?.segment,
          (factor) => factor.key === "EVENT" && factor.group === group && factor.phase === phase);
        if (value === undefined) continue;
        adjustments.events = { ...adjustments.events, [group]: { ...adjustments.events?.[group], [phase === "BUILDUP" ? "buildup" : "after"]: value } };
      }
    }
    if (Object.keys(adjustments).length) result.set(variantId, adjustments);
  }
  return result;
}

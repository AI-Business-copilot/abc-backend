import { daysBetween } from "../ai-insights/snapshot/build-snapshot";
import { EVENT_SPECS, type EventGroup } from "./forecast-factors";

/**
 * How each product has sold around promotions and calendar events, read from its own sales history: no forecast and no
 * product name is needed, so it works for any shop. Products that react alike (sells much more before gift days, does not
 * move on shopping days …) are put in one segment, and each factor of the forecast check is then measured per segment.
 *
 * A product with too little history of its own takes the reaction of its category, measured on the pooled sales of all its
 * products; with neither, it stays with the shop as a whole.
 */

export type Dimension = "PROMOTION" | EventGroup;
export const DIMENSIONS: readonly Dimension[] = ["PROMOTION", "tet", "gift", "shopping_day", "school"];

export type Reaction = "STRONG_UP" | "UP" | "FLAT" | "DOWN";

export const BEHAVIOUR_RULES = {
  /** Days on each side of an occasion its ordinary days are read from. */
  aroundDays: 28,
  minBaselineDays: 7,
  minOccasions: 2,
  /** Units the ordinary level must have expected over all occasions, so a few sales do not decide. */
  minExpected: 6,
  /** Units of "no change" added to both sides: a thin record is pulled towards 1. */
  prior: 4,
  minDiscount: 0.05,
  strong: 1.4,
  up: 1.12,
  down: 0.88,
  /** Day-to-day sales vary more than a Poisson count: the variance is taken this many times the mean. */
  dispersion: 1.5,
  /** Standard errors a lift must be away from 1 to be called a reaction. */
  certainty: 2,
  /** A lift near 1 is called flat only when it is measured this closely (standard error). */
  flatError: 0.15,
  /** Products a category needs before its pooled sales speak for a product without a reaction of its own. */
  minPeers: 2,
  /**
   * Standard errors around a product's own lift within which a borrowed reaction still fits it. One, not `certainty`: a
   * product whose own sales lean clearly away from its category's reaction does not take it, even before they are sure.
   */
  fitCertainty: 1,
  /**
   * Share of a category's expected units, among its products with occasions of their own, that must fit the category's
   * reaction before a product without a reaction takes it: one best seller must not speak for products that sell otherwise.
   */
  minAgreement: 0.7,
} as const;

export interface SalesRecord {
  variantId: string;
  firstDay: string;
  /** Units sold per day from `firstDay`. */
  sales: number[];
  /** Whether each day ended out of stock; null when not known. */
  stockout: Array<boolean | null>;
  /** The promotion that ran each day, if any. */
  discounts: Array<{ rate: number; id: string | null }>;
  closed: boolean[];
}

export interface DimensionBehaviour {
  /** null when the history cannot tell: too few occasions or units, or too noisy to say it moves or that it does not. */
  reaction: Reaction | null;
  /** What sold on the occasions over what the ordinary days expected, pulled towards 1; null without occasions. */
  lift: number | null;
  occasions: number;
  expected: number;
  actual: number;
  /** Units sold on the ordinary days the expectation was read from. */
  baselineUnits: number;
}

export type ProductBehaviour = Record<Dimension, DimensionBehaviour>;

export interface Segment {
  /** The segment the product's factor is measured in; null for the shop as a whole. */
  segment: string | null;
  source: "OWN_HISTORY" | "CATEGORY" | "NONE";
  reaction: Reaction | null;
  lift: number | null;
  occasions: number;
  /**
   * Why a product without a reaction of its own did not take its category's: its own sales lean another way
   * (OWN_DIFFERS), or the category's products do not react alike (CATEGORY_MIXED).
   */
  declined?: "OWN_DIFFERS" | "CATEGORY_MIXED";
}

const round = (value: number, digits = 3) => Number(value.toFixed(digits));
const weekdayOf = (day: string) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

export function reactionOf(lift: number): Reaction {
  const rules = BEHAVIOUR_RULES;
  return lift >= rules.strong ? "STRONG_UP" : lift >= rules.up ? "UP" : lift <= rules.down ? "DOWN" : "FLAT";
}

/**
 * The reaction the history can vouch for. A lift is a reaction only when it is clearly away from 1 given how much sales vary
 * by chance (what sold on the occasions and what the ordinary days expected are both counts); it is "flat" only when it is
 * near 1 and measured closely enough. Anything in between is left unknown.
 */
export function certainReaction(lift: number, expected: number, baselineUnits: number): Reaction | null {
  const rules = BEHAVIOUR_RULES;
  if (expected <= 0) return null;
  const error = Math.sqrt(rules.dispersion * (1 / expected + 1 / Math.max(baselineUnits, 1))) * lift;
  const low = lift - rules.certainty * error, high = lift + rules.certainty * error;
  const reaction = reactionOf(lift);
  if (reaction === "FLAT") return error <= rules.flatError ? "FLAT" : null;
  return low > 1 || high < 1 ? reaction : null;
}

/** The lifts a reaction stands for. */
function rangeOf(reaction: Reaction): [number, number] {
  const rules = BEHAVIOUR_RULES;
  return reaction === "STRONG_UP" ? [rules.strong, Infinity] : reaction === "UP" ? [rules.up, rules.strong]
    : reaction === "FLAT" ? [rules.down, rules.up] : [0, rules.down];
}

/**
 * Whether a reaction fits what a product's own sales say: its lift, give or take `fitCertainty` standard errors, reaches the
 * reaction's range. A product without occasions of its own says nothing against any reaction.
 */
export function fitsReaction(own: Pick<DimensionBehaviour, "lift" | "expected" | "baselineUnits" | "occasions">, reaction: Reaction): boolean {
  const rules = BEHAVIOUR_RULES;
  if (!own.occasions || own.lift === null || own.expected <= 0) return true;
  const error = Math.sqrt(rules.dispersion * (1 / own.expected + 1 / Math.max(own.baselineUnits, 1))) * own.lift;
  const [min, max] = rangeOf(reaction);
  return own.lift + rules.fitCertainty * error >= min && own.lift - rules.fitCertainty * error <= max;
}

/** Each day's event group, if the day is in the build-up (or the days of) an event. */
function eventDays(record: SalesRecord, events: ReadonlyArray<{ id: string; date: string }>) {
  const buildup = new Map<number, Array<{ group: EventGroup; occasion: string }>>();
  const touched = new Set<number>();
  for (const event of events) {
    const spec = EVENT_SPECS[event.id];
    if (!spec) continue;
    const start = daysBetween(record.firstDay, event.date);
    for (let offset = -spec.pre; offset < spec.during + spec.post; offset++) {
      const index = start + offset;
      if (index < 0 || index >= record.sales.length) continue;
      touched.add(index);
      if (offset < spec.during) buildup.set(index, [...(buildup.get(index) ?? []), { group: spec.group, occasion: `${event.id}:${event.date}` }]);
    }
  }
  return { buildup, touched };
}

/** How one product has reacted to promotions and to each group of events. */
export function measureBehaviour(record: SalesRecord, events: ReadonlyArray<{ id: string; date: string }>): ProductBehaviour {
  const rules = BEHAVIOUR_RULES;
  const { buildup, touched } = eventDays(record, events);
  // Monday 0 … Sunday 6 of each day, counted from the first day.
  const firstWeekday = weekdayOf(record.firstDay);
  const weekdayAt = (index: number) => (firstWeekday + index) % 7;
  const usable = (index: number) => record.stockout[index] === false && !record.closed[index];
  const promoted = (index: number) => record.discounts[index].rate >= rules.minDiscount;
  const plain = (index: number) => usable(index) && !promoted(index) && !touched.has(index);
  // The product's own weekday pattern, so a three-day occasion over a weekend is not taken for a reaction.
  const byWeekday = Array.from({ length: 7 }, () => ({ units: 0, days: 0 }));
  let units = 0, count = 0;
  record.sales.forEach((sold, index) => {
    if (!plain(index)) return;
    const weekday = weekdayAt(index);
    byWeekday[weekday].units += sold; byWeekday[weekday].days += 1; units += sold; count += 1;
  });
  const mean = count ? units / count : 0;
  const weight = byWeekday.map((entry) => (mean > 0 ? (entry.units + 7 * mean) / ((entry.days + 7) * mean) : 1));
  const weightOf = (index: number) => weight[weekdayAt(index)];

  // Occasion -> the days it covers.
  const occasions = new Map<string, { dimension: Dimension; days: number[] }>();
  const add = (dimension: Dimension, occasion: string, index: number) => {
    const key = `${dimension}|${occasion}`;
    const entry = occasions.get(key) ?? { dimension, days: [] };
    entry.days.push(index);
    occasions.set(key, entry);
  };
  record.sales.forEach((_, index) => {
    if (!usable(index)) return;
    const groups = buildup.get(index) ?? [];
    if (promoted(index)) { if (!touched.has(index) && record.discounts[index].id) add("PROMOTION", record.discounts[index].id as string, index); return; }
    for (const { group, occasion } of groups) add(group, occasion, index);
  });

  const totals = new Map<Dimension, { actual: number; expected: number; occasions: number; baselineUnits: number }>();
  for (const { dimension, days } of occasions.values()) {
    const first = Math.min(...days), last = Math.max(...days);
    let level = 0, baseline = 0, baselineUnits = 0;
    for (let index = Math.max(0, first - rules.aroundDays); index <= Math.min(record.sales.length - 1, last + rules.aroundDays); index++) {
      if (!plain(index)) continue;
      level += record.sales[index] / weightOf(index); baseline += 1; baselineUnits += record.sales[index];
    }
    if (baseline < rules.minBaselineDays) continue;
    const perDay = level / baseline;
    const entry = totals.get(dimension) ?? { actual: 0, expected: 0, occasions: 0, baselineUnits: 0 };
    for (const index of days) { entry.actual += record.sales[index]; entry.expected += perDay * weightOf(index); }
    entry.occasions += 1; entry.baselineUnits += baselineUnits;
    totals.set(dimension, entry);
  }
  const result = {} as ProductBehaviour;
  for (const dimension of DIMENSIONS) {
    const entry = totals.get(dimension);
    if (!entry) { result[dimension] = { reaction: null, lift: null, occasions: 0, expected: 0, actual: 0, baselineUnits: 0 }; continue; }
    const lift = (entry.actual + rules.prior) / (entry.expected + rules.prior);
    const enough = entry.occasions >= rules.minOccasions && entry.expected >= rules.minExpected;
    result[dimension] = {
      reaction: enough ? certainReaction(lift, entry.expected, entry.baselineUnits) : null, lift: round(lift), occasions: entry.occasions,
      expected: round(entry.expected, 1), actual: entry.actual, baselineUnits: entry.baselineUnits,
    };
  }
  return result;
}

/**
 * The segment of every product on every dimension: its own reaction when its history vouches for one, otherwise the reaction
 * of its category (nearest first) read on the pooled sales of the category's products, otherwise none (the shop as a whole).
 *
 * A category speaks for a product only when its products react alike (one best seller must not label the rest) and when the
 * product's own sales, thin as they are, do not lean another way: a cleanser that sold as usual on gift days does not take
 * "sells much more" from a make-up category whose lipsticks did.
 */
export function segmentsOf(
  products: ReadonlyArray<{ variantId: string; categoryPath: readonly string[]; behaviour: ProductBehaviour }>,
): Record<string, Record<Dimension, Segment>> {
  const rules = BEHAVIOUR_RULES;
  const result: Record<string, Record<Dimension, Segment>> = {};
  for (const product of products) result[product.variantId] = {} as Record<Dimension, Segment>;
  for (const dimension of DIMENSIONS) {
    const pooled = new Map<string, { actual: number; expected: number; baselineUnits: number; occasions: number; members: DimensionBehaviour[] }>();
    for (const product of products) {
      const own = product.behaviour[dimension];
      if (!own.occasions) continue;
      for (const category of product.categoryPath) {
        const entry = pooled.get(category) ?? { actual: 0, expected: 0, baselineUnits: 0, occasions: 0, members: [] };
        entry.actual += own.actual; entry.expected += own.expected; entry.baselineUnits += own.baselineUnits;
        entry.occasions = Math.max(entry.occasions, own.occasions); entry.members.push(own);
        pooled.set(category, entry);
      }
    }
    // A category's reaction, and whether its products agree with it (weighted by the units each was expected to sell).
    const categoryReaction = new Map<string, { reaction: Reaction; lift: number; alike: boolean }>();
    for (const [category, entry] of pooled) {
      const lift = (entry.actual + rules.prior) / (entry.expected + rules.prior);
      const enough = entry.members.length >= rules.minPeers && entry.occasions >= rules.minOccasions && entry.expected >= rules.minExpected;
      const reaction = enough ? certainReaction(lift, entry.expected, entry.baselineUnits) : null;
      if (!reaction) continue;
      const agreeing = entry.members.filter((member) => fitsReaction(member, reaction)).reduce((sum, member) => sum + member.expected, 0);
      categoryReaction.set(category, { reaction, lift: round(lift), alike: agreeing >= rules.minAgreement * entry.expected });
    }
    for (const product of products) {
      const own = product.behaviour[dimension];
      if (own.reaction) {
        result[product.variantId][dimension] = {
          segment: `${dimension}:${own.reaction}`, source: "OWN_HISTORY", reaction: own.reaction, lift: own.lift, occasions: own.occasions,
        };
        continue;
      }
      const candidates = product.categoryPath.flatMap((id) => (categoryReaction.has(id) ? [categoryReaction.get(id)!] : []));
      const borrowed = candidates.find((candidate) => candidate.alike && fitsReaction(own, candidate.reaction));
      if (borrowed) {
        result[product.variantId][dimension] = {
          segment: `${dimension}:${borrowed.reaction}`, source: "CATEGORY", reaction: borrowed.reaction, lift: borrowed.lift, occasions: own.occasions,
        };
        continue;
      }
      const declined = candidates.some((candidate) => !fitsReaction(own, candidate.reaction)) ? "OWN_DIFFERS" as const
        : candidates.length ? "CATEGORY_MIXED" as const : undefined;
      result[product.variantId][dimension] = { segment: null, source: "NONE", reaction: null, lift: own.lift, occasions: own.occasions, ...(declined ? { declined } : {}) };
    }
  }
  return result;
}

require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { measureBehaviour, segmentsOf, reactionOf } = require("../src/modules/ai-forecast/forecast-behaviour");
const { calendarEvents, eventDates } = require("../src/modules/ai-forecast/forecast-calendar");
const { addDays } = require("../src/modules/ai-insights/snapshot/build-snapshot");
const { EVENT_SPECS } = require("../src/modules/ai-forecast/forecast-factors");

const FIRST = "2024-12-11";
const LENGTH = 730;
const CALENDAR = calendarEvents("2024-10-01", "2027-02-01");
const weekdayOf = (day) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

/** Two years of one product: `rate(day, index)` units a day, every day in stock unless `stockout` says otherwise. */
function record({ rate, stockout = () => false, promotion = () => null }) {
  const days = Array.from({ length: LENGTH }, (_, index) => addDays(FIRST, index));
  return {
    variantId: "v", firstDay: FIRST,
    sales: days.map((day, index) => rate(day, index)),
    stockout: days.map((day, index) => stockout(day, index)),
    discounts: days.map((day) => (promotion(day) ? { rate: 0.2, id: promotion(day) } : { rate: 0, id: null })),
    closed: days.map(() => false),
  };
}

/** Whether the day is in the build-up of an event of the group, or on its days. */
function inBuildup(day, ids) {
  return CALENDAR.some((event) => ids.includes(event.id)
    && day >= addDays(event.date, -EVENT_SPECS[event.id].pre) && day < addDays(event.date, EVENT_SPECS[event.id].during));
}
const GIFT = ["valentine", "womens_day_intl", "womens_day_vn", "mothers_day", "teachers_day", "trung_thu", "christmas"];

test("the calendar has the model's events, lunar and floating ones included", () => {
  const dates = eventDates(2026);
  assert.equal(dates.tet, "2026-02-17");
  assert.equal(dates.trung_thu, "2026-09-25");
  assert.equal(dates.black_friday, "2026-11-27");
  assert.equal(dates.mothers_day, "2026-05-10");
  assert.equal(dates.womens_day_vn, "2026-10-20");
  assert.deepEqual(calendarEvents("2026-11-01", "2026-11-30").map((event) => event.id), ["singles_day", "teachers_day", "black_friday"]);
});

test("a product whose sales double before gift days reacts strongly to them, and not to shopping days", () => {
  const lipstick = measureBehaviour(record({ rate: (day) => (inBuildup(day, GIFT) ? 6 : 3) }), CALENDAR);
  assert.equal(lipstick.gift.reaction, "STRONG_UP");
  assert.ok(lipstick.gift.lift > 1.8 && lipstick.gift.lift < 2.05, `lift ${lipstick.gift.lift}`);
  assert.ok(lipstick.gift.occasions >= 10);
  assert.equal(lipstick.shopping_day.reaction, "FLAT");
  const cleanser = measureBehaviour(record({ rate: () => 3 }), CALENDAR);
  assert.equal(cleanser.gift.reaction, "FLAT");
  assert.equal(cleanser.gift.lift, 1);
});

test("a busy weekend is not taken for a reaction to a short event that falls on it", () => {
  const weekend = (day) => (weekdayOf(day) >= 5 ? 6 : 3);
  const shirt = measureBehaviour(record({ rate: weekend }), CALENDAR);
  assert.equal(shirt.shopping_day.reaction, "FLAT", `lift ${shirt.shopping_day.lift}`);
  assert.ok(Math.abs(shirt.shopping_day.lift - 1) < 0.06);
});

test("days out of stock, thin sales and promotions do not count as a reaction to an event", () => {
  const empty = measureBehaviour(record({ rate: (day) => (inBuildup(day, GIFT) ? 0 : 3), stockout: (day) => inBuildup(day, GIFT) }), CALENDAR);
  assert.equal(empty.gift.occasions, 0);
  assert.equal(empty.gift.reaction, null);
  const thin = measureBehaviour(record({ rate: (day) => (inBuildup(day, GIFT) ? 0.02 : 0.01) }), CALENDAR);
  assert.equal(thin.gift.reaction, null, "a few units cannot decide");
  // Twice the ordinary sales, but on about one unit expected: the lift is pulled most of the way back to no change.
  assert.ok(thin.gift.lift > 1 && thin.gift.lift < 1.25, `lift ${thin.gift.lift}`);
  // Its promotions sold 60% more; promotion days in an event's build-up are left out of the event.
  const promoted = (day) => (["2025-04-05", "2025-06-15", "2025-08-01"].some((start) => day >= start && day <= addDays(start, 6)) ? `p${day.slice(5, 7)}` : null);
  const sale = measureBehaviour(record({ rate: (day) => (promoted(day) ? 6.4 : 4), promotion: promoted }), CALENDAR);
  assert.equal(sale.PROMOTION.occasions, 3);
  assert.equal(sale.PROMOTION.reaction, "STRONG_UP");
  assert.equal(sale.gift.reaction, "FLAT");
  // The same reaction on a single short promotion of a slow product cannot be told from chance.
  const once = (day) => (day >= "2025-06-15" && day <= "2025-06-18" ? "p" : null);
  const slow = measureBehaviour(record({ rate: (day) => (once(day) ? 1.6 : 1), promotion: once }), CALENDAR);
  assert.equal(slow.PROMOTION.reaction, null);
});

test("reactions are named from the lift", () => {
  assert.deepEqual([1.5, 1.2, 1.0, 0.8].map(reactionOf), ["STRONG_UP", "UP", "FLAT", "DOWN"]);
});

test("a product without a reaction of its own takes its category's, read on the category's pooled sales, else stays with the shop", () => {
  const none = { reaction: null, lift: null, occasions: 0, expected: 0, actual: 0, baselineUnits: 0 };
  // Each lipstick alone sold 12 units where 8 were expected over two gift days: too few to be sure, together they are.
  const thin = { reaction: null, lift: 1.333, occasions: 2, expected: 8, actual: 12, baselineUnits: 120 };
  const behaviour = (gift) => ({ PROMOTION: none, tet: none, gift, shopping_day: none, school: none });
  const lipsticks = Array.from({ length: 6 }, (_, index) => ({ variantId: `lip-${index}`, categoryPath: ["lips", "makeup"], behaviour: behaviour(thin) }));
  const segments = segmentsOf([
    ...lipsticks,
    { variantId: "lip-own", categoryPath: ["lips", "makeup"], behaviour: behaviour({ reaction: "STRONG_UP", lift: 1.9, occasions: 4, expected: 40, actual: 76, baselineUnits: 400 }) },
    { variantId: "mascara", categoryPath: ["eyes", "makeup"], behaviour: behaviour(none) },
    { variantId: "shirt", categoryPath: ["tops"], behaviour: behaviour(thin) },
    { variantId: "hat", categoryPath: ["hats"], behaviour: behaviour(thin) },
  ]);
  assert.deepEqual(segments["lip-own"].gift, { segment: "gift:STRONG_UP", source: "OWN_HISTORY", reaction: "STRONG_UP", lift: 1.9, occasions: 4 });
  assert.equal(segments["lip-0"].gift.source, "CATEGORY");
  // The pool holds every lipstick, the one sure of its own reaction too: 148 sold where 88 were expected.
  assert.equal(segments["lip-0"].gift.segment, "gift:STRONG_UP");
  assert.equal(segments["lip-0"].gift.lift, 1.652);
  // Mascara has no gift days of its own; its own category has nothing, the make-up category above it has.
  assert.equal(segments.mascara.gift.source, "CATEGORY");
  // One product is not a category: the shirt stays with the shop.
  assert.equal(segments.shirt.gift.segment, null);
  assert.equal(segments.shirt.gift.source, "NONE");
  assert.equal(segments["lip-0"].tet.segment, null);
});

test("a category speaks only for products whose own sales do not lean another way, and only when its products react alike", () => {
  const none = { reaction: null, lift: null, occasions: 0, expected: 0, actual: 0, baselineUnits: 0 };
  const behaviour = (gift) => ({ PROMOTION: none, tet: none, gift, shopping_day: none, school: none });
  // Over two gift seasons a lipstick sold twice its usual, sure of it; the cleanser in the same category sold as usual,
  // close to but not yet sure of "no change"; a new product has no gift days at all.
  const lipstick = { reaction: "STRONG_UP", lift: 1.926, occasions: 2, expected: 50, actual: 100, baselineUnits: 350 };
  const cleanser = { reaction: null, lift: 1, occasions: 2, expected: 50, actual: 50, baselineUnits: 350 };
  const mixed = segmentsOf([
    { variantId: "lipstick", categoryPath: ["beauty"], behaviour: behaviour(lipstick) },
    { variantId: "cleanser", categoryPath: ["beauty"], behaviour: behaviour(cleanser) },
    { variantId: "new", categoryPath: ["beauty"], behaviour: behaviour(none) },
  ]);
  // Pooled, the category sold 1.5 times its usual: "sells much more", carried by the lipstick alone.
  assert.equal(mixed.lipstick.gift.source, "OWN_HISTORY");
  assert.deepEqual(mixed.cleanser.gift, { segment: null, source: "NONE", reaction: null, lift: 1, occasions: 2, declined: "OWN_DIFFERS" });
  // Half the category's expected units disagree with it: it speaks for no one, so the new product stays with the shop.
  assert.deepEqual(mixed.new.gift, { segment: null, source: "NONE", reaction: null, lift: null, occasions: 0, declined: "CATEGORY_MIXED" });

  // Three lipsticks and a small cleanser: the category reacts alike, the new product takes its reaction, the cleanser still does not.
  const alike = segmentsOf([
    ...["a", "b", "c"].map((id) => ({ variantId: id, categoryPath: ["beauty"], behaviour: behaviour(lipstick) })),
    { variantId: "cleanser", categoryPath: ["beauty"], behaviour: behaviour({ ...cleanser, expected: 20, actual: 20, baselineUnits: 200 }) },
    { variantId: "new", categoryPath: ["beauty"], behaviour: behaviour(none) },
  ]);
  assert.equal(alike.new.gift.source, "CATEGORY");
  assert.equal(alike.new.gift.segment, "gift:STRONG_UP");
  assert.equal(alike.cleanser.gift.source, "NONE");
  assert.equal(alike.cleanser.gift.declined, "OWN_DIFFERS");
  // A product too thin to lean any way still takes its category's reaction.
  const thin = segmentsOf([
    ...["a", "b"].map((id) => ({ variantId: id, categoryPath: ["beauty"], behaviour: behaviour(lipstick) })),
    { variantId: "thin", categoryPath: ["beauty"], behaviour: behaviour({ reaction: null, lift: 1, occasions: 2, expected: 2, actual: 2, baselineUnits: 30 }) },
  ]);
  assert.equal(thin.thin.gift.segment, "gift:STRONG_UP");
});

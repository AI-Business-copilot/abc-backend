require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { measureFactors, observedDays, eventsOn, levelsOf, adjustmentsOf, FACTOR_RULES, boundedNormalize, roundKeepingMean } = require("../src/modules/ai-forecast/forecast-factors");
const { addDays } = require("../src/modules/ai-insights/snapshot/build-snapshot");

// Weeks of model forecasts made every Sunday from this day on.
const FIRST = "2026-06-07";
const weekdayOf = (day) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

/** Days of `products` products over `weeks` weeks; `shape(day)` gives what sold over the model's forecast of 2 a day. */
function shopDays({ weeks, products = 6, segments = [null], shape = () => 1, tag = () => ({}) }) {
  const days = [];
  for (let w = 0; w < weeks; w++) {
    const asOf = addDays(FIRST, 7 * w);
    for (let p = 0; p < products; p++) {
      const segment = segments[p % segments.length];
      for (let step = 1; step <= 7; step++) {
        const day = addDays(asOf, step);
        const base = { block: `v${p}|${asOf}`, variantId: `v${p}`, segments: { PROMOTION: segment, gift: segment }, segment, asOf, day, weekday: weekdayOf(day), predicted: 2, factor: 1, scale: 1,
          plannedDiscount: 0, actualDiscount: 0, promotionId: null, events: [] };
        const row = { ...base, ...tag(base, w, p) };
        days.push({ ...row, actual: 2 * shape(row, w, p) });
      }
    }
  }
  return days;
}
const find = (result, key, extra = {}) => result.factors.find((factor) => factor.key === key
  && Object.entries(extra).every(([name, value]) => factor[name] === value));

test("a shop that sells more at the weekend than the model thought gets a weekday pattern, once it has eight weeks", () => {
  const pattern = [0.85, 0.85, 0.85, 0.9, 1.05, 1.3, 1.2];
  const full = measureFactors(shopDays({ weeks: 10, shape: (row) => pattern[row.weekday] }), "2026-08-20");
  const weekday = find(full, "WEEKDAY");
  assert.equal(weekday.status, "READY");
  assert.ok(weekday.values[5] > 1.15 && weekday.values[0] < 0.92, `got ${weekday.values}`);
  assert.equal(Math.round(weekday.values.reduce((a, b) => a + b, 0) * 1000), 7000, "the pattern keeps the level exactly");
  assert.ok(weekday.check.after < weekday.check.before);
  const short = find(measureFactors(shopDays({ weeks: 5, shape: (row) => pattern[row.weekday] }), "2026-07-20"), "WEEKDAY");
  assert.deepEqual([short.status, short.waitingFor, short.evidence.weeks, short.required.weeks], ["WAITING", "DATA", 5, 8]);
  assert.equal(short.values, undefined);
});

const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

test("the weekday pattern is rescaled by one common k so it stays within 0.7-1.3 and still averages exactly 1", () => {
  const values = boundedNormalize([0.9, 0.9, 1.0, 1.0, 1.1, 1.3, 1.5], 0.7, 1.3);
  // Only Sunday hits the cap: 6.2k + 1.3 = 7, so k = 0.91935.
  assert.ok(Math.abs(values[0] - 0.9 * (5.7 / 6.2)) < 1e-9, `got ${values}`);
  assert.equal(values[6], 1.3);
  assert.ok(Math.abs(mean(values) - 1) < 1e-9);
  assert.deepEqual(roundKeepingMean(values, [8, 8, 8, 8, 8, 8, 8], 0.7, 1.3), [0.829, 0.827, 0.919, 0.919, 1.011, 1.195, 1.3]);
  // Rounded alone they add up to 6.998; the 0.002 left goes to the first of the equally evidenced days.
  // Both caps at once, and a pattern already averaging 1 is left as it is.
  const wide = boundedNormalize([0.3, 0.8, 0.9, 1, 1, 1.2, 2.4], 0.7, 1.3);
  assert.ok(wide.every((value) => value >= 0.7 && value <= 1.3) && Math.abs(mean(wide) - 1) < 1e-9, `got ${wide}`);
  assert.deepEqual(wide.slice(0, 1).concat(wide.slice(6)), [0.7, 1.3]);
  const flat = boundedNormalize([0.9, 1.1, 1, 1, 1, 1, 1], 0.7, 1.3);
  flat.forEach((value, index) => assert.ok(Math.abs(value - [0.9, 1.1, 1, 1, 1, 1, 1][index]) < 1e-9));
});

test("rounding drift lands on the best-evidenced weekday that stays within the caps", () => {
  const rounded = roundKeepingMean([1.0004, 1.0004, 1.0004, 1.0004, 1.0004, 1.3, 0.6976], [5, 9, 5, 5, 5, 12, 5], 0.7, 1.3);
  assert.equal(Math.round(rounded.reduce((a, b) => a + b, 0) * 1000), 7000);
  assert.equal(rounded[5], 1.3, "a capped day is not pushed over the cap");
  assert.equal(rounded[1], 1.002);
});

test("a weekday seen on fewer days is pulled harder towards 1, and the pattern is renormalized afterwards", () => {
  const pattern = [0.85, 0.85, 0.85, 0.9, 1.05, 1.3, 1.6];
  const days = shopDays({ weeks: 10, shape: (row) => pattern[row.weekday] })
    .filter((day) => !(day.weekday === 6 && day.asOf.endsWith("1")) || day.variantId !== "v0");
  const weekday = find(measureFactors(days, "2026-08-20"), "WEEKDAY");
  assert.ok(weekday.values.every((value) => value >= 0.7 && value <= 1.3), `got ${weekday.values}`);
  assert.equal(Math.round(weekday.values.reduce((a, b) => a + b, 0) * 1000), 7000);
  assert.ok(weekday.values[6] > weekday.values[5] && weekday.values[0] < 1);
});

test("a forecast that was only too high overall is left to the level correction, not read as a weekday effect", () => {
  const result = measureFactors(shopDays({ weeks: 10, shape: () => 0.6 }), "2026-08-20");
  assert.equal(find(result, "WEEKDAY").status, "NO_CHANGE");
});

const promoWeeks = (lift, weeks = 10, products = 8) => shopDays({
  products,
  weeks,
  // Every other week the first three days of each product are on a 20% promotion the forecast knew about.
  tag: (row, w) => (w % 2 === 0 && row.day <= addDays(row.asOf, 3)
    ? { plannedDiscount: 0.2, actualDiscount: 0.2, promotionId: `promo-${w}` } : {}),
  shape: (row) => (row.actualDiscount > 0 ? lift : 1),
});

test("promotions that sold 40% more than the model expected give a shop multiplier above 1 that would have helped", () => {
  const promo = find(measureFactors(promoWeeks(1.4), "2026-08-20"), "PROMOTION", { scope: "SHOP" });
  assert.equal(promo.status, "READY");
  // Five promotions keep 5/(5+3) of the 40%: the pull towards 1 counts promotions, not the product-days in them.
  assert.ok(promo.value > 1.2 && promo.value <= 1.3, `got ${promo.value}`);
  assert.equal(promo.evidence.occasions, 5);
  assert.ok(promo.check.after < promo.check.before);
});

test("a promotion factor is checked on its newest promotions, so it still holds in quiet weeks before the next one", () => {
  // Three promotions in the first six weeks, then four weeks without any.
  const days = shopDays({
    weeks: 10, products: 8,
    tag: (row, w) => (w % 2 === 0 && w < 6 && row.day <= addDays(row.asOf, 3)
      ? { plannedDiscount: 0.2, actualDiscount: 0.2, promotionId: `promo-${w}` } : {}),
    shape: (row) => (row.actualDiscount > 0 ? 1.4 : 1),
  });
  const promo = find(measureFactors(days, "2026-08-20"), "PROMOTION", { scope: "SHOP" });
  assert.equal(promo.status, "READY");
  assert.ok(promo.check.days >= FACTOR_RULES.minCheckDays && promo.check.after < promo.check.before);
  // A long first promotion, then two that ran one day on one product: the newest hold too few days for a verdict.
  const thin = shopDays({
    weeks: 10, products: 8,
    tag: (row, w, p) => ((w === 0 || ((w === 2 || w === 4) && p === 0 && row.day === addDays(row.asOf, 1)))
      ? { plannedDiscount: 0.2, actualDiscount: 0.2, promotionId: `promo-${w}` } : {}),
    shape: (row) => (row.actualDiscount > 0 ? 1.4 : 1),
  });
  const waiting = find(measureFactors(thin, "2026-08-20"), "PROMOTION", { scope: "SHOP" });
  assert.deepEqual([waiting.status, waiting.waitingFor], ["WAITING", "CHECK"]);
});

test("a shop with more products is not trusted more on the same promotions: the pull towards 1 counts occasions", () => {
  const small = find(measureFactors(promoWeeks(1.4, 10, 4), "2026-08-20"), "PROMOTION", { scope: "SHOP" });
  const large = find(measureFactors(promoWeeks(1.4, 10, 40), "2026-08-20"), "PROMOTION", { scope: "SHOP" });
  assert.equal(large.evidence.days, small.evidence.days * 10);
  assert.equal(small.evidence.occasions, large.evidence.occasions);
  assert.equal(small.value, large.value);
  assert.equal(large.value, 1.25);
});

test("a promotion the model already got right needs no change, and too few promotions wait", () => {
  assert.equal(find(measureFactors(promoWeeks(1), "2026-08-20"), "PROMOTION", { scope: "SHOP" }).status, "NO_CHANGE");
  const few = find(measureFactors(promoWeeks(1.4, 3), "2026-07-01"), "PROMOTION", { scope: "SHOP" });
  assert.deepEqual([few.status, few.waitingFor, few.evidence.occasions, few.value], ["WAITING", "DATA", 2, null]);
});

test("a promotion the forecast did not know about, or that ran deeper than planned, says nothing about the model", () => {
  const days = shopDays({
    weeks: 10,
    tag: (row, w) => (row.day <= addDays(row.asOf, 2)
      ? (w % 2 ? { plannedDiscount: 0, actualDiscount: 0.3, promotionId: `late-${w}` } : { plannedDiscount: 0.1, actualDiscount: 0.4, promotionId: `deep-${w}` })
      : {}),
    shape: (row) => (row.actualDiscount > 0 ? 2 : 1),
  });
  const promo = find(measureFactors(days, "2026-08-20"), "PROMOTION", { scope: "SHOP" });
  assert.deepEqual([promo.status, promo.evidence.days], ["WAITING", 0]);
});

test("gift days lift the products that react to them but not the others: each segment stands apart only on its own evidence", () => {
  // Two gift occasions; in their build-up the products whose sales jump before gift days (lipstick) sold 80% above the
  // forecast, the ones that do not move (cleanser) as forecast.
  const occasions = { 2: "womens_day_intl:2026-06-25", 8: "womens_day_vn:2026-08-06" };
  const days = shopDays({
    weeks: 10, products: 12, segments: ["gift:STRONG_UP", "gift:FLAT"],
    tag: (row, w) => (occasions[w] ? { events: [{ group: "gift", phase: "BUILDUP", occasion: occasions[w] }] } : {}),
    shape: (row) => (row.events.length && row.segment === "gift:STRONG_UP" ? 1.8 : 1),
  });
  // The event weeks have no ordinary day, so the product's level from other weeks is used.
  const result = measureFactors(days, "2026-08-20");
  const lip = find(result, "EVENT", { scope: "SEGMENT", segment: "gift:STRONG_UP", group: "gift", phase: "BUILDUP" });
  const clean = find(result, "EVENT", { scope: "SEGMENT", segment: "gift:FLAT", group: "gift", phase: "BUILDUP" });
  const shop = find(result, "EVENT", { scope: "SHOP", group: "gift", phase: "BUILDUP" });
  assert.equal(lip.evidence.occasions, 2);
  assert.ok(lip.value > shop.value && shop.value > clean.value, `lip ${lip.value} shop ${shop.value} clean ${clean.value}`);
  // Two occasions keep 2/(2+3) of how far lipstick stood from the shop.
  assert.ok(lip.value > 1.35 && clean.value < 1.2);
  assert.equal(lip.status, "READY");
});

test("an event that only ever fell on weekends is measured on top of the weekend's own lift, not credited with it", () => {
  // The shop sells 30% more at the weekend than the model thought, every week; three gift occasions fell on weekends and
  // added nothing of their own.
  const pattern = [0.9, 0.9, 0.9, 0.9, 1, 1.3, 1.2];
  const occasions = { 2: "gift-a", 5: "gift-b", 8: "gift-c" };
  const days = shopDays({
    weeks: 10, products: 8,
    tag: (row, w) => (occasions[w] && row.weekday >= 5 ? { events: [{ group: "gift", phase: "BUILDUP", occasion: occasions[w] }] } : {}),
    shape: (row) => pattern[row.weekday],
  });
  const result = measureFactors(days, "2026-08-20");
  assert.equal(find(result, "WEEKDAY").status, "READY");
  const gift = find(result, "EVENT", { scope: "SHOP", group: "gift", phase: "BUILDUP" });
  // Only what the weekday factor, still pulled towards 1, leaves of the weekend lift is left to the gift factor: not the
  // 1.3 a weekend sells, nor the more a week read on its weekdays alone would make of it.
  assert.ok(gift.value < 1.1, `got ${gift.value}`);
  const saturday = find(result, "WEEKDAY").values[5];
  assert.ok(gift.value * saturday < 1.35 && gift.value * saturday > 1.2, `together ${gift.value * saturday}`);
});

test("an event seen once waits for a second occasion", () => {
  const days = shopDays({
    weeks: 10,
    tag: (row, w) => (w === 8 ? { events: [{ group: "shopping_day", phase: "BUILDUP", occasion: "singles_day:2026-08-11" }] } : {}),
    shape: (row) => (row.events.length ? 1.5 : 1),
  });
  const shop = find(measureFactors(days, "2026-08-20"), "EVENT", { scope: "SHOP", group: "shopping_day" });
  assert.deepEqual([shop.status, shop.waitingFor, shop.evidence.occasions, shop.required.occasions], ["WAITING", "DATA", 1, 2]);
});

test("event days are tagged with the build-up and after windows the model was trained with", () => {
  const events = [{ id: "singles_day", date: "2026-11-11" }, { id: "national_day", date: "2026-09-02" }];
  assert.deepEqual(eventsOn("2026-11-09", events), [{ group: "shopping_day", phase: "BUILDUP", occasion: "singles_day:2026-11-11" }]);
  assert.deepEqual(eventsOn("2026-11-11", events).map((e) => e.phase), ["BUILDUP"]);
  assert.deepEqual(eventsOn("2026-11-12", events).map((e) => e.phase), ["AFTER"]);
  assert.deepEqual(eventsOn("2026-11-14", events), []);
  assert.deepEqual(eventsOn("2026-09-02", events), [], "holidays outside the trained events are not a factor");
});

test("the level of a week comes from its ordinary days, or from the product when the week has too few", () => {
  const days = shopDays({ weeks: 2, products: 1, shape: (row, w) => (w === 0 ? 1.5 : 1),
    tag: (row, w) => (w === 1 && row.day > addDays(row.asOf, 1) ? { plannedDiscount: 0.2, actualDiscount: 0.2, promotionId: "p" } : {}) });
  const level = levelsOf(days);
  assert.equal(level(days[0]), 1.5);
  // Week 2 has a single ordinary day, so it takes the product's level over all eight.
  assert.ok(Math.abs(level(days[7]) - (7 * 3 + 1 * 2) / (8 * 2)) < 1e-9);
  assert.equal(FACTOR_RULES.minLevelDays, 3);
});

test("only days that ended in stock, with the shop open and not begun before the forecast came out are observed", () => {
  const firstDay = "2026-06-01";
  const sales = Array(60).fill(3);
  const stockout = Array(60).fill(false);
  stockout[9] = true; // 2026-06-10
  stockout[10] = null; // 2026-06-11
  const model = (asOf, extra = {}) => ({ asOf, issuedAt: new Date(`${asOf}T20:00:00Z`), availableAt: new Date(`${asOf}T20:00:00Z`),
    dailyRates: Array(28).fill(2.4), scale: 1.2, byModel: true, events: [], ...extra });
  const record = {
    variantId: "v", segments: { gift: "gift:UP" }, plan: { productTemplateId: "t", categoryId: "c" }, firstDay, completeThrough: "2026-07-20",
    sales, stockout,
    forecasts: [
      model("2026-06-07"), model("2026-06-10"), // three days after the first: skipped, the weeks would overlap
      model("2026-06-14", { availableAt: new Date("2026-06-15T00:30:00Z") }), // published at 7:30 on 15/6: that day is lost
      model("2026-06-21", { byModel: false }),
      model("2026-07-19"), // its week is not over
    ],
  };
  const promotions = [{ id: "p", discountType: "PERCENTAGE", discountValue: 20, scope: "STORE", minOrderAmount: null,
    startsAt: Date.parse("2026-06-08T00:00:00+07:00"), endsAt: Date.parse("2026-06-09T00:00:00+07:00"), productTemplateIds: [], categoryIds: [],
    createdAt: Date.parse("2026-06-08T10:00:00+07:00") }];
  const days = observedDays(record, promotions, { categoryAncestors: {} }, [{ from: "2026-06-13", to: "2026-06-13" }], []);
  assert.deepEqual(days.map((d) => d.day), [
    "2026-06-16", "2026-06-17", "2026-06-18", "2026-06-19", "2026-06-20", "2026-06-21",
    "2026-06-08", "2026-06-09", "2026-06-12", "2026-06-14",
  ]);
  assert.equal(days[0].predicted, 2, "the model's own figure, before the level correction");
  const first = days.find((d) => d.day === "2026-06-08");
  // The promotion was created after the forecast, so it was not planned; it still happened.
  assert.deepEqual([first.plannedDiscount, first.actualDiscount, first.promotionId], [0, 0.2, "p"]);
  const recorded = observedDays({ ...record, forecasts: [model("2026-06-07", { plannedDiscounts: [0.2, ...Array(27).fill(0)] })] },
    promotions, { categoryAncestors: {} }, [], []);
  assert.equal(recorded[0].plannedDiscount, 0.2, "a recorded plan wins over rebuilding it");
  // A forecast that already carried the shop's factors is measured on the model's own figure, or the factor would undo itself.
  const adjusted = observedDays({ ...record, forecasts: [model("2026-06-07", { factorMultipliers: [1.5, ...Array(27).fill(1)] })] },
    promotions, { categoryAncestors: {} }, [], []);
  assert.equal(adjusted[0].predicted, 2 / 1.5);
  assert.equal(adjusted[1].predicted, 2);
});

test("stored forecasts are read with their correction, events and plan, and only model forecasts count", () => {
  const { recordForecastOf, shopEventsOf } = require("../src/modules/ai-forecast/forecast-factors.service");
  const row = (overrides) => ({
    variantId: "v", asOf: new Date("2026-11-01T00:00:00Z"), issuedAt: new Date("2026-11-01T18:00:00Z"), finishedAt: new Date("2026-11-01T18:05:00Z"),
    dailyRates: Array(28).fill(2), scale: 1.2, reason: "MODEL", events: [{ id: "singles_day", date: "2026-11-11", daysFromOrigin: 10 }],
    planned: Array(28).fill(0), multipliers: null, ...overrides,
  });
  const read = recordForecastOf(row({}));
  assert.equal(read.asOf, "2026-11-01");
  assert.equal(read.scale, 1.2);
  assert.equal(read.byModel, true);
  assert.equal(read.availableAt.toISOString(), "2026-11-01T18:05:00.000Z");
  assert.deepEqual(read.events, [{ id: "singles_day", date: "2026-11-11" }]);
  assert.equal(read.plannedDiscounts.length, 28);
  assert.equal(recordForecastOf(row({ reason: "BASELINE_FALLBACK" })).byModel, false);
  assert.equal(recordForecastOf(row({ scale: null, planned: null })).scale, 1);
  assert.equal(recordForecastOf(row({ scale: null, planned: null })).plannedDiscounts, undefined);
  assert.equal(recordForecastOf(row({ dailyRates: null })), null);
  assert.equal(recordForecastOf(row({ multipliers: Array(28).fill(1.2) })).factorMultipliers[0], 1.2);
  assert.equal(recordForecastOf(row({ multipliers: [0, ...Array(27).fill(1)] })).factorMultipliers, undefined, "a zero would divide by nothing");
  // A past event only stays in the forecasts made before it, so the shop's events are gathered from all of them.
  const later = recordForecastOf(row({ asOf: new Date("2026-11-20T00:00:00Z"), events: [{ id: "black_friday", date: "2026-11-27" }] }));
  assert.deepEqual(shopEventsOf([read, later, read]).map((event) => event.id), ["singles_day", "black_friday"]);
});

/**
 * Ten weeks of eight products, the first three days of each week special: a promotion alone (weeks 0, 2, 4, 6), a gift
 * build-up alone (1, 5, 8) or a promotion inside a gift build-up (3, 7, 9). A promotion sells 40% above the model, a
 * gift build-up 50%, and both together `together` times the model.
 */
const overlapWeeks = (together, overlapping = [3, 7, 9]) => shopDays({
  weeks: 10, products: 8,
  tag: (row, w) => {
    if (row.day > addDays(row.asOf, 3)) return {};
    const promo = { plannedDiscount: 0.2, actualDiscount: 0.2, promotionId: `promo-${w}` };
    const gift = { events: [{ group: "gift", phase: "BUILDUP", occasion: `gift-${w}` }] };
    if (overlapping.includes(w)) return { ...promo, ...gift };
    return [0, 2, 4, 6].includes(w) ? promo : [1, 5, 8].includes(w) ? gift : {};
  },
  shape: (row) => (row.actualDiscount > 0 && row.events.length ? together : row.actualDiscount > 0 ? 1.4 : row.events.length ? 1.5 : 1),
});

test("promotions inside gift build-ups are a context of their own: where the two saturate, it pulls their product down", () => {
  // Together they sold 1.26 times the model, well below the 1.4 x 1.5 the two factors multiplied would forecast.
  const result = measureFactors(overlapWeeks(1.4 * 1.5 * 0.6), "2026-08-20");
  const promo = find(result, "PROMOTION", { scope: "SHOP" });
  const gift = find(result, "EVENT", { scope: "SHOP", group: "gift", phase: "BUILDUP" });
  assert.deepEqual([promo.status, gift.status], ["READY", "READY"]);
  // The overlap days taught neither of them.
  assert.equal(promo.evidence.days + gift.evidence.days, 7 * 3 * 8);
  const context = find(result, "PROMO_EVENT", { group: "gift", phase: "BUILDUP" });
  assert.equal(context.status, "READY");
  assert.equal(context.evidence.occasions, 3);
  assert.ok(context.value < 0.95, `got ${context.value}`);
  // All told the shop's promotion days in a gift build-up are forecast about 1.4 times the model, not the 1.54 of the product
  // of the promotion and gift factors (each still pulled towards 1 on three or four occasions).
  assert.ok(context.combined > 1.3 && context.combined < 1.5, `got ${context.combined}`);
  assert.ok(Math.abs(context.combined - promo.value * gift.value * context.value) < 0.01);
  assert.ok(context.check.after < context.check.before);
  assert.equal(find(result, "PROMO_EVENT", { group: "gift", phase: "AFTER" }), undefined, "no such day, no row");
  // Every product's next forecast takes it on top of its promotion and event factors.
  const sent = adjustmentsOf(result, ["v0"]).get("v0");
  assert.deepEqual(sent.overlaps, { gift: { buildup: context.value } });
  assert.ok(sent.promotion > 1 && sent.events.gift.buildup > 1);
});

test("where promotion and event feed each other the context lifts their product, and a single overlap waits", () => {
  const feeding = find(measureFactors(overlapWeeks(1.4 * 1.5 * 1.3), "2026-08-20"), "PROMO_EVENT", { group: "gift", phase: "BUILDUP" });
  assert.equal(feeding.status, "READY");
  assert.ok(feeding.value > 1.2, `got ${feeding.value}`);
  const once = measureFactors(overlapWeeks(1.4 * 1.5 * 0.7, [9]), "2026-08-20");
  const waiting = find(once, "PROMO_EVENT", { group: "gift", phase: "BUILDUP" });
  assert.deepEqual([waiting.status, waiting.waitingFor, waiting.evidence.occasions, waiting.value, waiting.combined], ["WAITING", "DATA", 1, null, null]);
  assert.equal(adjustmentsOf(once, ["v0"]).get("v0").overlaps, undefined);
});

test("a product's next forecast takes the factors that passed the check: its segment's when that has evidence, else the shop's", () => {
  const factor = (overrides) => ({ key: "EVENT", scope: "SHOP", segment: null, status: "READY", value: 1.2,
    evidence: { days: 30, occasions: 2, weeks: 2 }, required: { days: 20, occasions: 2, weeks: 0 }, check: null, ...overrides });
  const factors = {
    measuredAt: "2026-11-29", days: 500, products: 3,
    factors: [
      factor({ key: "WEEKDAY", value: null, values: [0.9, 0.9, 0.9, 1, 1, 1.2, 1.2] }),
      factor({ key: "PROMOTION", status: "NO_CHANGE", value: 1.02 }),
      factor({ group: "gift", phase: "BUILDUP", value: 1.2 }),
      factor({ group: "gift", phase: "BUILDUP", scope: "SEGMENT", segment: "gift:STRONG_UP", value: 1.7 }),
      factor({ group: "gift", phase: "BUILDUP", scope: "SEGMENT", segment: "gift:FLAT", status: "NOT_HELPFUL", value: 0.9 }),
      factor({ group: "gift", phase: "BUILDUP", scope: "SEGMENT", segment: "gift:UP", status: "WAITING", value: null }),
      factor({ group: "gift", phase: "AFTER", status: "WAITING", value: null }),
    ],
    behaviour: {
      lipstick: { gift: { segment: "gift:STRONG_UP" } },
      cleanser: { gift: { segment: "gift:FLAT" } },
      cream: { gift: { segment: "gift:UP" } },
    },
  };
  const result = adjustmentsOf(factors, ["lipstick", "cleanser", "cream", "new"]);
  assert.deepEqual(result.get("lipstick"), { weekday: [0.9, 0.9, 0.9, 1, 1, 1.2, 1.2], events: { gift: { buildup: 1.7 } } });
  // Its own segment measured and did not help: the shop's factor is not forced on it.
  assert.deepEqual(result.get("cleanser"), { weekday: [0.9, 0.9, 0.9, 1, 1, 1.2, 1.2] });
  // Its segment is still waiting: it goes with the shop.
  assert.deepEqual(result.get("cream").events, { gift: { buildup: 1.2 } });
  assert.deepEqual(result.get("new").events, { gift: { buildup: 1.2 } });
  assert.equal(result.get("new").promotion, undefined, "no change needed is not sent");
  assert.equal(adjustmentsOf(null, ["x"]).size, 0);
});

// Month cycle: phases 1–10, 11–20, 21 to the end; ~10 months of weekly forecasts from June 2026.
const phaseOf = (day) => { const date = Number(day.slice(8, 10)); return date <= 10 ? 0 : date <= 20 ? 1 : 2; };
const PHASE_DAYS = [10, 10, 365.25 / 12 - 20];
const weightedMean = (values) => values.reduce((sum, value, index) => sum + value * PHASE_DAYS[index], 0) / PHASE_DAYS.reduce((a, b) => a + b, 0);

test("a shop that sells more early in the month gets a month-cycle factor once it has eight full months, checked on the newest two", () => {
  const cycle = [1.15, 1, 0.88];
  const result = measureFactors(shopDays({ weeks: 44, shape: (row) => cycle[phaseOf(row.day)] }), "2027-04-15");
  const month = find(result, "MONTH_CYCLE");
  assert.equal(month.status, "READY", JSON.stringify(month));
  assert.ok(month.values[0] > 1.06 && month.values[2] < 0.95, `got ${month.values}`);
  assert.ok(month.values.every((value) => value >= 0.8 && value <= 1.2));
  assert.ok(Math.abs(weightedMean(month.values) - 1) < 0.002, "the factor keeps the level, weighted by the days of each phase");
  assert.ok(month.evidence.occasions >= 8 && month.check.after < month.check.before);
  assert.deepEqual(adjustmentsOf(result, ["v0"]).get("v0").month_cycle, month.values);
  const late = find(measureFactors(shopDays({ weeks: 44, shape: (row) => [0.9, 0.95, 1.15][phaseOf(row.day)] }), "2027-04-15"), "MONTH_CYCLE");
  assert.ok(late.values[2] > 1.05 && late.values[0] < 0.97, `got ${late.values}`);
});

test("with fewer than eight full months the month cycle waits for data and sends nothing", () => {
  const month = find(measureFactors(shopDays({ weeks: 24, shape: (row) => [1.15, 1, 0.88][phaseOf(row.day)] }), "2026-11-20"), "MONTH_CYCLE");
  assert.deepEqual([month.status, month.waitingFor, month.required.occasions], ["WAITING", "DATA", 8]);
  assert.ok(month.evidence.occasions < 8);
  assert.equal(month.values, undefined);
});

test("a weekend the model underrates is not read as a busy phase of the month, even where phases hold unequal weekends", () => {
  // No month cycle at all, weekends sell 40% above the forecast; some phases hold four weekend days, others two.
  const days = shopDays({ weeks: 44, shape: (row) => (row.weekday >= 5 ? 1.4 : 1) });
  const month = find(measureFactors(days, "2027-04-15"), "MONTH_CYCLE");
  assert.ok(month.values.every((value) => Math.abs(value - 1) < 0.02), `got ${month.values}`);
  assert.notEqual(month.status, "READY");
});

test("phases are compared on the weekdays they share: a phase missing its weekends is not thereby a slow phase", () => {
  // Weekends sell 40% above the forecast; early-month Sundays are never ordinary (a promotion every time).
  const sundayPromo = (row) => (row.weekday === 6 && phaseOf(row.day) === 0 ? { plannedDiscount: 0.2, actualDiscount: 0.2, promotionId: `p-${row.day}` } : {});
  const days = shopDays({ weeks: 44, shape: (row) => (row.weekday >= 5 ? 1.4 : 1), tag: sundayPromo });
  const month = find(measureFactors(days, "2027-04-15"), "MONTH_CYCLE");
  assert.ok(month.evidence.occasions >= 8, `months ${month.evidence.occasions}`);
  assert.ok(month.values.every((value) => Math.abs(value - 1) < 0.02), `got ${month.values}`);
  // With three weekdays lost from a phase too few remain in common, and no month counts.
  const thin = shopDays({ weeks: 44, tag: (row) => (row.weekday >= 4 && phaseOf(row.day) === 0 ? { plannedDiscount: 0.2, actualDiscount: 0.2, promotionId: `p-${row.day}` } : {}) });
  const none = find(measureFactors(thin, "2027-04-15"), "MONTH_CYCLE");
  assert.deepEqual([none.status, none.evidence.occasions], ["WAITING", 0]);
});

test("double days and fixed public holidays are left out of the month cycle", () => {
  // Only the double days and 1/1 sell three times the forecast; nothing else moves.
  const special = (day) => day.slice(5, 7) === day.slice(8, 10) || day.endsWith("-01-01");
  const month = find(measureFactors(shopDays({ weeks: 44, shape: (row) => (special(row.day) ? 3 : 1) }), "2027-04-15"), "MONTH_CYCLE");
  assert.ok(month.values.every((value) => Math.abs(value - 1) < 0.01), `got ${month.values}`);
});

test("the month's phases average 1 weighted by their days after clamping", () => {
  const values = boundedNormalize([1.4, 1, 0.7], 0.8, 1.2, PHASE_DAYS);
  assert.ok(values.every((value) => value >= 0.8 && value <= 1.2), `got ${values}`);
  assert.ok(Math.abs(weightedMean(values) - 1) < 1e-9);
});

test("a factor that passes its own check is still not used when the forecast as served would not get closer", () => {
  // Promotions lift 40% over each week's own level. In the newest promotion weeks (6 and 8) the whole shop sold 28% less and
  // the level correction of that time had not followed: the forecast as served was then already right on promotion days.
  const days = (scaleThen) => shopDays({
    products: 8, weeks: 10,
    tag: (row, w) => ({
      ...(w % 2 === 0 && row.day <= addDays(row.asOf, 3) ? { plannedDiscount: 0.2, actualDiscount: 0.2, promotionId: `promo-${w}` } : {}),
      ...(w === 6 || w === 8 ? { scale: scaleThen } : {}),
    }),
    shape: (row, w) => (row.actualDiscount > 0 ? 1.4 : 1) * (w === 6 || w === 8 ? 0.72 : 1),
  });
  const lagging = find(measureFactors(days(1), "2026-08-20"), "PROMOTION", { scope: "SHOP" });
  assert.ok(lagging.check.after < lagging.check.before, "its own check, against each week's own level, still passes");
  assert.deepEqual([lagging.status, lagging.rejectedBy], ["NOT_HELPFUL", "SYSTEM"]);
  assert.ok(lagging.systemCheck.after >= lagging.systemCheck.before * 0.95, JSON.stringify(lagging.systemCheck));
  assert.equal(adjustmentsOf({ factors: [lagging] }, ["v0"]).size, 0, "a factor that failed the whole check is not sent");
  // Once the level correction had followed the drop, the same promotions make the forecast as served closer.
  const followed = find(measureFactors(days(0.72), "2026-08-20"), "PROMOTION", { scope: "SHOP" });
  assert.equal(followed.status, "READY");
  assert.equal(followed.rejectedBy, undefined);
  assert.ok(followed.systemCheck.after < followed.systemCheck.before * 0.95, JSON.stringify(followed.systemCheck));
});

test("factors are taken up in order, the weekday pattern first, each checked on the forecast as served", () => {
  // The level is right overall; weekends sell 30% more and weekdays 12% less than the model spread them.
  const result = measureFactors(shopDays({ weeks: 12, shape: (row) => (row.weekday >= 5 ? 1.3 : 0.88) }), "2026-09-01");
  const weekday = find(result, "WEEKDAY");
  assert.equal(weekday.status, "READY");
  assert.ok(weekday.systemCheck && weekday.systemCheck.after < weekday.systemCheck.before, JSON.stringify(weekday.systemCheck));
  assert.deepEqual(result.factors.slice(0, 2).map((factor) => factor.key), ["WEEKDAY", "MONTH_CYCLE"]);
});

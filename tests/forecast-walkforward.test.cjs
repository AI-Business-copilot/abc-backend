require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { walkForward, dayMultiplier, mean28, intervalCoverage, dayKind } = require("../src/modules/ai-forecast/forecast-walkforward");
const { addDays } = require("../src/modules/ai-insights/snapshot/build-snapshot");

const FIRST = "2026-06-07";
const weekdayOf = (day) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

/** Ten weekly forecasts of eight products at 2 a day; every other week the first three days are a 20% promotion that sold 1.4x. */
function evidenceOf({ weeks = 10, products = 8, served = {} } = {}) {
  const days = [];
  const sales = new Map();
  for (let p = 0; p < products; p++) {
    const record = { firstDay: addDays(FIRST, -30), sales: [], stockout: [] };
    for (let i = 0; i < 30 + 7 * weeks + 1; i++) { record.sales.push(2); record.stockout.push(false); }
    for (let w = 0; w < weeks; w++) {
      const asOf = addDays(FIRST, 7 * w);
      for (let step = 1; step <= 7; step++) {
        const day = addDays(asOf, step);
        const promo = w % 2 === 0 && step <= 3;
        const actual = promo ? 2.8 : 2;
        record.sales[30 + 7 * w + step] = actual;
        days.push({
          block: `v${p}|${asOf}`, variantId: `v${p}`, segments: {}, asOf, day, weekday: weekdayOf(day), predicted: 2, factor: served.factor ?? 1,
          scale: served.scale ?? 1, actual, plannedDiscount: promo ? 0.2 : 0, actualDiscount: promo ? 0.2 : 0, promotionId: promo ? `promo-${w}` : null, events: [],
        });
      }
    }
    sales.set(`v${p}`, record);
  }
  return { measuredAt: addDays(FIRST, 7 * weeks), days, behaviour: undefined, sales };
}

test("each week is forecast again with only the factors learned from weeks ended before it, and scored by kind of day", () => {
  const report = walkForward(evidenceOf());
  assert.equal(report.weeks, 80);
  assert.equal(report.products, 8);
  assert.equal(report.sold.ALL, report.sold.ORDINARY + report.sold.PROMOTION);
  // The model missed every promotion; the promotion factor, once learned, closes part of the gap and leaves ordinary days alone.
  assert.ok(report.error.MODEL.PROMOTION > 0.25);
  assert.ok(report.error.FACTORS.PROMOTION < report.error.MODEL.PROMOTION, JSON.stringify(report.error));
  assert.equal(report.error.FACTORS.ORDINARY, 0);
  assert.equal(report.error.MEAN_28.ORDINARY > 0, true);
  // The first weeks had nothing to learn from, so the later the weeks the closer.
  const late = walkForward(evidenceOf(), { from: addDays(FIRST, 7 * 6) });
  assert.ok(late.error.FACTORS.PROMOTION < report.error.FACTORS.PROMOTION);
  assert.equal(late.from, addDays(FIRST, 7 * 6));
});

test("the forecast as served then is read back with its factors and level", () => {
  const report = walkForward(evidenceOf({ served: { factor: 1.1, scale: 1.2 } }));
  assert.ok(Math.abs(report.bias.SERVED_THEN - ((2 * 1.1 * 1.2 * 560) / report.sold.ALL - 1)) < 0.002);
  assert.ok(report.bias.MODEL < 0);
});

test("the factors are applied as the forecast service applies them", () => {
  const day = { weekday: 5, plannedDiscount: 0.2, events: [{ group: "gift", phase: "BUILDUP" }] };
  const adjustments = { weekday: [1, 1, 1, 1, 1, 1.2, 1], promotion: 1.3, events: { gift: { buildup: 1.4 } }, overlaps: { gift: { buildup: 0.8 } } };
  assert.ok(Math.abs(dayMultiplier(adjustments, day) - 1.2 * 1.3 * 1.4 * 0.8) < 1e-9);
  assert.equal(dayMultiplier({ ...adjustments, overlaps: undefined }, day), 2); // 2.18, kept within the service's bounds
  assert.ok(Math.abs(dayMultiplier({ ...adjustments, weekday: undefined }, day) - 1.3 * 1.4 * 0.8) < 1e-9);
  assert.ok(Math.abs(dayMultiplier(adjustments, { ...day, plannedDiscount: 0.03 }) - 1.2 * 1.4) < 1e-9);
  assert.equal(dayMultiplier(undefined, day), 1);
  // The month's phase goes on top of the weekday: days 1–10, 11–20, 21 to the end.
  const plainDay = { weekday: 5, plannedDiscount: 0, events: [] };
  const month = { weekday: [1, 1, 1, 1, 1, 1.2, 1], month_cycle: [1.1, 1, 0.9] };
  assert.ok(Math.abs(dayMultiplier(month, { ...plainDay, day: "2026-12-05" }) - 1.2 * 1.1) < 1e-9);
  assert.ok(Math.abs(dayMultiplier(month, { ...plainDay, day: "2026-12-20" }) - 1.2) < 1e-9);
  assert.ok(Math.abs(dayMultiplier(month, { ...plainDay, day: "2026-12-31" }) - 1.2 * 0.9) < 1e-9);
  assert.equal(dayKind({ plannedDiscount: 0, actualDiscount: 0.3, events: day.events }), "PROMO_EVENT");
  assert.equal(dayKind({ plannedDiscount: 0, actualDiscount: 0, events: [] }), "ORDINARY");
});

test("the 28-day mean reads only days that ended in stock, and needs a week of them", () => {
  const record = { firstDay: "2026-01-01", sales: Array(40).fill(3), stockout: Array(40).fill(false) };
  record.sales[39] = 30; record.stockout[39] = true;
  assert.equal(mean28(record, "2026-02-09"), 3);
  assert.equal(mean28({ ...record, stockout: Array(40).fill(true) }, "2026-02-09"), null);
  assert.equal(mean28(undefined, "2026-02-09"), null);
});

test("the expected range is judged by how often sales fell inside it, and on which side they missed", () => {
  const q = { p05: 5, p10: 6, p25: 8, p50: 10, p75: 12, p90: 14, p95: 16 };
  const report = intervalCoverage([
    { actual: 10, quantiles: q, special: false }, { actual: 7, quantiles: q, special: false },
    { actual: 15, quantiles: q, special: true }, { actual: 20, quantiles: q, special: true },
  ]);
  assert.deepEqual(report.bands.p10_p90.ALL, { weeks: 4, inside: 0.5, below: 0, above: 0.5 });
  assert.deepEqual(report.bands.p25_p75.ORDINARY, { weeks: 2, inside: 0.5, below: 0.5, above: 0 });
  assert.equal(report.bands.p05_p95.SPECIAL.inside, 0.5);
  assert.equal(report.bands.p10_p90.nominal, 0.8);
});

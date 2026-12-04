require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MIN_SPREAD_RECEIPTS, classifyImportance, computeSafetyStock, quantileSafetyStock, safetyDetails, serviceLevelFor,
} = require("../src/modules/ai-forecast/safety-stock");

const band = (p05, p10, p25, p50, p75, p90, p95) => ({ p05, p10, p25, p50, p75, p90, p95 });
// Demand totals of 20 / 32 / 60 over 7 / 14 / 28 days with a spread that grows with the window.
const modelForecast = (overrides = {}) => ({
  status: "OK", dailyRate: 2.2, dailySigma: 2.5, totals: { d7: 20, d14: 32, d28: 60 },
  details: {
    selectionReason: "MODEL",
    quantiles: {
      d7: band(9, 11, 15, 19, 23, 28, 32), d14: band(18, 20, 24, 30, 36, 42, 45), d28: band(36, 39, 47, 57, 66, 75, 80),
    },
  },
  ...overrides,
});
const input = (overrides = {}) => ({
  forecast: modelForecast(), leadTimeDays: 7, reviewPeriodDays: 7, baseServiceLevelPct: 90, importance: "B",
  leadTimeSpreadDays: null, leadTimeReceipts: 0, manualMin: 0, ...overrides,
});

test("the reserve covers the lead time plus the ordering cycle, not the lead time alone", () => {
  const alone = quantileSafetyStock(modelForecast(), 7, 90);
  const both = computeSafetyStock(input());
  assert.ok(Math.abs(alone - 8) < 1e-9, "p90 of 7 days (28) minus its forecast (20)");
  assert.equal(both.windowDays, 14);
  assert.ok(Math.abs(both.demandPart - 10) < 0.06, "p90 of 14 days (42) minus its forecast (32)");
  assert.ok(both.demandPart > alone);
  assert.equal(both.method, "RANGE");
  assert.equal(both.leadTimePart, 0);
  assert.equal(both.value, both.auto);
});

test("the owner's number is only a minimum: it wins when it is larger and never lowers the calculated reserve", () => {
  const high = computeSafetyStock(input({ manualMin: 15 }));
  assert.equal(high.value, 15);
  assert.equal(high.usedManual, true);
  assert.ok(high.auto < 15);
  const low = computeSafetyStock(input({ manualMin: 3 }));
  assert.equal(low.value, low.auto);
  assert.equal(low.usedManual, false);
});

test("a best seller is served one step higher and a poor one one step lower, within the levels the shop offers", () => {
  assert.equal(serviceLevelFor(90, "A"), 95);
  assert.equal(serviceLevelFor(90, "B"), 90);
  assert.equal(serviceLevelFor(90, "C"), 85);
  assert.equal(serviceLevelFor(95, "A"), 97);
  assert.equal(serviceLevelFor(99, "A"), 99);
  assert.equal(serviceLevelFor(80, "C"), 80);
  const a = computeSafetyStock(input({ importance: "A" }));
  const b = computeSafetyStock(input());
  const c = computeSafetyStock(input({ importance: "C" }));
  assert.ok(a.value > b.value && b.value > c.value);
  assert.equal(a.serviceLevelPct, 95);
  assert.equal(a.baseServiceLevelPct, 90);
});

test("above the published 95% the 95% figure is scaled instead of dropping to a rougher method", () => {
  const at95 = computeSafetyStock(input({ baseServiceLevelPct: 90, importance: "A" }));
  const at97 = computeSafetyStock(input({ baseServiceLevelPct: 95, importance: "A" }));
  assert.equal(at97.serviceLevelPct, 97);
  assert.equal(at97.method, "RANGE");
  assert.ok(Math.abs(at97.demandPart - at95.demandPart * (1.88 / 1.645)) < 0.06);
});

test("late deliveries add to the reserve only once enough receipts show how much they vary", () => {
  const few = computeSafetyStock(input({ leadTimeSpreadDays: 2, leadTimeReceipts: MIN_SPREAD_RECEIPTS - 1 }));
  assert.equal(few.leadTimeMeasured, false);
  assert.equal(few.leadTimePart, 0);
  const enough = computeSafetyStock(input({ leadTimeSpreadDays: 2, leadTimeReceipts: MIN_SPREAD_RECEIPTS }));
  const base = computeSafetyStock(input());
  assert.equal(enough.leadTimeMeasured, true);
  assert.ok(Math.abs(enough.leadTimePart - 1.28 * 2 * 2.2) < 0.06);
  assert.ok(enough.value > base.value);
  assert.ok(Math.abs(enough.auto - Math.sqrt(enough.demandPart ** 2 + enough.leadTimePart ** 2)) < 0.06, "two independent sources add in quadrature");
});

test("without a forecast range the reserve comes from the day-to-day spread of sales", () => {
  const spread = computeSafetyStock(input({ forecast: modelForecast({ details: { selectionReason: "LOW_VOLUME", quantiles: null } }) }));
  assert.equal(spread.method, "SPREAD");
  assert.ok(Math.abs(spread.demandPart - 1.28 * 2.5 * Math.sqrt(14)) < 0.06);
  const none = computeSafetyStock(input({ forecast: modelForecast({ dailySigma: 0, details: undefined }) }));
  assert.equal(none.value, 0);
});

test("the numbers are flat fields so they can be stored with a suggestion", () => {
  const flat = safetyDetails(computeSafetyStock(input({ manualMin: 15, leadTimeSpreadDays: 2, leadTimeReceipts: 6 })));
  for (const value of Object.values(flat)) assert.ok(value === null || ["number", "string", "boolean"].includes(typeof value));
  assert.equal(flat.safetyStock, 15);
  assert.equal(flat.safetyUsedManual, true);
  assert.equal(flat.importance, "B");
  assert.equal(flat.leadTimeMeasured, true);
});

test("products are ranked by profit: the first 70% of it is A, up to 90% is B, the rest C, and a product earning nothing is C", () => {
  const rows = [
    { variantId: "p1", profit: 500, units: 50 }, { variantId: "p2", profit: 200, units: 20 }, { variantId: "p3", profit: 100, units: 10 },
    { variantId: "p4", profit: 100, units: 10 }, { variantId: "p5", profit: 60, units: 6 }, { variantId: "p6", profit: 40, units: 4 },
    { variantId: "loss", profit: -5, units: 3 }, { variantId: "idle", profit: 0, units: 0 },
  ];
  const result = classifyImportance(rows);
  assert.deepEqual(["p1", "p2", "p3", "p4", "p5", "p6", "loss"].map((id) => result.get(id)), ["A", "A", "B", "B", "C", "C", "C"]);
  assert.equal(result.has("idle"), false, "no sales, nothing to rank");
});

test("a shop with too few profitable products keeps them all at B, since a ranking of a few says nothing", () => {
  const result = classifyImportance([{ variantId: "a", profit: 900, units: 9 }, { variantId: "b", profit: 100, units: 1 }, { variantId: "c", profit: -1, units: 1 }]);
  assert.equal(result.get("a"), "B");
  assert.equal(result.get("b"), "B");
  assert.equal(result.get("c"), "C");
});

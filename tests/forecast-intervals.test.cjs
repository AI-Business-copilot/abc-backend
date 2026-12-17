require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { measureIntervals, scaleBand, calibrateQuantiles, quantileLoss, INTERVAL_RULES } = require("../src/modules/ai-forecast/forecast-intervals");
const { intervalWeeksOf } = require("../src/modules/ai-forecast/forecast-factors.service");
const { intervalWalkForward } = require("../src/modules/ai-forecast/forecast-walkforward");
const { addDays } = require("../src/modules/ai-insights/snapshot/build-snapshot");

// A range around 10 whose sides the service drew at the quantiles of a normal with sd 3.
const BAND = { p05: 5.07, p10: 6.16, p25: 7.98, p50: 10, p75: 12.02, p90: 13.84, p95: 14.93 };
const Z = [-1.645, -1.282, -0.674, 0, 0.674, 1.282, 1.645];

/** Weeks whose sales spread `spread` times as wide as the range says: sales at evenly spaced quantiles of that normal. */
function weeksOf(count, { spread = 1, special = false, start = "2026-06-01" } = {}) {
  const weeks = [];
  for (let i = 0; i < count; i++) {
    const u = (i % 50 + 0.5) / 50;
    // Inverse normal by bisection, enough for a test.
    let lo = -5, hi = 5;
    for (let k = 0; k < 60; k++) { const mid = (lo + hi) / 2; (0.5 * (1 + erf(mid / Math.SQRT2)) < u) ? lo = mid : hi = mid; }
    weeks.push({ asOf: addDays(start, Math.floor(i / 10) * 7), actual: Math.max(0, 10 + 3 * spread * lo), quantiles: { ...BAND }, special });
  }
  return weeks;
}
function erf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}

test("a range too narrow for weeks with a promotion or event is widened, one that fits is left alone", () => {
  const result = measureIntervals([...weeksOf(200, { spread: 1.5, special: true }), ...weeksOf(200, { spread: 1 })]);
  assert.equal(result.SPECIAL.status, "READY");
  assert.ok(result.SPECIAL.scales.p90 > 1.3 && result.SPECIAL.scales.p10 > 1.3, JSON.stringify(result.SPECIAL.scales));
  assert.ok(result.SPECIAL.coverage80 < 0.7);
  assert.ok(result.SPECIAL.check.after < result.SPECIAL.check.before);
  assert.ok(result.SPECIAL.check.coverageAfter > result.SPECIAL.check.coverageBefore);
  assert.equal(result.ORDINARY.status, "NO_CHANGE");
});

test("a range too wide is narrowed; too few weeks wait and change nothing", () => {
  const wide = measureIntervals(weeksOf(200, { spread: 0.6 }));
  assert.equal(wide.ORDINARY.status, "READY");
  assert.ok(wide.ORDINARY.scales.p90 < 0.85);
  const few = measureIntervals(weeksOf(INTERVAL_RULES.minWeeks - 1, { spread: 1.5, special: true }));
  assert.deepEqual([few.SPECIAL.status, few.SPECIAL.waitingFor, few.SPECIAL.scales], ["WAITING", "DATA", null]);
  assert.equal(few.ORDINARY.weeks, 0);
});

test("scaling keeps the median and the order of the quantiles, and never goes below zero", () => {
  const scaled = scaleBand(BAND, { p05: 2.5, p10: 0.5, p25: 1, p75: 2, p90: 0.5, p95: 1 });
  assert.equal(scaled.p50, 10);
  assert.equal(scaled.p05, 0); // 10 - 2.5 x 4.93 is below zero
  assert.equal(scaled.p75, 14.04);
  assert.ok(scaled.p90 >= scaled.p75 && scaled.p95 >= scaled.p90 && scaled.p10 >= scaled.p05);
  assert.deepEqual(scaleBand(BAND, null), BAND);
  assert.ok(quantileLoss(weeksOf(100, { spread: 1.5 }), { p05: 1.5, p10: 1.5, p25: 1.5, p75: 1.5, p90: 1.5, p95: 1.5 })
    < quantileLoss(weeksOf(100, { spread: 1.5 }), null));
});

test("each window of the next forecast takes the calibration of its own kind of week", () => {
  const calibration = measureIntervals([...weeksOf(200, { spread: 1.5, special: true }), ...weeksOf(200, { spread: 1 })]);
  const quantiles = { d7: BAND, d14: { ...BAND }, d28: { ...BAND } };
  // A promotion on day 10: the first week is ordinary, the 14 and 28 days are special.
  const result = calibrateQuantiles(quantiles, calibration, (days) => days >= 10);
  assert.deepEqual(result.strata, { d7: "ORDINARY", d14: "SPECIAL", d28: "SPECIAL" });
  assert.deepEqual(result.quantiles.d7, BAND);
  assert.ok(result.quantiles.d14.p90 > BAND.p90);
  assert.equal(calibrateQuantiles(quantiles, calibration, () => false), null, "nothing moves: nothing is kept");
  assert.equal(calibrateQuantiles(quantiles, null, () => true), null);
});

test("the weeks it learns from are whole judged weeks, with the range the service gave", () => {
  const day = (asOf, step, extra = {}) => ({ block: `v|${asOf}`, variantId: "v", asOf, day: addDays(asOf, step), actual: 2, plannedDiscount: 0, events: [], ...extra });
  const days = [
    ...[1, 2, 3, 4, 5, 6, 7].map((step) => day("2026-06-01", step, step === 3 ? { plannedDiscount: 0.2 } : {})),
    ...[1, 2, 3, 4, 5, 6].map((step) => day("2026-06-08", step)), // a stockout day dropped: not whole
    ...[1, 2, 3, 4, 5, 6, 7].map((step) => day("2026-06-15", step)),
  ];
  const judged = { byModel: true, dailyRates: Array(28).fill(2), scale: 1 };
  const other = { p05: 0, p10: 1, p25: 2, p50: 3, p75: 4, p90: 5, p95: 6 };
  const forecasts = new Map([["v", [
    // Of two forecasts made on one day, the one the days were judged by: a fallback forecast is never judged.
    { asOf: "2026-06-01", serviceBand7: other, ...judged, byModel: false }, { asOf: "2026-06-01", serviceBand7: BAND, ...judged },
    { asOf: "2026-06-08", serviceBand7: BAND, ...judged }, { asOf: "2026-06-15", serviceBand7: undefined, ...judged },
  ]]]);
  assert.deepEqual(intervalWeeksOf(days, forecasts), [{ asOf: "2026-06-01", actual: 14, quantiles: BAND, special: true }]);
});

test("walked forward, each week is calibrated only from weeks that had ended before it", () => {
  const weeks = weeksOf(400, { spread: 1.5, special: true });
  const walk = intervalWalkForward(weeks);
  assert.ok(walk.moved > 0 && walk.moved < weeks.length, `moved ${walk.moved}`);
  assert.ok(walk.loss.SPECIAL.after < walk.loss.SPECIAL.before);
  assert.ok(walk.after.bands.p10_p90.SPECIAL.inside > walk.before.bands.p10_p90.SPECIAL.inside);
});

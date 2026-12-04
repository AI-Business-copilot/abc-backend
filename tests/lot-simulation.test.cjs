const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");
const { rateAt, segmentRates, simulateLot, startDays, buildLotScenarios } = require("../src/modules/business-data/lot-simulation.ts");

const flat = (rate) => [rate, rate, rate];
const level = (discountPercent, mid, spread = 0.5) => ({ discountPercent, mid, low: mid.map((v) => v * (1 - spread)), high: mid.map((v) => v * (1 + spread)) });
const input = (overrides = {}) => ({
  daysToExpiry: 20, targetId: "A", baseline: flat(2),
  lots: [{ id: "A", quantity: 100, expiresInDays: 20 }],
  levels: [level(20, flat(4)), level(40, flat(8))],
  ...overrides,
});

test("segment rates come from the units expected over 7, 14 and 28 days and never go negative", () => {
  assert.deepEqual(segmentRates({ d7: 14, d14: 42, d28: 112 }), [2, 4, 5]);
  assert.deepEqual(segmentRates({ d7: 14, d14: 10, d28: 8 }), [2, 0, 0]);
  assert.deepEqual([rateAt([1, 2, 3], 1), rateAt([1, 2, 3], 7), rateAt([1, 2, 3], 8), rateAt([1, 2, 3], 14), rateAt([1, 2, 3], 15), rateAt([1, 2, 3], 90)], [1, 1, 2, 2, 3, 3]);
});

test("without a discount the lot sells at the normal pace and the rest is left on the expiry day", () => {
  const outcome = simulateLot(input(), null, 1, "mid");
  assert.deepEqual(outcome, { fullPriceUnits: 40, discountedUnits: 0, leftover: 60 });
});

test("a discount lifts sales and every unit sold during it is at the discount", () => {
  const outcome = simulateLot(input(), input().levels[0], 1, "mid");
  assert.deepEqual(outcome, { fullPriceUnits: 0, discountedUnits: 80, leftover: 20 });
  const sells = simulateLot(input(), input().levels[1], 1, "mid");
  assert.deepEqual(sells, { fullPriceUnits: 0, discountedUnits: 100, leftover: 0 }, "the lot cannot sell more than it holds");
});

test("a discount that starts later sells at the full price until then", () => {
  const outcome = simulateLot(input(), input().levels[0], 11, "mid");
  assert.deepEqual(outcome, { fullPriceUnits: 20, discountedUnits: 40, leftover: 40 });
});

test("the lift is the model's low and high cases", () => {
  const run = (which) => simulateLot(input(), input().levels[0], 1, which).discountedUnits;
  assert.deepEqual([run("low"), run("mid"), run("high")], [40, 80, 100]);
});

test("a lot behind an earlier one does not sell until the earlier one is gone, so an early discount does nothing", () => {
  const behind = input({ lots: [{ id: "E", quantity: 30, expiresInDays: 12 }, { id: "A", quantity: 100, expiresInDays: 20 }] });
  // 30 units of E at 2 a day last 15 days, but E expires on day 12, so after that A is the lot being sold.
  const none = simulateLot(behind, null, 1, "mid");
  assert.deepEqual(none, { fullPriceUnits: 16, discountedUnits: 0, leftover: 84 });
  // With the discount from day 1, the lift only starts on day 13, when A is first in line: 8 days at 4 a day.
  const early = simulateLot(behind, behind.levels[0], 1, "mid");
  assert.deepEqual(early, { fullPriceUnits: 0, discountedUnits: 32, leftover: 68 });
});

test("when the earlier lot sells out first, the discounted lot gets the lift from that day", () => {
  const behind = input({ lots: [{ id: "E", quantity: 10, expiresInDays: 19 }, { id: "A", quantity: 100, expiresInDays: 20 }] });
  // E is gone after day 5 (2 a day); A then sells at 4 a day from day 6 to day 20 (15 days = 60 units), all at the discount.
  const outcome = simulateLot(behind, behind.levels[0], 1, "mid");
  assert.equal(outcome.fullPriceUnits, 0);
  assert.equal(outcome.discountedUnits, 60);
  assert.equal(outcome.leftover, 40);
});

test("start days are tomorrow, and the time the lot has its discount threshold left when that leaves a week before the handling mark", () => {
  assert.deepEqual(startDays(100, 90, 30), [1, 10]);
  assert.deepEqual(startDays(45, 90, 30), [1], "the discount threshold has already passed");
  assert.deepEqual(startDays(110, 90, 30), [1, 20]);
  assert.deepEqual(startDays(35, 20, 30), [1], "later than that would leave under a week to the mark");
  assert.deepEqual(startDays(30, 90, 30), [], "the lot is already at the mark, so there is no promotion phase");
  assert.deepEqual(startDays(10, 90, 30), []);
});

test("the promotion phase stops at the handling mark, where what is left is handed to the second phase", () => {
  const long = input({ daysToExpiry: 50, lots: [{ id: "A", quantity: 500, expiresInDays: 50 }], levels: [level(20, flat(4))] });
  // 20 days of promotion (the mark is day 20 with 30 days left) at 4 a day: 80 units sold, 420 left at the mark.
  const toMark = simulateLot(long, long.levels[0], 1, "mid", 20);
  assert.deepEqual(toMark, { fullPriceUnits: 0, discountedUnits: 80, leftover: 420 });
  const toExpiry = simulateLot(long, long.levels[0], 1, "mid");
  assert.equal(toExpiry.discountedUnits, 200, "without a mark the discount would run to the expiry day");
});

test("the scenarios hold doing nothing to expiry, no discount to the mark, and every level at every start", () => {
  const long = { ...input({ daysToExpiry: 110, lots: [{ id: "A", quantity: 500, expiresInDays: 110 }] }), discountDays: 90, clearanceDays: 30 };
  const { baseline, markDay, noPromotion, scenarios } = buildLotScenarios(long);
  assert.equal(markDay, 80);
  assert.equal(baseline.mid.discountedUnits, 0);
  assert.equal(baseline.mid.fullPriceUnits, 220, "doing nothing sells at 2 a day to the expiry day");
  assert.deepEqual([noPromotion.id, noPromotion.mid.fullPriceUnits, noPromotion.mid.leftover], ["none-mark", 160, 340]);
  assert.deepEqual(scenarios.map((s) => [s.id, s.startDay, s.windowDays, s.extrapolated]), [
    ["d20-s1", 1, 80, true], ["d40-s1", 1, 80, true], ["d20-s20", 20, 61, true], ["d40-s20", 20, 61, true],
  ]);
});

test("a lot already at the handling mark has no promotion phase, only what doing nothing would do", () => {
  const near = buildLotScenarios({ ...input({ daysToExpiry: 25, lots: [{ id: "A", quantity: 100, expiresInDays: 25 }] }), discountDays: 90, clearanceDays: 30 });
  assert.equal(near.noPromotion, null);
  assert.deepEqual(near.scenarios, []);
  assert.equal(near.baseline.mid.fullPriceUnits, 50);
});

test("a lot with no stock or one that is not in the list sells nothing", () => {
  assert.deepEqual(simulateLot(input({ targetId: "missing" }), null, 1, "mid"), { fullPriceUnits: 0, discountedUnits: 0, leftover: 0 });
  assert.deepEqual(simulateLot(input({ lots: [{ id: "A", quantity: 0, expiresInDays: 20 }] }), null, 1, "mid"), { fullPriceUnits: 0, discountedUnits: 0, leftover: 0 });
});

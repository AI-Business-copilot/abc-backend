const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");
const { rateAt, segmentRates, simulateLot, startDays, buildLotScenarios, moneyOf, pickRecommended } = require("../src/modules/business-data/lot-simulation.ts");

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

test("an earlier lot leaves the shelf at its own handling mark, so the next lot starts selling then", () => {
  const lots = [{ id: "E", quantity: 30, expiresInDays: 12 }, { id: "A", quantity: 100, expiresInDays: 50 }];
  // E sells days 1-7 (its mark is 5 days before day 12), then A sells from day 8 to day 45, its own mark: 38 days at 2 a day.
  assert.deepEqual(simulateLot(input({ daysToExpiry: 50, lots, clearanceDays: 5 }), null, 1, "mid", 45), { fullPriceUnits: 76, discountedUnits: 0, leftover: 24 });
  // Without a mark E would sell to its expiry day and hold A back until day 13.
  assert.deepEqual(simulateLot(input({ daysToExpiry: 50, lots }), null, 1, "mid", 45), { fullPriceUnits: 66, discountedUnits: 0, leftover: 34 });
});

test("money: takings, what the discount gives away, and what is left at the mark returned for a refund or written off", () => {
  const lot = { price: 100, cost: 60, quantity: 500, refundPct: 50 };
  assert.deepEqual(moneyOf({ fullPriceUnits: 38, discountedUnits: 244, leftover: 218 }, 20, lot), { revenue: 23320, discountGiven: 4880, refund: 6540, returnedUnits: 218, writeOff: 6540, result: -140 });
  assert.deepEqual(moneyOf({ fullPriceUnits: 38, discountedUnits: 244, leftover: 218 }, 20, { ...lot, refundCap: 100 }), { revenue: 23320, discountGiven: 4880, refund: 3000, returnedUnits: 100, writeOff: 10080, result: -3680 });
  assert.deepEqual(moneyOf({ fullPriceUnits: 160, discountedUnits: 0, leftover: 340 }, 0, { ...lot, refundPct: null }), { revenue: 16000, discountGiven: 0, refund: 0, returnedUnits: 0, writeOff: 20400, result: -14000 });
});

const long = (overrides = {}) => ({
  ...input({ daysToExpiry: 110, lots: [{ id: "A", quantity: 500, expiresInDays: 110 }] }),
  discountDays: 90, clearanceDays: 30, price: 100, cost: 60, quantity: 500, refundPct: 50, ...overrides,
});

test("the one baseline keeps the price to the handling mark, then every level runs at every start, each with its money", () => {
  const { markDay, noPromotion, scenarios } = buildLotScenarios(long());
  assert.equal(markDay, 80);
  assert.deepEqual([noPromotion.id, noPromotion.mid.fullPriceUnits, noPromotion.mid.leftover], ["none", 160, 340]);
  assert.deepEqual([noPromotion.mid.revenue, noPromotion.mid.refund, noPromotion.mid.result], [16000, 10200, -3800], "what is left at the mark goes back for half its cost");
  assert.deepEqual(scenarios.map((s) => [s.id, s.startDay, s.windowDays, s.extrapolated, s.mid.leftover, s.mid.result]), [
    ["d20-s1", 1, 80, true, 180, 1000], ["d40-s1", 1, 80, true, 0, 0], ["d20-s20", 20, 61, true, 218, -140], ["d40-s20", 20, 61, true, 0, 1520],
  ]);
  assert.equal(pickRecommended(noPromotion, scenarios, true), "d40-s20", "the best expected result that beats keeping the price");
  assert.equal(pickRecommended(noPromotion, scenarios, false), null, "a model that does not respond to price advises no discount");
});

test("no discount is advised when none beats keeping the price, and a tie goes to the smaller discount", () => {
  const base = { id: "none", discountPercent: 0, startDay: 1, mid: { result: 100 } };
  const option = (id, discountPercent, startDay, result) => ({ id, discountPercent, startDay, mid: { result } });
  assert.equal(pickRecommended(base, [option("a", 20, 1, 100), option("b", 30, 1, 50)], true), null);
  assert.equal(pickRecommended(base, [option("a", 30, 1, 500), option("b", 20, 1, 500), option("c", 20, 10, 500)], true), "c");
  assert.equal(pickRecommended(null, [option("a", 20, 1, 500)], true), null);
});

test("a quarantined lot loses all the cost of what is left, so discounting pays off sooner", () => {
  const { noPromotion, scenarios } = buildLotScenarios(long({ refundPct: null }));
  assert.deepEqual([noPromotion.mid.refund, noPromotion.mid.writeOff, noPromotion.mid.result], [0, 20400, -14000]);
  assert.equal(pickRecommended(noPromotion, scenarios, true), "d40-s20");
});

test("a lot already at the handling mark has no promotion phase", () => {
  const near = buildLotScenarios(long({ daysToExpiry: 25, lots: [{ id: "A", quantity: 100, expiresInDays: 25 }] }));
  assert.equal(near.noPromotion, null);
  assert.deepEqual(near.scenarios, []);
});

test("a lot with no stock or one that is not in the list sells nothing", () => {
  assert.deepEqual(simulateLot(input({ targetId: "missing" }), null, 1, "mid"), { fullPriceUnits: 0, discountedUnits: 0, leftover: 0 });
  assert.deepEqual(simulateLot(input({ lots: [{ id: "A", quantity: 0, expiresInDays: 20 }] }), null, 1, "mid"), { fullPriceUnits: 0, discountedUnits: 0, leftover: 0 });
});

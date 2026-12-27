require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");

const { openingStock, projectSellableLevels, undatedStock } = require("../src/modules/ai-forecast/sellable-stock");
const { projectStockLevels } = require("../src/modules/ai-forecast/stockout");
const { suggestReplenishment } = require("../src/modules/ai-forecast/replenishment");
const { detectStockoutRisk } = require("../src/modules/ai-insights/rules/stockout-risk");
const { detectLowStock } = require("../src/modules/ai-insights/rules/low-stock");
const { DEFAULT_SETTINGS } = require("../src/modules/ai-insights/settings");
const { addDays } = require("../src/modules/ai-insights/snapshot/build-snapshot");

const TODAY = "2026-01-10";
// The shop's mark is 30 days before expiry: a lot expiring in `days` sells for `days - 30` days.
const lot = (qty, days, extra = {}) => ({ lotItemId: `l${qty}-${days}`, lotNumber: `L${days}`, expirationDate: addDays(TODAY, days), quantity: qty, alertDaysBefore: 30, status: "HEALTHY", ...extra });
const variant = (overrides = {}) => ({ variantId: "v", sku: "S", stockAvailable: 0, safetyStockQty: 0, lots: [], incoming: [], leadTimeDays: 7, ...overrides });
const close = (actual, expected) => assert.deepEqual(actual.map((value) => Math.round(value * 1e6) / 1e6), expected.map((value) => Math.round(value * 1e6) / 1e6));

test("without lots the walk is the plain walk of all the stock, figure for figure", () => {
  const rateSets = [2, [...Array(7).fill(1), ...Array(21).fill(4)], [0, 3, 0.5, 2.25, ...Array(24).fill(1.75)]];
  const arrivalSets = [[], [{ offset: 2, qty: 10 }, { offset: 9, qty: 5 }]];
  for (const stock of [0, 5, 20, 60]) for (const rates of rateSets) for (const arrivals of arrivalSets) {
    const plain = projectStockLevels(stock, rates, arrivals);
    const walk = projectSellableLevels(undatedStock(stock), rates, arrivals);
    assert.deepEqual(walk.levels, plain.levels);
    assert.deepEqual(walk.unmet, plain.unmet);
    assert.equal(walk.stockoutOffset, plain.stockoutOffset);
    assert.ok(walk.writeOff.every((value) => value === 0));
  }
  // A product with lots that are all far from their mark starts with all its stock too.
  assert.deepEqual(openingStock(variant({ stockAvailable: 30, lots: [lot(30, 400)] }), TODAY), { lots: [{ qty: 30, sellDays: 370 }], undated: 0, sellableNow: 30, atMarkUnits: 0 });
});

test("lots at or past their mark, expired, unusable or quarantined are left out once, and only once", () => {
  const v = variant({
    // stockAvailable holds the usable lots that have not expired (10 + 7 + 12) and 4 units outside lots.
    stockAvailable: 33,
    lots: [
      lot(10, 20), // past its mark (20 days left, mark at 30)
      lot(7, 30), // reaches its mark today
      lot(12, 35), // sells 5 more days
      lot(6, 0), // expires today: already out of stockAvailable
      lot(50, 300, { status: "QUARANTINED" }),
      lot(9, 300, { status: "UNUSABLE" }),
    ],
  });
  const opening = openingStock(v, TODAY);
  assert.deepEqual(opening, { lots: [{ qty: 12, sellDays: 5 }], undated: 4, sellableNow: 16, atMarkUnits: 17 });
  const walk = projectSellableLevels(opening, 1, []);
  // 5 of the 12 sell before the mark; the 7 left go on day 5, and nothing else is taken out on any day.
  assert.deepEqual(walk.writeOff.slice(0, 7), [0, 0, 0, 0, 0, 7, 0]);
  assert.equal(walk.writeOff.reduce((sum, value) => sum + value, 0), 7);
  assert.deepEqual(walk.levels.slice(0, 7), [15, 14, 13, 12, 11, 3, 2]);
});

test("a lot that sells out before its mark leaves nothing to take out; one partly sold, only the rest", () => {
  const sold = projectSellableLevels({ lots: [{ qty: 12, sellDays: 5 }], undated: 0 }, 3, []);
  assert.ok(sold.writeOff.every((value) => value === 0));
  const partly = projectSellableLevels({ lots: [{ qty: 12, sellDays: 5 }], undated: 0 }, 2, []);
  assert.equal(partly.writeOff[5], 2);
  assert.equal(partly.stockoutOffset, 5);
});

test("sales come first from the lot that stops selling first", () => {
  const walk = projectSellableLevels({ lots: [{ qty: 5, sellDays: 10 }, { qty: 5, sellDays: 2 }], undated: 0 }, 2, []);
  // The lot stopping on day 2 is sold first: 1 of it is left to take out, and the other lot keeps 5 - 1.
  assert.deepEqual(walk.writeOff.slice(0, 3), [0, 0, 1]);
  assert.deepEqual(walk.levels.slice(0, 3), [8, 6, 3]);
});

test("goods arriving on the day a lot reaches its mark arrive, the lot goes, then the day's sales are met", () => {
  const walk = projectSellableLevels({ lots: [{ qty: 6, sellDays: 2 }], undated: 0 }, 1, [{ offset: 2, qty: 10 }]);
  assert.deepEqual(walk.levels.slice(0, 3), [5, 4, 9]);
  assert.deepEqual(walk.writeOff.slice(0, 3), [0, 0, 4]);
});

test("another quantity ordered now changes nothing that is taken out: the walk can be redone from the lots taken out", () => {
  const opening = openingStock(variant({ stockAvailable: 33, lots: [lot(10, 20), lot(7, 30), lot(12, 35), lot(8, 41)] }), TODAY);
  const rates = [...Array(10).fill(1.5), ...Array(18).fill(2.5)];
  const arrivals = [{ offset: 4, qty: 6 }];
  const base = projectSellableLevels(opening, rates, arrivals);
  for (const qty of [0, 1, 5, 30, 200]) for (const offset of [1, 5, 11]) {
    const order = [...arrivals, { offset, qty }].sort((a, b) => a.offset - b.offset);
    const full = projectSellableLevels(opening, rates, order);
    assert.deepEqual(full.writeOff, base.writeOff);
    let level = opening.sellableNow;
    const redone = rates.map((rate, day) => {
      for (const arrival of order) if (arrival.offset === day) level += arrival.qty;
      level -= base.writeOff[day];
      level = Math.max(0, level - rate);
      return level;
    });
    close(redone, full.levels);
  }
});

const forecast = (rate) => ({ status: "OK", dailyRate: rate, dailyRates: Array(28).fill(rate), dailySigma: 0, totals: { d14: rate * 14 }, wape: null, confidence: null });
const supply = { leadTimeDays: 7, reviewPeriodDays: 7, minOrderQty: 1, orderMultiple: 1, unitCost: 1 };
const settings = { forecast: { serviceLevelPct: 90 }, stockout: { highSlackDays: 7, mediumSlackDays: 14 }, expiry: DEFAULT_SETTINGS.expiry };

test("the suggestion counts only what can be sold: a lot past its mark is not stock, a lot reaching it in the period is not either", () => {
  // 47 of 67 are in a lot whose (supplier) mark is 45 days before expiry, with 37 days left: they are to hand back.
  const atMark = variant({
    stockAvailable: 67, safetyStockQty: 5, supply, forecast: forecast(1.5),
    lots: [lot(47, 37, { status: "WARNING", handling: { markDays: 45 } }), lot(20, 500)],
  });
  const suggestion = suggestReplenishment(atMark, TODAY, settings);
  assert.ok(suggestion);
  assert.equal(suggestion.details.sellableNow, 20);
  assert.equal(suggestion.details.atMarkUnits, 47);
  assert.equal(suggestion.details.stockWhenLands, 9.5);
  assert.equal(suggestion.stockoutDate, addDays(TODAY, 13));
  // The same stock outside lots needs nothing.
  assert.equal(suggestReplenishment(variant({ stockAvailable: 67, safetyStockQty: 5, supply, forecast: forecast(1.5) }), TODAY, settings), null);

  // 10 in a lot that stops on day 10: 5 sell by then and 5 go, inside the week the order covers (days 7-13).
  const reaching = suggestReplenishment(variant({ stockAvailable: 10, safetyStockQty: 5, supply, forecast: forecast(0.5), lots: [lot(10, 40)] }), TODAY, settings);
  assert.equal(reaching.details.stockWhenLands, 6.5);
  assert.equal(reaching.details.lotWriteOffInPeriod, 5);
  assert.equal(reaching.details.rawNeed, 3.5 + 5 - (6.5 - 5));
  assert.equal(reaching.suggestedQty, 7);
});

test("the stock-out and low-stock alerts judge the stock that can be sold", () => {
  const atMark = { lots: [lot(47, 37, { status: "WARNING", handling: { markDays: 45 } }), lot(20, 500)] };
  const snap = (v) => ({ asOf: addDays(TODAY, -1), today: TODAY, variants: [v] });
  const risky = detectStockoutRisk(snap(variant({ stockAvailable: 67, supply, forecast: forecast(1.5), ...atMark })), settings);
  assert.equal(risky.length, 1);
  assert.equal(risky[0].metrics.stockoutInDays, 13);
  assert.equal(risky[0].metrics.sellableNow, 20);
  assert.equal(risky[0].metrics.atMarkUnits, 47);
  assert.equal(detectStockoutRisk(snap(variant({ stockAvailable: 67, supply, forecast: forecast(1.5) })), settings).length, 0);

  const sales = { avgDaily30: 1.5, sold30: 45, leadTimeDays: 3, safetyStockQty: 20 };
  const low = detectLowStock(snap(variant({ stockAvailable: 67, ...sales, ...atMark })), DEFAULT_SETTINGS);
  assert.equal(low.length, 1);
  assert.equal(low[0].severity, "HIGH");
  assert.equal(low[0].metrics.sellableNow, 20);
  assert.equal(detectLowStock(snap(variant({ stockAvailable: 67, ...sales })), DEFAULT_SETTINGS).length, 0);
});

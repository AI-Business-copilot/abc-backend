require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");

const { analyze, scoreFindings, withoutLowStockCoveredBy } = require("../src/modules/ai-insights/engine.ts");
const { DEFAULT_SETTINGS, resolveSettings } = require("../src/modules/ai-insights/settings.ts");
const { detectLowStock } = require("../src/modules/ai-insights/rules/low-stock.ts");
const { detectSlowMoving } = require("../src/modules/ai-insights/rules/slow-moving.ts");
const { detectDecliningSales } = require("../src/modules/ai-insights/rules/declining-sales.ts");
const { detectOverstock } = require("../src/modules/ai-insights/rules/overstock.ts");
const { detectExpirationRisk } = require("../src/modules/ai-insights/rules/expiration-risk.ts");

const TODAY = "2026-11-14";

function variant(overrides = {}) {
  const dailySales = overrides.dailySales ?? new Array(60).fill(0);
  const last = (n) => dailySales.slice(60 - n).reduce((a, b) => a + b, 0);
  const sold30 = last(30);
  return {
    variantId: "v1",
    sku: "SKU1",
    name: "Product",
    category: "Cat",
    costPrice: 10,
    leadTimeDays: 3,
    safetyStockQty: 0,
    stockAvailable: 0,
    ageDays: 120,
    dailySales,
    sold7: last(7),
    sold14: last(14),
    sold30,
    sold60: last(60),
    avgDaily30: sold30 / 30,
    daysSinceLastSale: sold30 > 0 ? 1 : 100,
    possibleStockoutBias: false,
    lots: [],
    ...overrides,
  };
}
const snap = (...variants) => ({ asOf: "2026-11-13", today: TODAY, variants });
const steady = (perDay) => new Array(60).fill(perDay);

test("low stock: out of stock with demand is critical, healthy stock is ignored", () => {
  const out = detectLowStock(snap(variant({ dailySales: steady(2), stockAvailable: 0 })), DEFAULT_SETTINGS);
  assert.equal(out[0].severity, "CRITICAL");
  assert.equal(out[0].metrics.reorderPoint, 6);

  const ok = detectLowStock(snap(variant({ dailySales: steady(2), stockAvailable: 7 })), DEFAULT_SETTINGS);
  assert.equal(ok.length, 0);

  const below = detectLowStock(snap(variant({ dailySales: steady(2), stockAvailable: 6 })), DEFAULT_SETTINGS);
  assert.equal(below[0].severity, "MEDIUM");
});

test("low stock: no demand and no safety stock is never flagged; safety stock breach is high", () => {
  assert.equal(detectLowStock(snap(variant({ stockAvailable: 0 })), DEFAULT_SETTINGS).length, 0);
  const found = detectLowStock(snap(variant({ safetyStockQty: 5, stockAvailable: 3 })), DEFAULT_SETTINGS);
  assert.equal(found[0].severity, "HIGH");
});

test("slow moving: severity grows with days without sale and value uses cost", () => {
  const found = detectSlowMoving(
    snap(variant({ stockAvailable: 10, daysSinceLastSale: 95, costPrice: 20 })),
    DEFAULT_SETTINGS,
  );
  assert.equal(found[0].severity, "HIGH");
  assert.equal(found[0].valueAtRisk, 200);
  assert.equal(found[0].metrics.noSaleDays, DEFAULT_SETTINGS.slowMoving.noSaleDays);
  assert.equal(found[0].metrics.maxUnitsInWindow, DEFAULT_SETTINGS.slowMoving.maxUnitsInWindow);
  assert.equal(detectSlowMoving(snap(variant({ stockAvailable: 0, daysSinceLastSale: 95 })), DEFAULT_SETTINGS).length, 0);
  assert.equal(detectSlowMoving(snap(variant({ stockAvailable: 5, ageDays: 10, daysSinceLastSale: null })), DEFAULT_SETTINGS).length, 0);
});

test("declining sales: needs a base volume and a big enough drop", () => {
  const drop = [...new Array(46).fill(0), ...new Array(14).fill(0)];
  for (let i = 32; i < 46; i += 1) drop[i] = 2; // previous 14 days: 28 units
  for (let i = 46; i < 60; i += 1) drop[i] = i === 46 ? 8 : 0; // latest: 8 units, -71%
  const found = detectDecliningSales(snap(variant({ dailySales: drop, stockAvailable: 10 })), DEFAULT_SETTINGS);
  assert.equal(found[0].severity, "HIGH");
  assert.equal(found[0].reasonCode, "SALES_DROP");
  assert.equal(found[0].metrics.mediumPct, DEFAULT_SETTINGS.declining.mediumPct);
  assert.equal(found[0].metrics.highPct, DEFAULT_SETTINGS.declining.highPct);

  const stockedOut = detectDecliningSales(snap(variant({ dailySales: drop, stockAvailable: 0 })), DEFAULT_SETTINGS);
  assert.equal(stockedOut[0].reasonCode, "DECLINE_POSSIBLY_STOCKOUT");

  const small = new Array(60).fill(0);
  small[40] = 4;
  assert.equal(detectDecliningSales(snap(variant({ dailySales: small })), DEFAULT_SETTINGS).length, 0);
  assert.equal(detectDecliningSales(snap(variant({ dailySales: drop, ageDays: 20 })), DEFAULT_SETTINGS).length, 0);
});

test("overstock: ignores products without demand and computes excess against target days", () => {
  assert.equal(detectOverstock(snap(variant({ stockAvailable: 500 })), DEFAULT_SETTINGS).length, 0);
  const found = detectOverstock(snap(variant({ dailySales: steady(1), stockAvailable: 130, costPrice: 10 })), DEFAULT_SETTINGS);
  assert.equal(found[0].severity, "HIGH");
  assert.equal(found[0].metrics.excessQty, 85);
  assert.equal(found[0].valueAtRisk, 850);
  assert.equal(detectOverstock(snap(variant({ dailySales: steady(1), stockAvailable: 60 })), DEFAULT_SETTINGS).length, 0);
});

test("expiration risk: FEFO gives earlier lots first claim on demand, counted up to each lot's handling mark", () => {
  // Handling mark 30 days before expiry. 1 unit/day: lot A sells for 20 days -> 20 of 30; lot B sells for 40 days,
  // 20 of which lot A already took -> 20 of 40.
  const lots = [lotIn(70, 40, "l2"), lotIn(50, 30, "l1")];
  const found = detectExpirationRisk(snap(variant({ dailySales: steady(1), lots })), DEFAULT_SETTINGS);
  const a = found.find((f) => f.lotItemId === "l1");
  const b = found.find((f) => f.lotItemId === "l2");
  assert.deepEqual([a.metrics.sellDays, a.metrics.projectedSellableQty, a.metrics.atRiskQty], [20, 20, 10]);
  assert.deepEqual([b.metrics.sellDays, b.metrics.projectedSellableQty, b.metrics.atRiskQty], [40, 20, 20]);
  assert.equal(b.metrics.stage, "DISCOUNT");
});

const lotIn = (days, quantity, id = "x") => ({ lotItemId: id, lotNumber: id.toUpperCase(), quantity, alertDaysBefore: 30, status: "HEALTHY", expirationDate: new Date(Date.parse(`${TODAY}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10) });

test("expiration risk: stage and severity follow the days left, and the plan stage only reports a real share at risk", () => {
  const stageOf = (days, quantity, perDay = 1) => {
    const found = detectExpirationRisk(snap(variant({ dailySales: steady(perDay), lots: [lotIn(days, quantity)] })), DEFAULT_SETTINGS);
    return found[0] ? [found[0].metrics.stage, found[0].severity, found[0].suggestedAction] : null;
  };
  assert.deepEqual(stageOf(150, 300), ["PLAN", "LOW", "PROMOTE"]); // sells 120 of 300 before the mark
  assert.deepEqual(stageOf(60, 100), ["DISCOUNT", "MEDIUM", "PROMOTE"]);
  // At the mark nothing more is sold: the whole lot is quarantined, as no return terms were stated.
  assert.deepEqual(stageOf(30, 100), ["CLEARANCE", "HIGH", "QUARANTINE"]);
  assert.equal(stageOf(121, 100), null); // 9 of 100 at risk: too few to plan for
  assert.equal(stageOf(150, 130), null); // 10 of 130 at risk is under a quarter
  assert.equal(stageOf(200, 500), null); // beyond the plan window
});

test("expiration risk: at the mark a lot goes back to a supplier that takes it, and only the unrefunded cost is at risk", () => {
  const lot = (terms) => detectExpirationRisk(snap(variant({ costPrice: 100, dailySales: steady(1), lots: [{ ...lotIn(20, 50), ...terms }] })), DEFAULT_SETTINGS)[0];
  const back = lot({ returnable: true, refundPct: 60 });
  assert.deepEqual([back.reasonCode, back.suggestedAction, back.metrics.handling, back.metrics.atRiskQty, back.valueAtRisk], ["AT_HANDLING_MARK", "RETURN_TO_SUPPLIER", "RETURN", 50, 2000]);
  assert.deepEqual([back.metrics.returnable, back.metrics.refundPct], [true, 60]);
  const kept = lot({ returnable: false, refundPct: null });
  assert.deepEqual([kept.suggestedAction, kept.metrics.handling, kept.valueAtRisk], ["QUARANTINE", "QUARANTINE", 5000]);
  // Before the mark the loss already counts the refund the lot would get back.
  const early = detectExpirationRisk(snap(variant({ costPrice: 100, dailySales: steady(1), lots: [{ ...lotIn(60, 100), returnable: true, refundPct: 50 }] })), DEFAULT_SETTINGS)[0];
  assert.deepEqual([early.metrics.atRiskQty, early.valueAtRisk, early.suggestedAction], [70, 3500, "PROMOTE"]);
});

test("expiration risk: the stages follow the shop's own settings instead of the days stored on the lot", () => {
  const settings = resolveSettings({ expiry: { planDays: 365, discountDays: 120, clearanceDays: 45 } });
  const [found] = detectExpirationRisk(snap(variant({ dailySales: steady(1), lots: [lotIn(300, 1000)] })), settings);
  assert.equal(found.metrics.stage, "PLAN");
  assert.equal(found.metrics.planDays, 365);
  const [soon] = detectExpirationRisk(snap(variant({ dailySales: steady(1), lots: [lotIn(40, 100)] })), settings);
  assert.equal(soon.metrics.stage, "CLEARANCE");
  assert.equal("alertDaysBefore" in soon.metrics, false);
});

test("expiration risk: expired stock is critical, unsellable near-expiry is high, fully sellable lot is ignored", () => {
  const lots = [
    { lotItemId: "e", lotNumber: "E", expirationDate: "2026-11-10", quantity: 3, alertDaysBefore: 30, status: "UNUSABLE" },
    { lotItemId: "u", lotNumber: "U", expirationDate: "2026-11-18", quantity: 4, alertDaysBefore: 30, status: "UNUSABLE" },
    { lotItemId: "ok", lotNumber: "OK", expirationDate: "2026-12-20", quantity: 5, alertDaysBefore: 30, status: "WARNING" },
  ];
  const found = detectExpirationRisk(snap(variant({ dailySales: steady(5), lots })), DEFAULT_SETTINGS);
  assert.equal(found.find((f) => f.lotItemId === "e").severity, "CRITICAL");
  assert.equal(found.find((f) => f.lotItemId === "e").reasonCode, "EXPIRED_IN_STOCK");
  assert.equal(found.find((f) => f.lotItemId === "u").reasonCode, "UNSELLABLE_NEAR_EXPIRY");
  assert.equal(found.some((f) => f.lotItemId === "ok"), false);
});

test("expiration risk: a lot that expires today is already expired", () => {
  const lots = [{ lotItemId: "t", lotNumber: "T", expirationDate: TODAY, quantity: 2, alertDaysBefore: 30, status: "WARNING" }];
  const found = detectExpirationRisk(snap(variant({ dailySales: steady(5), lots })), DEFAULT_SETTINGS);
  assert.equal(found[0].reasonCode, "EXPIRED_IN_STOCK");
  assert.equal(found[0].severity, "CRITICAL");
});

test("expiration risk: without demand only lots inside the alert window are flagged", () => {
  const lots = [
    { lotItemId: "near", lotNumber: "N", expirationDate: "2026-12-01", quantity: 5, alertDaysBefore: 30, status: "WARNING" },
    { lotItemId: "far", lotNumber: "F", expirationDate: "2027-03-01", quantity: 5, alertDaysBefore: 30, status: "HEALTHY" },
  ];
  const found = detectExpirationRisk(snap(variant({ lots })), DEFAULT_SETTINGS);
  assert.deepEqual(found.map((f) => f.lotItemId), ["near"]);
});

test("expiration risk: a SKU with thresholds of its own is staged by them, the others by the shop's", () => {
  const own = variant({ dailySales: steady(1), lots: [lotIn(40, 100)], expiryOverride: { planDays: 90, discountDays: 60, clearanceDays: 45 } });
  const [mine] = detectExpirationRisk(snap(own), DEFAULT_SETTINGS);
  // 40 days left is past the shop's 30-day mark but inside this SKU's own 45: not yet clearance in the shop's terms, and clearance in the SKU's.
  assert.equal(mine.metrics.stage, "CLEARANCE");
  assert.equal(mine.metrics.clearanceDays, 45);
  assert.equal(mine.metrics.customThresholds, true);
  const [shop] = detectExpirationRisk(snap(variant({ dailySales: steady(1), lots: [lotIn(40, 100)] })), DEFAULT_SETTINGS);
  assert.equal(shop.metrics.stage, "DISCOUNT");
  assert.equal(shop.metrics.customThresholds, false);
  // A short-lived product: a lot with 70 days left is outside its 60-day plan window, so it is not reported yet.
  const short = variant({ dailySales: steady(1), lots: [lotIn(70, 500)], expiryOverride: { planDays: 60, discountDays: 30, clearanceDays: 14 } });
  assert.equal(detectExpirationRisk(snap(short), DEFAULT_SETTINGS).length, 0);
});

test("expiration risk: thresholds that no longer fit the shop's settings are put back in order instead of breaking the rule", () => {
  const odd = variant({ dailySales: steady(1), lots: [lotIn(50, 100)], expiryOverride: { clearanceDays: 100 } });
  const [found] = detectExpirationRisk(snap(odd), DEFAULT_SETTINGS);
  assert.deepEqual([found.metrics.planDays, found.metrics.discountDays, found.metrics.clearanceDays], [180, 90, 89]);
});

test("analyze: new products skip demand rules but still get expiry checks, and warnings are reported", () => {
  const lots = [{ lotItemId: "e", lotNumber: "E", expirationDate: "2026-11-01", quantity: 2, alertDaysBefore: 30, status: "UNUSABLE" }];
  const result = analyze(snap(variant({ ageDays: 3, stockAvailable: 50, lots, dailySales: steady(1) })), DEFAULT_SETTINGS);
  assert.deepEqual(result.findings.map((f) => f.type), ["EXPIRATION_RISK"]);
  assert.ok(result.warnings.some((w) => w.code === "INSUFFICIENT_HISTORY"));
  assert.equal(result.capital.totalCapital, 0);
});

test("overdue purchase order warning counts each order once across products", () => {
  const incoming = [{ poId: "po", poCode: "PO-1", qty: 5, arrivalDate: "2026-11-10", overdue: true }];
  const result = analyze(snap(variant({ incoming }), variant({ variantId: "v2", incoming })), DEFAULT_SETTINGS);
  const warning = result.warnings.find((entry) => entry.code === "FORECAST_OVERDUE_PO");
  assert.equal(warning.count, 1);
  assert.match(warning.message, /không phải xác nhận/);
});

test("scoring ranks by severity then value, and fingerprints are stable", () => {
  const scored = scoreFindings([
    { type: "OVERSTOCK", variantId: "a", lotItemId: null, severity: "HIGH", valueAtRisk: 100, metrics: {}, reasonCode: "x", suggestedAction: "y" },
    { type: "OVERSTOCK", variantId: "b", lotItemId: null, severity: "HIGH", valueAtRisk: 50, metrics: {}, reasonCode: "x", suggestedAction: "y" },
    { type: "LOW_STOCK", variantId: "c", lotItemId: null, severity: "CRITICAL", valueAtRisk: null, metrics: {}, reasonCode: "x", suggestedAction: "y" },
  ]);
  assert.deepEqual(scored.map((f) => f.priorityScore), [100, 85, 100]);
  assert.equal(scored[0].fingerprint, "OVERSTOCK:a:");
});

test("without a forecast a product that keeps an open stockout alert gets no second low-stock alert", () => {
  const rows = [
    { type: "LOW_STOCK", variantId: "kept" }, { type: "LOW_STOCK", variantId: "other" },
    { type: "STOCKOUT_RISK", variantId: "kept" }, { type: "OVERSTOCK", variantId: "kept" },
  ];
  assert.deepEqual(withoutLowStockCoveredBy(rows, new Set(["kept"])).map((f) => `${f.type}:${f.variantId}`), ["LOW_STOCK:other", "STOCKOUT_RISK:kept", "OVERSTOCK:kept"]);
  assert.equal(withoutLowStockCoveredBy(rows, new Set()).length, 4);
});

test("settings: defaults merge, out-of-range and inconsistent values are rejected", () => {
  assert.equal(resolveSettings({ overstock: { thresholdDays: 90 } }).overstock.thresholdDays, 90);
  assert.equal(resolveSettings({}).declining.periodDays, 14);
  assert.throws(() => resolveSettings({ minHistoryDays: 0 }), /bán tối thiểu để đánh giá/);
  assert.throws(() => resolveSettings({ declining: { periodDays: "7" } }), /Độ dài mỗi kỳ/);
  assert.throws(() => resolveSettings({ declining: { mediumPct: 60, highPct: 40 } }), /“Cao”/);
  assert.throws(() => resolveSettings({ overstock: { thresholdDays: 30, targetDays: 45 } }), /Mức tồn hợp lý/);
  assert.throws(() => resolveSettings([]), /không hợp lệ/);
});

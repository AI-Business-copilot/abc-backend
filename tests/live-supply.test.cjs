require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");

const BUSINESS = "11111111-1111-4111-8111-111111111111";
const TODAY = "2026-12-03";

let rows = [];
let items = [];
const db = {
  $queryRaw: async () => [{ today: TODAY }],
  aiAlertHide: { findMany: async () => [] },
  aiInsight: { findMany: async () => rows, count: async () => rows.length },
  aiForecast: { findFirst: async () => ({ asOf: new Date("2026-12-02") }), findMany: async () => [] },
  aiInsightSettings: { findUnique: async () => null },
  aiReplenishmentItem: { findMany: async () => items },
  aiInsightRun: { findFirst: async () => ({ id: "run", status: "SUCCEEDED", dataAsOf: new Date("2026-12-02"), finishedAt: new Date(), summary: { forecastStatus: "READY" } }) },
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };

const { DEFAULT_SETTINGS } = require("../src/modules/ai-insights/settings");
const { addDays } = require("../src/modules/ai-insights/snapshot/build-snapshot");
const buildSnapshotModule = require("../src/modules/ai-insights/snapshot/build-snapshot");
const { analyze } = require("../src/modules/ai-insights/engine");
const { evaluateSupply } = require("../src/modules/ai-insights/supply-state");
const liveSupply = require("../src/modules/ai-insights/live-supply.service");
const { overlayInsight } = require("../src/modules/ai-insights/insight-live");
const { aiInsightsService } = require("../src/modules/ai-insights/ai-insights.service");
const { replenishmentService } = require("../src/modules/ai-forecast/replenishment.service");

const forecast = (overrides = {}) => ({
  status: "OK", seriesDays: 60, reason: null, model: "SES", modelVersion: "v1", datasetKind: "test", dailyRate: 3, dailySigma: 1,
  dailyRates: Array(28).fill(3), totals: { d7: 21, d14: 42, d28: 84 }, nextDayForecast: null, wape: null, bias: null,
  confidence: "HIGH", activeShare: 1, stockoutShare: 0, comparison: [], ...overrides,
});
const variant = (overrides = {}) => ({
  variantId: "v1", sku: "S1", name: "Áo thử", category: null, costPrice: 10, leadTimeDays: 5, safetyStockQty: 0, stockAvailable: 10,
  ageDays: 100, dailySales: [], sold7: 21, sold14: 42, sold30: 90, sold60: 180, avgDaily30: 3, stockoutDays: [], forecastStockoutDays: [],
  daysSinceLastSale: 0, possibleStockoutBias: false, lots: [], incoming: [], basePrice: 100,
  supply: { supplierId: "s1", supplierName: "NCC", unitCost: 10, minOrderQty: 1, orderMultiple: 1, leadTimeDays: 5, leadTimeSource: "SUPPLIER", reviewPeriodDays: 7, noSupplier: false },
  forecast: forecast(), ...overrides,
});
const order = (qty, inDays, extra = {}) => ({ poId: `po-${qty}`, poCode: `PO-${qty}`, qty, arrivalDate: addDays(TODAY, inDays), overdue: inDays < 0, ...extra });

// What the nightly analysis says about the same product, to prove the live view reads the same rules.
function nightly(v) {
  const result = analyze({ asOf: addDays(TODAY, -1), today: TODAY, variants: [v] }, DEFAULT_SETTINGS);
  return { finding: result.findings.find((f) => f.type === "STOCKOUT_RISK" || f.type === "LOW_STOCK"), suggestion: result.replenishment[0] };
}

test("a product with nothing on the way needs an order, and the live view agrees with the nightly analysis", () => {
  const v = variant();
  const live = evaluateSupply(v, TODAY, DEFAULT_SETTINGS);
  const night = nightly(v);
  assert.equal(live.state, "NEEDS_ORDER");
  assert.equal(live.severity, "CRITICAL");
  assert.equal(live.finding.severity, night.finding.severity);
  assert.equal(live.suggestion.suggestedQty, night.suggestion.suggestedQty);
  assert.equal(live.suggestion.suggestedQty, 26, "21 sold after it lands + 4.4 reserve; the 10 in stock are gone by then");
  assert.equal(live.onOrder, 0);
});

test("an order that arrives in time but leaves the need partly open shows only what is still missing", () => {
  const v = variant({ incoming: [order(10, 2)] });
  const live = evaluateSupply(v, TODAY, DEFAULT_SETTINGS);
  const night = nightly(v);
  assert.equal(live.state, "ORDER_PARTIAL");
  assert.equal(live.onOrder, 10);
  assert.equal(live.suggestion.suggestedQty, 21, "the order of 10 lands before the new one, so 5 are left when it lands");
  assert.equal(live.suggestion.suggestedQty, night.suggestion.suggestedQty);
  assert.equal(live.finding.severity, night.finding.severity);
});

test("the screens get the numbers behind a suggested quantity, without model names or formulas", () => {
  const v = variant({ incoming: [order(10, 2)], lots: [] });
  const view = liveSupply.presentSupply({ ...evaluateSupply(v, TODAY, DEFAULT_SETTINGS), today: TODAY, evaluatedAt: "now", forecastAsOf: "2026-12-02" });
  const { calculation } = view.suggestion;
  assert.equal(calculation.dailyRate, 3);
  assert.equal(calculation.leadTimeDays, 5);
  assert.equal(calculation.leadTimeSource, "SUPPLIER");
  assert.equal(calculation.reviewPeriodDays, 7);
  assert.equal(calculation.protectionDays, 12);
  assert.equal(calculation.onOrder, 10);
  assert.equal(calculation.position, view.sellableStock + 10);
  assert.equal(calculation.landsInDays, 5);
  assert.equal(calculation.safetyMethod, "SPREAD");
  assert.equal(calculation.importance, "B");
  assert.equal(calculation.serviceLevelPct, 90);
  assert.equal(calculation.safetyWindowDays, 12);
  assert.equal(calculation.safetyUsedManual, false);
  assert.equal(calculation.safetyStock, calculation.safetyAuto);
  assert.ok(calculation.stockWhenLands <= view.sellableStock + 10);
  assert.equal(calculation.demandAfterLanding, 21);
  for (const hidden of ["model", "modelVersion", "datasetKind", "formula", "incoming", "noSupplier"]) assert.equal(hidden in calculation, false, hidden);
  assert.equal(liveSupply.presentSupply({ ...evaluateSupply(variant({ stockAvailable: 500 }), TODAY, DEFAULT_SETTINGS), today: TODAY, evaluatedAt: "now", forecastAsOf: null }).suggestion, null);
});

test("an order that arrives after the product runs out is late, even though the quantity is enough", () => {
  const live = evaluateSupply(variant({ incoming: [order(40, 10)] }), TODAY, DEFAULT_SETTINGS);
  assert.equal(live.state, "ORDER_LATE");
  assert.equal(live.finding.severity, "CRITICAL");
  assert.equal(live.suggestion, null, "nothing more to order: the goods on the way cover the quantity");
});

test("an order that covers the need leaves nothing at risk", () => {
  const live = evaluateSupply(variant({ incoming: [order(80, 2)] }), TODAY, DEFAULT_SETTINGS);
  assert.equal(live.state, "COVERED");
  assert.equal(live.coveredBy, "ORDER");
  assert.equal(live.severity, null);
  assert.equal(live.finding, null);
  assert.equal(live.suggestion, null);
});

test("received goods cover the product without any order on the way", () => {
  const live = evaluateSupply(variant({ stockAvailable: 200 }), TODAY, DEFAULT_SETTINGS);
  assert.equal(live.state, "COVERED");
  assert.equal(live.coveredBy, "STOCK");
});

test("an order that arrives with little margin is tight, and an overdue order is flagged", () => {
  const live = evaluateSupply(variant({ incoming: [order(40, -2)] }), TODAY, DEFAULT_SETTINGS);
  assert.equal(live.hasOverdueOrder, true);
  assert.notEqual(live.state, "COVERED");
  const tight = evaluateSupply(variant({ incoming: [order(40, 2)] }), TODAY, DEFAULT_SETTINGS);
  assert.equal(tight.state, "ORDER_TIGHT");
  assert.equal(tight.finding.severity, "MEDIUM");
});

test("without a forecast the low-stock rule still follows the live stock, using the stored sales average", () => {
  const v = variant({ forecast: undefined, stockAvailable: 4, avgDaily30: 0, sold30: 0 });
  const live = evaluateSupply(v, TODAY, DEFAULT_SETTINGS, { avgDaily30: 3, sold30: 90 });
  assert.equal(live.finding.type, "LOW_STOCK");
  assert.equal(live.state, "NEEDS_ORDER");
  const enough = evaluateSupply({ ...v, stockAvailable: 100 }, TODAY, DEFAULT_SETTINGS, { avgDaily30: 3, sold30: 90 });
  assert.equal(enough.state, "COVERED");
});

test("a product too new to judge has no demand alert", () => {
  const live = evaluateSupply(variant({ ageDays: 3, forecast: undefined }), TODAY, DEFAULT_SETTINGS, { avgDaily30: 3, sold30: 90 });
  assert.equal(live.finding, null);
});

test("the stored forecast moves forward with the calendar and is not trusted when too old", () => {
  const result = forecast({ dailyRates: Array.from({ length: 28 }, (_, index) => index + 1) });
  const sameDay = liveSupply.shiftForecast(result, "2026-12-02", "2026-12-03");
  assert.equal(sameDay.usable, true);
  assert.equal(sameDay.forecast.dailyRates[0], 1);
  const nextDay = liveSupply.shiftForecast(result, "2026-12-02", "2026-12-04");
  assert.equal(nextDay.forecast.dailyRates[0], 2, "yesterday's first forecast day has passed");
  assert.equal(nextDay.forecast.dailyRates.length, 27);
  assert.equal(liveSupply.shiftForecast(result, "2026-12-02", "2026-12-06").usable, false);
});

const storedAlert = (overrides = {}) => ({
  id: "a1", type: "STOCKOUT_RISK", variantId: "v1", severity: "HIGH", valueAtRisk: 1000, priorityScore: 90, metrics: { stockAvailable: 99, model: "OLD" }, ...overrides,
});

test("an alert takes the live numbers when the same kind of alert still holds, and keeps its value share in the priority", () => {
  const live = { ...evaluateSupply(variant(), TODAY, DEFAULT_SETTINGS), today: TODAY, evaluatedAt: "now", forecastAsOf: "2026-12-02" };
  const view = overlayInsight(storedAlert(), live);
  assert.equal(view.severity, "CRITICAL");
  assert.equal(view.metrics.stockAvailable, 10, "the stored stock is replaced by the live stock");
  assert.equal(view.covered, false);
  assert.equal(view.supply.state, "NEEDS_ORDER");
  assert.equal(view.supply.suggestion.qty, 26);
  assert.ok(view.priorityScore >= 100, "critical outranks high with the same value share");
});

test("a covered alert keeps its stored severity, leaves the open count and says what covers it", () => {
  const live = { ...evaluateSupply(variant({ incoming: [order(80, 2)] }), TODAY, DEFAULT_SETTINGS), today: TODAY, evaluatedAt: "now", forecastAsOf: "2026-12-02" };
  const view = overlayInsight(storedAlert(), live);
  assert.equal(view.covered, true);
  assert.equal(view.severity, "HIGH");
  assert.equal(view.supply.coveredBy, "ORDER");
  assert.equal(view.supply.onOrder, 80);
  assert.deepEqual(view.supply.incoming.map((po) => po.poCode), ["PO-80"]);
});

function stockRow(id, variantId, overrides = {}) {
  return {
    id, type: "STOCKOUT_RISK", severity: "HIGH", status: "OPEN", reasonCode: "R", suggestedAction: "REORDER", metrics: {}, valueAtRisk: null, priorityScore: 70,
    firstDetectedAt: new Date("2026-12-01"), lastDetectedAt: new Date("2026-12-02"), variantId, lotItemId: null, runId: "run",
    variant: { sku: id, template: { name: `Sản phẩm ${id}`, category: null } }, lotItem: null, ...overrides,
  };
}
const liveOf = (v) => ({ ...evaluateSupply(v, TODAY, DEFAULT_SETTINGS), today: TODAY, evaluatedAt: "now", forecastAsOf: "2026-12-02" });

test("the alert list follows the live stock: worse first, covered last, and the severity filter uses the live severity", async (t) => {
  rows = [stockRow("calm", "v-calm", { priorityScore: 90 }), stockRow("urgent", "v-urgent", { priorityScore: 60 }), stockRow("done", "v-done", { priorityScore: 99 }), stockRow("stale", "v-stale", { priorityScore: 80 })];
  t.mock.method(liveSupply, "loadLiveSupply", async () => new Map([
    ["v-calm", liveOf(variant({ variantId: "v-calm", stockAvailable: 40 }))],
    ["v-urgent", liveOf(variant({ variantId: "v-urgent" }))],
    ["v-done", liveOf(variant({ variantId: "v-done", incoming: [order(80, 2)] }))],
  ]));

  const list = await aiInsightsService.list(BUSINESS, { pageSize: "10" });
  assert.deepEqual(list.items.map((item) => item.id), ["urgent", "stale", "calm", "done"]);
  assert.equal(list.items[0].severity, "CRITICAL", "the stored HIGH is replaced by what the stock says now");
  assert.equal(list.items[3].supply.state, "COVERED");
  assert.equal(list.items[1].supply, null, "a product that could not be re-evaluated keeps what was stored");

  const critical = await aiInsightsService.list(BUSINESS, { severity: "CRITICAL" });
  assert.deepEqual(critical.items.map((item) => item.id), ["urgent"]);
});

test("an alert names the product's base unit, and only the Owner sees what the suggested order would cost", async (t) => {
  rows = [stockRow("urgent", "v-urgent", { variant: { sku: "urgent", template: { name: "Son", category: null, units: [{ name: "Thỏi" }] } } })];
  t.mock.method(liveSupply, "loadLiveSupply", async () => new Map([["v-urgent", liveOf(variant({ variantId: "v-urgent" }))]]));
  const [owner] = (await aiInsightsService.list(BUSINESS, { pageSize: "10" })).items;
  assert.equal(owner.unitName, "Thỏi");
  assert.ok(owner.supply.suggestion.amount > 0);
  assert.equal(owner.supply.coverDays, 12, "5 days to deliver + 7 until the next order");
  const [staff] = (await aiInsightsService.list(BUSINESS, { pageSize: "10" }, false)).items;
  assert.equal(staff.supply.suggestion.amount, null);
  assert.equal(staff.supply.suggestion.unitCost, null);
  assert.equal(staff.supply.suggestion.qty, owner.supply.suggestion.qty);

  rows = [stockRow("plain", "v-urgent")];
  assert.equal((await aiInsightsService.list(BUSINESS, { pageSize: "10" })).items[0].unitName, null);
  rows = [stockRow("legacy", "v-urgent", { variant: { sku: "x", template: { name: "Serum", category: null, units: [], unitOfMeasure: "Chai" } } })];
  assert.equal((await aiInsightsService.list(BUSINESS, { pageSize: "10" })).items[0].unitName, "Chai", "a product without unit rows uses its unit of measure");
});

test("each order on the way carries its progress, and lately completed orders come along for the screens", () => {
  const line = order(30, 3, { orderedQty: 50, receivedQty: 20, partlyReceived: true, orderDate: addDays(TODAY, -4), supplierName: "NCC", receipts: [{ date: addDays(TODAY, -1), code: "PN-1", qty: 20 }] });
  const recent = [{ poId: "p0", poCode: "PO-0", status: "COMPLETED", orderDate: addDays(TODAY, -12), expectedDate: null, orderedQty: 40, receivedQty: 40, supplierName: "NCC", receipts: [] }];
  const view = liveSupply.presentSupply({ ...evaluateSupply(variant({ incoming: [line] }), TODAY, DEFAULT_SETTINGS), today: TODAY, evaluatedAt: "now", forecastAsOf: null, recentOrders: recent });
  assert.deepEqual(
    { ordered: view.incoming[0].orderedQty, received: view.incoming[0].receivedQty, receipts: view.incoming[0].receipts.length, supplier: view.incoming[0].supplierName },
    { ordered: 50, received: 20, receipts: 1, supplier: "NCC" },
  );
  assert.equal(view.onOrder, 30, "only what is still to come counts as on the way");
  assert.deepEqual(view.recentOrders, recent);
  const older = liveSupply.presentSupply({ ...evaluateSupply(variant({ incoming: [order(10, 2)] }), TODAY, DEFAULT_SETTINGS), today: TODAY, evaluatedAt: "now", forecastAsOf: null });
  assert.equal(older.incoming[0].orderedQty, null);
  assert.deepEqual(older.recentOrders, []);
});

test("an order line tells when its date is only estimated and when part of it already came", () => {
  const view = liveSupply.presentSupply(liveOf(variant({ incoming: [{ ...order(40, 2), estimatedArrival: true, partlyReceived: true }, order(10, 3)] })));
  assert.deepEqual(view.incoming.map((po) => [po.estimatedArrival, po.partlyReceived]), [[true, true], [false, false]]);
});

test("the summary counts live severities and reports the covered ones on their own", async (t) => {
  rows = [stockRow("urgent", "v-urgent"), stockRow("done", "v-done")];
  t.mock.method(liveSupply, "loadLiveSupply", async () => new Map([
    ["v-urgent", liveOf(variant({ variantId: "v-urgent" }))],
    ["v-done", liveOf(variant({ variantId: "v-done", incoming: [order(80, 2)] }))],
  ]));
  const originalGroupBy = db.aiInsight.groupBy;
  db.aiInsight.groupBy = async () => [];
  t.after(() => { db.aiInsight.groupBy = originalGroupBy; });
  const summary = await aiInsightsService.summary(BUSINESS);
  assert.equal(summary.covered, 1);
  assert.equal(summary.byGroup.out_of_stock.count, 1);
  assert.deepEqual(summary.byGroup.out_of_stock.bySeverity, { CRITICAL: 1 });
  assert.equal(summary.totalActive, 1);
});

test("if the live view cannot be read, the stored alerts are shown instead of an error", async (t) => {
  rows = [stockRow("a", "v-a")];
  t.mock.method(liveSupply, "loadLiveSupply", async () => { throw new Error("database busy"); });
  t.mock.method(console, "error", () => {});
  const list = await aiInsightsService.list(BUSINESS, {});
  assert.deepEqual(list.items.map((item) => [item.id, item.severity, item.supply]), [["a", "HIGH", null]]);
});

function itemRow(id, variantId, overrides = {}) {
  return {
    id, variantId, runId: "run", status: "PENDING", urgency: "HIGH", confidence: "HIGH", suggestedQty: 29, unitCost: 10, amount: 290,
    orderByDate: new Date("2026-12-04"), stockoutDate: new Date("2026-12-06"), supplierId: "s1", supplier: { id: "s1", name: "NCC" },
    poId: null, po: null, details: { leadTimeDays: 5, stockAvailable: 10, onOrder: 0 }, updatedAt: new Date("2026-12-03"),
    variant: { sku: id, template: { name: `Sản phẩm ${id}`, category: null } }, ...overrides,
  };
}

test("the suggestion list shows what is still missing, puts covered products last and counts only what needs action", async (t) => {
  items = [
    itemRow("covered", "v-covered", { status: "ORDERED" }),
    itemRow("partial", "v-partial", { status: "ORDERED" }),
    itemRow("fresh", "v-fresh"),
  ];
  t.mock.method(liveSupply, "loadLiveSupply", async () => new Map([
    ["v-covered", liveOf(variant({ variantId: "v-covered", incoming: [order(80, 2)] }))],
    ["v-partial", liveOf(variant({ variantId: "v-partial", incoming: [order(10, 2)] }))],
    ["v-fresh", liveOf(variant({ variantId: "v-fresh" }))],
  ]));

  const list = await replenishmentService.list(BUSINESS, {});
  assert.deepEqual(list.items.map((item) => item.id), ["fresh", "partial", "covered"]);
  const [fresh, partial, covered] = list.items;
  assert.equal(fresh.suggestedQty, 26);
  assert.equal(partial.suggestedQty, 21, "an earlier order of 10 lands first and is counted");
  assert.equal(partial.amount, 210);
  assert.equal(partial.details.onOrder, 10);
  assert.equal(partial.supply.state, "ORDER_PARTIAL");
  assert.equal(covered.suggestedQty, 0);
  assert.equal(covered.supply.state, "COVERED");
  assert.equal(list.summary.pendingCount, 2);
  assert.equal(list.summary.pendingAmount, 260 + 210);
  assert.equal(list.summary.coveredCount, 1);
});

test("the suggestion list falls back to the stored suggestions when the live view cannot be read", async (t) => {
  items = [itemRow("a", "v-a")];
  t.mock.method(liveSupply, "loadLiveSupply", async () => { throw new Error("database busy"); });
  t.mock.method(console, "error", () => {});
  const list = await replenishmentService.list(BUSINESS, {});
  assert.equal(list.items[0].suggestedQty, 29);
  assert.equal(list.items[0].supply, null);
  assert.equal(list.summary.pendingCount, 1);
});

test("reads taken at the same moment share one live read; an order or a fresh request reads again", async (t) => {
  let reads = 0;
  t.mock.method(buildSnapshotModule, "buildSnapshot", async () => { reads += 1; return { asOf: "2026-12-02", today: TODAY, variants: [variant({ variantId: "v-share" })] }; });
  const targets = [{ variantId: "v-share" }];
  liveSupply.forgetLiveSupply("shared-shop");

  const [first, second] = await Promise.all([
    liveSupply.loadLiveSupply("shared-shop", targets),
    liveSupply.loadLiveSupply("shared-shop", targets),
  ]);
  assert.equal(reads, 1, "the alert list and the summary share one read");
  assert.equal(first.get("v-share").state, "NEEDS_ORDER");
  assert.equal(second, first);

  await liveSupply.loadLiveSupply("shared-shop", [{ variantId: "other" }]);
  assert.equal(reads, 2, "a different set of products is a different read");
  await liveSupply.loadLiveSupply("shared-shop", targets, { fresh: true });
  assert.equal(reads, 3, "an order being created always reads the current state");
  liveSupply.forgetLiveSupply("shared-shop");
  await liveSupply.loadLiveSupply("shared-shop", targets);
  assert.equal(reads, 4, "placing an order drops what was shared");
});

test("a failed live read is not served again", async (t) => {
  let reads = 0;
  t.mock.method(buildSnapshotModule, "buildSnapshot", async () => { reads += 1; throw new Error("database busy"); });
  liveSupply.forgetLiveSupply("failing-shop");
  await assert.rejects(liveSupply.loadLiveSupply("failing-shop", [{ variantId: "v" }]), /database busy/);
  await assert.rejects(liveSupply.loadLiveSupply("failing-shop", [{ variantId: "v" }]), /database busy/);
  assert.equal(reads, 2);
});

// ---- stock projection (the line drawn on the evidence screen) ----
const { projectStockLevels, projectStockout, arrivalsFrom } = require("../src/modules/ai-forecast/stockout");

// The walk as it was before the levels were exposed: it must still give the same stockout day.
function referenceStockout(stock, rates, arrivals, horizon = 28) {
  if (stock <= 0 && rates[0] > 0) return 0;
  let level = stock;
  for (let day = 0; day < Math.min(horizon, rates.length); day++) {
    for (const arrival of arrivals) if (arrival.offset === day) level += arrival.qty;
    level -= rates[day];
    if (level < 0) return day;
  }
  return null;
}

test("exposing the daily stock levels does not change the stockout day the alerts use", () => {
  let seed = 7;
  const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let run = 0; run < 300; run++) {
    const stock = Math.floor(random() * 60);
    const rates = Array.from({ length: 28 }, () => Math.round(random() * 40) / 10);
    const arrivals = Array.from({ length: Math.floor(random() * 3) }, () => ({ offset: 1 + Math.floor(random() * 25), qty: 1 + Math.floor(random() * 30) })).sort((a, b) => a.offset - b.offset);
    assert.equal(projectStockout(stock, rates, arrivals).stockoutOffset, referenceStockout(stock, rates, arrivals), `run ${run}`);
    const { levels, stockoutOffset } = projectStockLevels(stock, rates, arrivals);
    assert.equal(levels.length, 28);
    assert.ok(levels.every((level) => level >= 0), "stock never goes below zero");
    if (stockoutOffset !== null && stockoutOffset > 0) assert.ok(levels[stockoutOffset - 1] >= 0);
  }
});

const projectionOf = (v) => evaluateSupply(v, TODAY, DEFAULT_SETTINGS).projection;

test("the projected stock reaches zero on the day the alert names, and sales lost while out of stock are not counted back", () => {
  const v = variant();
  const live = evaluateSupply(v, TODAY, DEFAULT_SETTINGS);
  const projection = live.projection;
  assert.equal(projection.basis, "FORECAST");
  assert.deepEqual(projection.stock.slice(0, 5), [7, 4, 1, 0, 0]);
  assert.equal(projection.stockoutOffset, live.finding.metrics.stockoutInDays);
  assert.equal(projection.stock.length, 28);
  assert.equal(projection.demand.length, 28);
  assert.equal(projection.leadTimeDays, 5);
});

test("the stock jumps on the day an order arrives, a late order counts as tomorrow, and each order is listed", () => {
  const onTime = projectionOf(variant({ incoming: [order(10, 2)] }));
  assert.deepEqual(onTime.arrivals, [{ offset: 2, poCode: "PO-10", qty: 10, overdue: false }]);
  assert.deepEqual(onTime.stock.slice(0, 4), [7, 4, 11, 8]);
  const late = projectionOf(variant({ incoming: [order(4, -3)] }));
  assert.deepEqual(late.arrivals, [{ offset: 1, poCode: "PO-4", qty: 4, overdue: true }]);
  assert.equal(late.stock[1], 8, "10 - 3 = 7 today, then the late order lands at the start of tomorrow: 7 + 4 - 3");
});

test("the line with the suggested order adds it on the day the lead time ends, and is absent without a suggestion", () => {
  const v = variant();
  const live = evaluateSupply(v, TODAY, DEFAULT_SETTINGS);
  const { withOrder } = live.projection;
  assert.equal(withOrder.qty, live.suggestion.suggestedQty);
  assert.equal(withOrder.arrivalOffset, 5);
  assert.deepEqual(withOrder.stock.slice(3, 6), [0, 0, withOrder.qty - 3]);
  assert.equal(projectionOf(variant({ stockAvailable: 500 })).withOrder, null);
});

test("it counts all stock, as the alert does, and carries the safety stock, with or without a suggestion", () => {
  const withLots = variant({ stockAvailable: 10, lots: [{ lotItemId: "l", lotNumber: "L", expirationDate: addDays(TODAY, 2), quantity: 6, alertDaysBefore: 30, status: "ACTIVE" }] });
  assert.equal(projectionOf(withLots).stock[0], 7);
  assert.equal(typeof projectionOf(variant()).safetyStock, "number");
  // Nothing to order: the reserve is still worked out, so the next order can be dated; the owner's minimum is its floor.
  const plenty = projectionOf(variant({ stockAvailable: 500 }));
  assert.equal(plenty.withOrder, null);
  assert.equal(typeof plenty.safetyStock, "number");
  assert.ok(projectionOf(variant({ safetyStockQty: 4, stockAvailable: 500 })).safetyStock >= 4);
  assert.equal(projectionOf(variant({ safetyStockQty: 400, stockAvailable: 500 })).safetyStock, 400);
});

test("without a forecast it walks with the sales average, and without either there is nothing to draw", () => {
  const average = projectionOf(variant({ forecast: undefined }));
  assert.equal(average.basis, "AVERAGE");
  assert.ok(average.demand.every((value) => value === 3));
  assert.equal(projectionOf(variant({ forecast: undefined, avgDaily30: 0 })), null);
  assert.equal(projectionOf(variant({ forecast: forecast({ status: "INSUFFICIENT_DATA", dailyRates: [] }) , avgDaily30: 0 })), null);
});

test("the list payload stays light: the projection is only served by its own endpoint", async (t) => {
  const view = liveSupply.presentSupply({ ...evaluateSupply(variant(), TODAY, DEFAULT_SETTINGS), today: TODAY, evaluatedAt: "now", forecastAsOf: "2026-12-02" });
  assert.equal("projection" in view, false);

  const original = db.aiInsight.findFirst;
  t.after(() => { db.aiInsight.findFirst = original; });
  db.aiInsight.findFirst = async ({ where }) => where.id === "alert" ? { id: "alert", type: "STOCKOUT_RISK", variantId: "v1", severity: "HIGH", valueAtRisk: null, priorityScore: 70, metrics: {} }
    : where.id === "slow" ? { id: "slow", type: "SLOW_MOVING", variantId: "v1", severity: "LOW", valueAtRisk: null, priorityScore: 10, metrics: {} } : null;
  t.mock.method(liveSupply, "loadLiveSupply", async () => new Map([["v1", liveOf(variant({ incoming: [order(10, 2)] }))]]));

  const result = await aiInsightsService.stockProjection(BUSINESS, "alert");
  assert.equal(result.startDate, TODAY);
  assert.deepEqual(result.projection.arrivals.map((entry) => entry.poCode), ["PO-10"]);
  await assert.rejects(aiInsightsService.stockProjection(BUSINESS, "slow"), /Only stock alerts/);
  await assert.rejects(aiInsightsService.stockProjection(BUSINESS, "missing"), /not found/);

  liveSupply.loadLiveSupply.mock.restore();
  t.mock.method(liveSupply, "loadLiveSupply", async () => new Map());
  assert.deepEqual(await aiInsightsService.stockProjection(BUSINESS, "alert"), { startDate: null, evaluatedAt: null, forecastAsOf: null, projection: null });
});

// ---- day-by-day shortage ----
const { summarizeShortage } = require("../src/modules/ai-insights/stock-projection");

test("the missed sales are walked day by day: only the uncovered part of the stockout day counts", () => {
  const live = evaluateSupply(variant(), TODAY, DEFAULT_SETTINGS);
  // 10 in stock at 3 a day: day 3 misses 2, day 4 misses 3, the order placed today lands on day 5.
  assert.equal(live.finding.metrics.lostUnits, 5);
  assert.equal(live.finding.valueAtRisk, 500);
  assert.equal(live.finding.metrics.gapDays, 2, "the day count keeps its meaning");
  const ifOrdered = live.projection.withOrder.shortage;
  assert.deepEqual(ifOrdered.periods.map((p) => [p.from, p.to, p.days, p.units]), [[addDays(TODAY, 3), addDays(TODAY, 4), 2, 5]]);
  assert.equal(ifOrdered.beyondHorizon, false);
  const now = live.projection.shortage;
  assert.equal(now.periods.length, 1);
  assert.equal(now.periods[0].toOffset, 27);
  assert.equal(now.beyondHorizon, true, "with nothing ordered the shelf stays empty past the horizon");
});

test("an order that lands after the stockout but is too small leaves two shortage runs", () => {
  const live = evaluateSupply(variant({ incoming: [order(5, 4)] }), TODAY, DEFAULT_SETTINGS);
  assert.equal(live.state, "ORDER_LATE");
  const runs = live.projection.shortage.periods.map((p) => [p.fromOffset, p.toOffset, p.units]);
  assert.deepEqual(runs[0], [3, 3, 2]);
  assert.equal(runs[1][0], 5, "the 5 that land on day 4 last into day 5 only partly");
  assert.equal(live.finding.valueAtRisk, 200, "the value counts only the run before the order lands");
  const view = liveSupply.presentSupply({ ...live, today: TODAY, evaluatedAt: "now", forecastAsOf: null });
  assert.equal(view.shortage.now.periods.length, 2);
});

test("an arrival on the would-be stockout day prevents that day's shortage", () => {
  const live = evaluateSupply(variant({ stockAvailable: 4, incoming: [order(3, 1)] }), TODAY, DEFAULT_SETTINGS);
  assert.equal(live.projection.shortage.periods[0].fromOffset, 2);
});

test("a closed day with an empty shelf does not split a shortage run and is not counted as a missed day", () => {
  const summary = summarizeShortage([0, 0, 2, 0, 3], [3, 0, 0, 0, 0], [3, 3, 3, 0, 3], TODAY);
  assert.deepEqual(summary.periods.map((p) => [p.fromOffset, p.toOffset, p.days, p.units]), [[2, 4, 2, 5]]);
  assert.equal(summary.days, 2);
  assert.equal(summary.beyondHorizon, true);
  const split = summarizeShortage([0, 2, 0, 3], [0, 0, 1, 0], [3, 3, 3, 3], TODAY);
  assert.equal(split.periods.length, 2, "a day with stock left ends the run");
});

test("the screens get the shortage scenarios and how many suppliers carry the product", () => {
  const v = variant({ supply: { ...variant().supply, supplierCount: 2 } });
  const view = liveSupply.presentSupply({ ...evaluateSupply(v, TODAY, DEFAULT_SETTINGS), today: TODAY, evaluatedAt: "now", forecastAsOf: null });
  assert.equal(view.supplierCount, 2);
  assert.equal(view.shortage.ifOrdered.units, 5);
  assert.equal(view.shortage.orderArrivalOffset, 5);
  assert.equal(view.dailyRate14, 3, "the next 14 days of the forecast, the pace both tabs say");
  const none = liveSupply.presentSupply({ ...evaluateSupply(variant({ supply: undefined }), TODAY, DEFAULT_SETTINGS), today: TODAY, evaluatedAt: "now", forecastAsOf: null });
  assert.equal(none.supplierCount, null);
});

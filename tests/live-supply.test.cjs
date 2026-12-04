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
  assert.equal(live.suggestion.suggestedQty, 29);
  assert.equal(live.onOrder, 0);
});

test("an order that arrives in time but leaves the need partly open shows only what is still missing", () => {
  const v = variant({ incoming: [order(10, 2)] });
  const live = evaluateSupply(v, TODAY, DEFAULT_SETTINGS);
  const night = nightly(v);
  assert.equal(live.state, "ORDER_PARTIAL");
  assert.equal(live.onOrder, 10);
  assert.equal(live.suggestion.suggestedQty, 19, "29 needed in total, 10 already on the way");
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
  assert.equal(typeof calculation.safetyStockSource, "string");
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
  assert.equal(view.supply.suggestion.qty, 29);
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
  assert.equal(fresh.suggestedQty, 29);
  assert.equal(partial.suggestedQty, 19, "an earlier order of 10 is already counted");
  assert.equal(partial.amount, 190);
  assert.equal(partial.details.onOrder, 10);
  assert.equal(partial.supply.state, "ORDER_PARTIAL");
  assert.equal(covered.suggestedQty, 0);
  assert.equal(covered.supply.state, "COVERED");
  assert.equal(list.summary.pendingCount, 2);
  assert.equal(list.summary.pendingAmount, 290 + 190);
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

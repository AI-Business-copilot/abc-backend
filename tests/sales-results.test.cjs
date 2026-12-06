const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");

const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
let variantQuery;
const tx = {
  productVariant: { findMany: async (query) => {
    variantQuery = query;
    return query.where.templateId ? [{ id: "v1" }, { id: "v2" }] : [
      { id: "v1", sku: "DEMO-1", templateId: "p1", template: { name: "Áo", category: { name: "Thời trang" } } },
      { id: "v3", sku: "SKU-3", templateId: "p2", template: { name: "Kem", category: null } },
    ];
  } },
  // The lot impact of the period: nothing destroyed, returned or quarantined, no lot near its mark.
  scrapOrder: { findMany: async () => [] },
  vendorReturnItem: { findMany: async () => [] },
  lotQuarantineEvent: { findMany: async () => [] },
  productLotItem: { findMany: async () => [] },
  $queryRaw: async (strings) => strings.join("").includes("transaction_timestamp") ? [{ at: new Date("2026-04-24T00:00:00Z") }] : [{ count: 0 }],
};
require.cache[databasePath] = {
  id: databasePath, filename: databasePath, loaded: true,
  exports: { prisma: { $transaction: async (callback) => callback(tx) } },
};
const { buildPosMetricRows, businessDataService } = require("../src/modules/business-data/business-data.service.ts");
const { buildTrend, WEEKLY_AFTER_DAYS } = require("../src/modules/business-data/sales-trend.ts");
const { getSalesResults, getSalesTrend } = require("../src/modules/business-data/sales-results.service.ts");
const d = (value) => new Prisma.Decimal(value);
const sale = (day, variantId, units, gross, discount, cogs) => ({ metricDate: day, variantId, unitsSold: units, orderCount: 1, grossSales: d(gross), discountAmount: d(discount), cogs: d(cogs) });
const returned = (day, variantId, units, refund, returnedCogs) => ({ metricDate: day, variantId, unitsReturned: units, refundAmount: d(refund), returnedCogs: d(returnedCogs) });
const ranges = (from, to, previousFrom, previousTo, dayCount) => ({ current: { from, to, dayCount }, previous: { from: previousFrom, to: previousTo, dayCount } });

test("lines up both periods day by day and keeps days without sales as zero", () => {
  const rows = buildPosMetricRows("b", [
    sale("2026-04-01", "v1", 1, 100, 0, 40),
    sale("2026-04-04", "v1", 2, 200, 20, 80),
    sale("2026-04-05", "v1", 3, 300, 0, 120),
  ], [returned("2026-04-04", "v1", 1, 50, 20)]);
  const trend = buildTrend(rows, ranges("2026-04-04", "2026-04-06", "2026-04-01", "2026-04-03", 3), "2026-04-30");
  assert.equal(trend.granularity, "day");
  assert.deepEqual(trend.points.map((point) => [point.index, point.current.from, point.previous.from]), [
    [1, "2026-04-04", "2026-04-01"], [2, "2026-04-05", "2026-04-02"], [3, "2026-04-06", "2026-04-03"],
  ]);
  assert.equal(trend.points[0].current.netRevenue, "130.00");
  assert.equal(trend.points[0].current.grossProfit, "70.00");
  assert.equal(trend.points[0].previous.netRevenue, "100.00");
  assert.equal(trend.points[1].previous.netRevenue, "0.00");
  assert.equal(trend.points[2].current.unitsSold, 0);
  assert.equal(trend.points[0].current.unitsReturned, 1);
});

test("a day that only has a refund keeps its negative revenue", () => {
  const rows = buildPosMetricRows("b", [], [returned("2026-04-04", "v1", 1, 50, 0)]);
  const trend = buildTrend(rows, ranges("2026-04-04", "2026-04-04", "2026-04-03", "2026-04-03", 1), "2026-04-30");
  assert.equal(trend.points[0].current.netRevenue, "-50.00");
  assert.equal(trend.points[0].current.grossProfit, "-50.00");
});

test("only the block that reaches today is marked as unfinished", () => {
  const trend = buildTrend([], ranges("2026-04-04", "2026-04-06", "2026-04-01", "2026-04-03", 3), "2026-04-06");
  assert.deepEqual(trend.points.map((point) => point.current.partial), [false, false, true]);
  assert.deepEqual(trend.points.map((point) => point.previous.partial), [false, false, false]);
});

test("long periods are summed per 7-day block, with a shorter last block", () => {
  const days = WEEKLY_AFTER_DAYS + 3;
  const from = "2026-01-01";
  const to = new Date(Date.UTC(2026, 0, 1 + days - 1)).toISOString().slice(0, 10);
  const previousFrom = new Date(Date.UTC(2026, 0, 1 - days)).toISOString().slice(0, 10);
  const rows = buildPosMetricRows("b", [sale("2026-01-02", "v1", 1, 100, 0, 0), sale("2026-01-09", "v1", 1, 50, 0, 0), sale(to, "v1", 1, 10, 0, 0)], []);
  const trend = buildTrend(rows, ranges(from, to, previousFrom, "2025-12-31", days), "2026-12-31");
  assert.equal(trend.granularity, "week");
  assert.equal(trend.points.length, Math.ceil(days / 7));
  assert.equal(trend.points[0].current.netRevenue, "100.00");
  assert.equal(trend.points[1].current.netRevenue, "50.00");
  const last = trend.points[trend.points.length - 1];
  assert.equal(last.days, days % 7);
  assert.equal(last.current.to, to);
  assert.equal(last.current.netRevenue, "10.00");
});

test("sales results come from one snapshot and include the trend, components and categories", async () => {
  const rows = buildPosMetricRows("business-1", [sale("2026-04-21", "v1", 2, 200, 0, 80), sale("2026-04-19", "v3", 1, 100, 0, 60)], []);
  let reads = 0;
  businessDataService.readPosSource = async (client, businessId, from, to) => {
    reads += 1;
    assert.equal(client, tx);
    assert.equal(from, "2026-04-16");
    assert.equal(to, "2026-04-23");
    return { rows, sourceAnomalies: { invalidSaleItems: 0, invalidReturnItems: 0 } };
  };
  const result = await getSalesResults("business-1", { from: "2026-04-20", to: "2026-04-23" });
  assert.equal(reads, 1);
  assert.equal(result.totals.current.netRevenue, "200.00");
  assert.equal(result.components.netCogs.difference, "20.00");
  assert.equal(result.items.find((item) => item.id === "p1").category, "Thời trang");
  assert.equal(result.items.find((item) => item.id === "p2").category, null);
  assert.equal(result.trend.points.length, 4);
  const noReturn = { units: 0, cost: "0.00", refund: "0.00", loss: "0.00", slips: 0, estimatedLines: 0 };
  assert.deepEqual(result.lotImpact, {
    loss: { current: { units: 0, value: "0.00", orders: 0 }, previous: { units: 0, value: "0.00", orders: 0 } },
    vendorReturn: { current: noReturn, previous: noReturn },
    products: [],
  });
  assert.equal(result.trend.points[1].current.netRevenue, "200.00");
  assert.equal(result.trend.points[3].previous.netRevenue, "100.00");
  assert.equal(result.hasSyntheticSku, true);
  await assert.rejects(getSalesResults("business-1", { from: "9999-01-01", to: "9999-01-02" }), /future/);
});

test("a product trend only counts the SKUs of that product and rejects unknown input", async () => {
  const rows = buildPosMetricRows("business-1", [sale("2026-04-21", "v1", 1, 100, 0, 40), sale("2026-04-21", "v9", 5, 500, 0, 250)], []);
  businessDataService.readPosSource = async () => ({ rows, sourceAnomalies: { invalidSaleItems: 0, invalidReturnItems: 0 } });
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const result = await getSalesTrend("business-1", { from: "2026-04-20", to: "2026-04-23", productId: id });
  assert.equal(variantQuery.where.businessId, "business-1");
  assert.equal(variantQuery.where.templateId, id);
  assert.equal(result.trend.points[1].current.netRevenue, "100.00");
  await assert.rejects(getSalesTrend("business-1", { from: "2026-04-20", to: "2026-04-23", productId: "nope" }), /Invalid productId/);
  await assert.rejects(getSalesTrend("business-1", { from: "2026-04-20", to: "2026-04-23" }), /Invalid productId/);
});

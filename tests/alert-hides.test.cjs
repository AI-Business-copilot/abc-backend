require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");

const TODAY = "2026-12-03";
const BUSINESS = "11111111-1111-4111-8111-111111111111";
const VARIANT = "22222222-2222-4222-8222-222222222222";
const LOT = "33333333-3333-4333-8333-333333333333";

let hides;
let insightCalls;
let visibleRows;
let hiddenRows;
let groups;
let activeInsights;
let activeItems;
let hideWrites;

const db = {
  $queryRaw: async () => [{ today: TODAY }],
  aiAlertHide: {
    findMany: async ({ where }) => hides.filter((row) => !where.hiddenUntil || row.hiddenUntil > where.hiddenUntil.gt),
    findFirst: async () => hides.find(() => true) ?? null,
    create: async ({ data }) => { hideWrites.push(["create", data]); return { id: "new", ...data }; },
    update: async ({ where, data }) => { hideWrites.push(["update", where.id, data]); return { id: where.id, variantId: VARIANT, alertGroup: "out_of_stock", lotItemId: null, ...data }; },
    deleteMany: async ({ where }) => { hideWrites.push(["deleteMany", where]); return { count: where.id?.in?.length ?? 1 }; },
  },
  aiInsight: {
    count: async ({ where }) => {
      insightCalls.push(["count", where]);
      if (where.AND) return where.AND[1].NOT ? visibleRows.length : hiddenRows.length;
      return activeInsights.length;
    },
    findMany: async (args) => {
      insightCalls.push(["findMany", args]);
      if (args.where.AND) {
        const rows = args.where.AND[1].NOT ? visibleRows : hiddenRows;
        return rows.slice(args.skip, args.skip + args.take);
      }
      return activeInsights;
    },
    groupBy: async ({ where }) => (where.AND ? (where.AND[1].NOT ? groups.visible : groups.hidden) : groups.visible),
  },
  aiReplenishmentItem: { count: async () => activeItems.length, findMany: async () => activeItems },
  aiInsightRun: { findFirst: async () => ({ id: "run", status: "SUCCEEDED", dataAsOf: new Date("2026-12-02"), finishedAt: new Date(), summary: { forecastStatus: "READY" }, triggerType: "SCHEDULED", startedAt: new Date(), error: null, warnings: [] }) },
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };

const { alertHides, parseHideDays, MAX_HIDE_DAYS, isHiddenOn, insightHiddenWhere, hideLookup } = require("../src/modules/ai-insights/alert-hides");
const liveSupply = require("../src/modules/ai-insights/live-supply.service");
const { aiInsightsService } = require("../src/modules/ai-insights/ai-insights.service");

// These tests are about hiding; the live stock view has its own tests, so here every alert shows what was stored.
liveSupply.loadLiveSupply = async () => new Map();

const SEEN = new Date("2026-12-02T00:00:00.000Z");
const hideRow = (overrides = {}) => ({ id: "h1", variantId: VARIANT, alertGroup: "out_of_stock", lotItemId: null, hiddenUntil: new Date("2026-12-10T00:00:00.000Z"), ...overrides });
const insightRow = (id, variantId = id) => ({
  id, type: "STOCKOUT_RISK", severity: "HIGH", status: "OPEN", reasonCode: "R", suggestedAction: "REORDER", metrics: {}, valueAtRisk: null, priorityScore: 70,
  firstDetectedAt: SEEN, lastDetectedAt: SEEN, variantId, lotItemId: null, runId: "run",
  variant: { sku: `SKU-${id}`, template: { name: `Sản phẩm ${id}`, category: null } }, lotItem: null,
});

test.beforeEach(() => {
  hides = [];
  hideWrites = [];
  insightCalls = [];
  visibleRows = [];
  hiddenRows = [];
  groups = { visible: [], hidden: [] };
  activeInsights = [];
  activeItems = [];
});

test("the number of days to hide must be a whole number from 1 to 28", () => {
  assert.equal(MAX_HIDE_DAYS, 28);
  assert.equal(parseHideDays(1), 1);
  assert.equal(parseHideDays(28), 28);
  assert.equal(parseHideDays("7"), 7);
  for (const bad of [0, 29, -1, 1.5, "abc", "", null, undefined, NaN]) {
    assert.throws(() => parseHideDays(bad), (error) => error.statusCode === 400, `rejects ${String(bad)}`);
  }
});

test("an alert is hidden until the day it shows again", () => {
  assert.equal(isHiddenOn("2026-12-10", "2026-12-09"), true);
  assert.equal(isHiddenOn("2026-12-10", "2026-12-10"), false);
  assert.equal(isHiddenOn(null, "2026-12-10"), false);
});

test("hiding stores the day the alert shows again and replaces an earlier hide", async () => {
  activeInsights = [{ id: "i" }];
  const created = await alertHides.hide(BUSINESS, "user", { variantId: VARIANT, group: "out_of_stock", days: 7 });
  assert.equal(created.hiddenUntil, "2026-12-10");
  assert.equal(hideWrites[0][0], "create");

  hides = [hideRow()];
  hideWrites = [];
  const replaced = await alertHides.hide(BUSINESS, "user", { variantId: VARIANT, group: "out_of_stock", days: 28 });
  assert.equal(replaced.hiddenUntil, "2026-12-31");
  assert.equal(hideWrites[0][0], "update");
});

test("hiding checks the input and that the alert still exists", async () => {
  const code = (promise, status) => assert.rejects(promise, (error) => error.statusCode === status);
  await code(alertHides.hide(BUSINESS, "u", { variantId: "x", group: "out_of_stock", days: 7 }), 400);
  await code(alertHides.hide(BUSINESS, "u", { variantId: VARIANT, group: "nope", days: 7 }), 400);
  await code(alertHides.hide(BUSINESS, "u", { variantId: VARIANT, group: "out_of_stock", days: 29 }), 400);
  await code(alertHides.hide(BUSINESS, "u", { variantId: VARIANT, group: "expiry", days: 7 }), 400);
  await code(alertHides.hide(BUSINESS, "u", { variantId: VARIANT, group: "out_of_stock", lotItemId: LOT, days: 7 }), 400);
  await code(alertHides.hide(BUSINESS, "u", { variantId: VARIANT, group: "out_of_stock", days: 7 }), 409);
  assert.deepEqual(hideWrites, []);

  // A stock-out alert can also be backed only by a suggestion that needs an order.
  activeItems = [{ variantId: VARIANT }];
  const ok = await alertHides.hide(BUSINESS, "u", { variantId: VARIANT, group: "out_of_stock", days: 3 });
  assert.equal(ok.hiddenUntil, "2026-12-06");
});

test("hiding twice at once ends in one hide", async () => {
  const { Prisma } = require("@prisma/client");
  activeInsights = [{ id: "i" }];
  let first = true;
  const original = db.aiAlertHide.create;
  db.aiAlertHide.create = async () => {
    if (first) {
      first = false;
      hides = [hideRow()];
      throw new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "test" });
    }
    return original();
  };
  try {
    const result = await alertHides.hide(BUSINESS, "u", { variantId: VARIANT, group: "out_of_stock", days: 5 });
    assert.equal(result.hiddenUntil, "2026-12-08");
    assert.equal(hideWrites.at(-1)[0], "update");
  } finally {
    db.aiAlertHide.create = original;
  }
});

test("unhiding is harmless when repeated and rejects a bad id", async () => {
  await alertHides.unhide(BUSINESS, "44444444-4444-4444-8444-444444444444");
  await alertHides.unhide(BUSINESS, "44444444-4444-4444-8444-444444444444");
  assert.equal(hideWrites.length, 2);
  await assert.rejects(alertHides.unhide(BUSINESS, "nope"), (error) => error.statusCode === 400);
});

test("a hide covers the alerts of its group for the product, or the one lot", () => {
  const rows = [
    { id: "a", variantId: VARIANT, group: "out_of_stock", lotItemId: null, hiddenUntil: "2026-12-10" },
    { id: "b", variantId: "v2", group: "expiry", lotItemId: LOT, hiddenUntil: "2026-12-12" },
  ];
  const lookup = hideLookup(rows);
  assert.equal(lookup.forInsight({ type: "LOW_STOCK", variantId: VARIANT, lotItemId: null })?.id, "a");
  assert.equal(lookup.forInsight({ type: "STOCKOUT_RISK", variantId: VARIANT, lotItemId: null })?.id, "a");
  assert.equal(lookup.forInsight({ type: "OVERSTOCK", variantId: VARIANT, lotItemId: null }), undefined);
  assert.equal(lookup.forInsight({ type: "EXPIRATION_RISK", variantId: "v2", lotItemId: LOT })?.id, "b");
  assert.equal(lookup.forInsight({ type: "EXPIRATION_RISK", variantId: "v2", lotItemId: "other" }), undefined);

  assert.equal(insightHiddenWhere([]), null);
  const where = insightHiddenWhere(rows);
  assert.deepEqual(where.OR[0], { type: { in: ["STOCKOUT_RISK", "LOW_STOCK"] }, variantId: { in: [VARIANT] } });
  assert.deepEqual(where.OR[1], { type: { in: ["EXPIRATION_RISK"] }, lotItemId: { in: [LOT] } });
});

test("clearing drops hides that are over or whose alert ended, and keeps the rest", async () => {
  const day = (value) => new Date(`${value}T00:00:00.000Z`);
  hides = [
    hideRow({ id: "over", variantId: "v-over", hiddenUntil: day("2026-12-03") }),
    hideRow({ id: "ended", variantId: "v-ended", hiddenUntil: day("2026-12-20") }),
    hideRow({ id: "active", variantId: "v-active", hiddenUntil: day("2026-12-20") }),
    hideRow({ id: "ordered", variantId: "v-ordered", hiddenUntil: day("2026-12-20") }),
  ];
  activeInsights = [{ type: "LOW_STOCK", variantId: "v-active", lotItemId: null }];
  activeItems = [{ variantId: "v-ordered" }];
  const count = await alertHides.clearEnded(db, BUSINESS, TODAY, true);
  assert.equal(count, 2);
  assert.deepEqual(hideWrites[0][1].id.in.sort(), ["ended", "over"]);
});

test("while the forecast is down, stock-out hides are kept even without a current alert", async () => {
  hides = [hideRow({ id: "stock", variantId: "v1", hiddenUntil: new Date("2026-12-20T00:00:00.000Z") })];
  assert.equal(await alertHides.clearEnded(db, BUSINESS, TODAY, false), 0);
  assert.deepEqual(hideWrites, []);
});

test("ordering a product clears its stock-out hide", async () => {
  await alertHides.clearForVariants(db, BUSINESS, [VARIANT]);
  assert.deepEqual(hideWrites[0][1], { businessId: BUSINESS, alertGroup: "out_of_stock", variantId: { in: [VARIANT] } });
  hideWrites = [];
  assert.equal(await alertHides.clearForVariants(db, BUSINESS, []), 0);
  assert.deepEqual(hideWrites, []);
});

test("the alert list shows the alerts not hidden first, then the hidden ones, and pages across both", async () => {
  hides = [hideRow({ variantId: "hidden-1" })];
  // Stock-risk alerts are sorted and paged in memory, so the whole set comes back from one read.
  activeInsights = [insightRow("hidden-1"), insightRow("a"), insightRow("hidden-2", "hidden-1"), insightRow("b"), insightRow("c")];

  const first = await aiInsightsService.list(BUSINESS, { pageSize: "4", page: "1" });
  assert.equal(first.total, 5);
  assert.deepEqual(first.items.map((item) => item.id), ["a", "b", "c", "hidden-1"]);
  assert.deepEqual(first.items.map((item) => item.hiddenUntil), [null, null, null, "2026-12-10"]);

  const second = await aiInsightsService.list(BUSINESS, { pageSize: "4", page: "2" });
  assert.deepEqual(second.items.map((item) => item.id), ["hidden-2"]);

  const without = await aiInsightsService.list(BUSINESS, { pageSize: "4", includeHidden: "false" });
  assert.equal(without.total, 3);
  assert.deepEqual(without.items.map((item) => item.id), ["a", "b", "c"]);
  assert.equal("status" in first.items[0], false, "the manual status is gone from the alert");
});

test("lists that hold no stock-risk alerts are still ordered and paged by the database", async () => {
  hides = [hideRow({ variantId: "hidden-1" })];
  visibleRows = [insightRow("a"), insightRow("b"), insightRow("c")].map((row) => ({ ...row, type: "OVERSTOCK" }));
  hiddenRows = [{ ...insightRow("hidden-1"), type: "OVERSTOCK" }];
  const result = await aiInsightsService.list(BUSINESS, { group: "excess", pageSize: "3", page: "1" });
  assert.equal(result.total, 4);
  assert.deepEqual(result.items.map((item) => item.id), ["a", "b", "c"]);
  assert.equal(result.items[0].supply, null);
});

test("all=true answers with every active alert in screen order, so the screen can filter by itself", async () => {
  hides = [hideRow({ variantId: "hidden-1" })];
  activeInsights = [insightRow("hidden-1"), insightRow("a"), { ...insightRow("b"), type: "OVERSTOCK" }, insightRow("c")];
  const all = await aiInsightsService.list(BUSINESS, { all: "true" });
  assert.equal(all.truncated, false);
  assert.equal(all.total, 4);
  assert.deepEqual(all.items.map((item) => item.id), ["a", "b", "c", "hidden-1"]);
  assert.equal(all.items[3].hiddenUntil, "2026-12-10");
  assert.equal(all.items[1].supply, null);
});

test("all=true hides what comes from cost from someone who may not read finance, like the paged list", async () => {
  hides = [];
  activeInsights = [{ ...insightRow("over"), type: "OVERSTOCK", valueAtRisk: 90, metrics: { costPrice: 5, stockValue: 50, daysOfCover: 30 } }];
  const [staff] = (await aiInsightsService.list(BUSINESS, { all: "true" }, false)).items;
  assert.equal(staff.valueAtRisk, null);
  assert.equal("costPrice" in staff.metrics || "stockValue" in staff.metrics, false);
  assert.equal(staff.metrics.daysOfCover, 30);
  const [owner] = (await aiInsightsService.list(BUSINESS, { all: "true" })).items;
  assert.equal(owner.valueAtRisk, 90);
  assert.equal(owner.metrics.costPrice, 5);
});

test("all=true sends only the total once there are too many alerts, so the screen pages on the server", async () => {
  hides = [];
  activeInsights = Array.from({ length: 501 }, (_, index) => insightRow(`row-${index}`));
  const all = await aiInsightsService.list(BUSINESS, { all: "1" });
  assert.deepEqual([all.truncated, all.total, all.items.length], [true, 501, 0]);
});

test("the summary counts only alerts not hidden and reports the hidden ones apart", async () => {
  hides = [hideRow()];
  groups = {
    visible: [{ type: "EXPIRATION_RISK", severity: "MEDIUM", _count: { _all: 1 }, _sum: { valueAtRisk: 40 } }],
    hidden: [],
  };
  activeInsights = [
    { ...insightRow("x1"), valueAtRisk: 100 },
    { ...insightRow("x2"), valueAtRisk: null },
    { ...insightRow("h", VARIANT), severity: "CRITICAL", valueAtRisk: 500 },
  ];
  const summary = await aiInsightsService.summary(BUSINESS);
  assert.equal(summary.totalActive, 3);
  assert.equal(summary.valueAtRisk, 140);
  assert.equal(summary.byGroup.out_of_stock.count, 2);
  assert.equal(summary.covered, 0);
  assert.deepEqual(summary.hidden, { count: 1, bySeverity: { CRITICAL: 1 } });
});

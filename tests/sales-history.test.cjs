require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");

const BUSINESS = "11111111-1111-4111-8111-111111111111";
const TODAY = "2026-12-03";

let insight = { variantId: "v1" };
let promotionRows = [];
let promotionError = null;
const db = {
  $queryRaw: async () => [{ today: TODAY }],
  aiInsight: { findFirst: async ({ where }) => (where.id === "known" ? insight : null) },
  promotion: { findMany: async () => { if (promotionError) throw promotionError; return promotionRows; } },
  category: { findMany: async () => [{ id: "c-parent", parentId: null }, { id: "c-child", parentId: "c-parent" }] },
  productLotItem: { findMany: async () => [{ id: "lot-1" }] },
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };

const buildSnapshotModule = require("../src/modules/ai-insights/snapshot/build-snapshot");
const { buildSalesHistory } = require("../src/modules/ai-insights/sales-history");
const { describePromotions } = require("../src/modules/ai-insights/promotion-notes");
const { aiInsightsService } = require("../src/modules/ai-insights/ai-insights.service");

const WINDOW = 60;
const variant = (overrides = {}) => ({
  variantId: "v1", productTemplateId: "t1", categoryId: "c-child", basePrice: 100, stockAvailable: 12, ageDays: 90, daysSinceLastSale: 3,
  dailySales: Array.from({ length: WINDOW }, (_, index) => (index % 10 === 0 ? 4 : 1)),
  stockoutDays: Array.from({ length: WINDOW }, (_, index) => index >= 50 && index < 53),
  incoming: [{ poId: "p", poCode: "PO-1", qty: 20, arrivalDate: "2026-12-08", overdue: false }],
  ...overrides,
});

const at = (day, time = "00:00") => new Date(`${day}T${time}:00+07:00`);
const promo = (overrides = {}) => ({
  id: "p", name: "Khuyến mãi", discountType: "PERCENTAGE", discountValue: 15, scope: "STORE", minOrderAmount: null,
  startsAt: at("2026-11-07"), endsAt: at("2026-11-10", "23:59"), usageLimit: null, redemptions: 0, productTemplateIds: [], categories: [], ...overrides,
});
const ancestors = { "c-parent": ["c-parent"], "c-child": ["c-child", "c-parent"] };
const product = { productTemplateId: "t1", categoryId: "c-child", basePrice: 100 };

test("the sales history is the series the alert rules read, one entry per day ending on the last complete day", () => {
  const history = buildSalesHistory(variant(), "2026-12-02");
  assert.equal(history.days.length, WINDOW);
  assert.equal(history.days[0].day, "2026-10-04");
  assert.equal(history.days.at(-1).day, "2026-12-02");
  assert.deepEqual(history.days.slice(0, 3).map((day) => day.units), [4, 1, 1]);
  assert.equal(history.days.reduce((sum, day) => sum + day.units, 0), variant().dailySales.reduce((sum, value) => sum + value, 0));
  assert.deepEqual(history.days.filter((day) => day.outOfStock).map((day) => day.day), ["2026-11-23", "2026-11-24", "2026-11-25"]);
  assert.equal(history.stockAvailable, 12);
  assert.deepEqual(history.incoming, [{ poId: "p", poCode: "PO-1", qty: 20, arrivalDate: "2026-12-08", overdue: false }]);
  assert.equal(history.daysSinceLastSale, 3);
  assert.equal(history.promotions, null);
});

test("a product without order or stock data still has a complete history", () => {
  const history = buildSalesHistory(variant({ incoming: undefined, stockoutDays: [] }), "2026-12-02", []);
  assert.equal(history.days.every((day) => day.outOfStock === false), true);
  assert.deepEqual(history.incoming, []);
  assert.deepEqual(history.promotions, []);
});

test("promotions are listed with their name, days, scope and whether they are over, running or coming", () => {
  const notes = describePromotions([
    promo({ id: "ended", name: "Sale cuối tuần" }),
    promo({ id: "running", name: "Áo mùa đông", scope: "CATEGORY", startsAt: at("2026-11-25"), endsAt: at("2026-12-10", "23:59"), categories: [{ id: "c-parent", name: "Áo" }] }),
    promo({ id: "coming", name: "Sản phẩm mới", scope: "PRODUCT", discountType: "FIXED_AMOUNT", discountValue: 20, startsAt: at("2026-12-10"), endsAt: at("2026-12-12", "23:59"), productTemplateIds: ["t1", "t9"] }),
  ], product, ancestors, TODAY);
  assert.deepEqual(notes.map((note) => [note.id, note.state, note.startsOn, note.endsOn]), [
    ["coming", "UPCOMING", "2026-12-10", "2026-12-12"],
    ["running", "ACTIVE", "2026-11-25", "2026-12-10"],
    ["ended", "ENDED", "2026-11-07", "2026-11-10"],
  ]);
  assert.deepEqual(notes[1].categoryNames, ["Áo"]);
  assert.equal(notes[0].productCount, 2);
});

test("only promotions that cut this product's price are listed: other products and basket promotions are left out", () => {
  const notes = describePromotions([
    promo({ id: "other-product", scope: "PRODUCT", productTemplateIds: ["t2"] }),
    promo({ id: "other-category", scope: "CATEGORY", categories: [{ id: "c-other", name: "Quần" }] }),
    promo({ id: "basket", minOrderAmount: 500000 }),
    promo({ id: "mine" }),
  ], product, ancestors, TODAY);
  assert.deepEqual(notes.map((note) => note.id), ["mine"]);
});

test("a promotion that ends at midnight ends the day before, and one that used up its limit counts as over", () => {
  const notes = describePromotions([
    promo({ id: "midnight", endsAt: at("2026-11-11") }),
    promo({ id: "used-up", startsAt: at("2026-11-30"), endsAt: at("2026-12-20", "23:59"), usageLimit: 50, redemptions: 50 }),
  ], product, ancestors, TODAY);
  const byId = Object.fromEntries(notes.map((note) => [note.id, note]));
  assert.equal(byId.midnight.endsOn, "2026-11-10");
  assert.equal(byId["used-up"].state, "ENDED");
  assert.equal(byId["used-up"].usageLimitReached, true);
});

test("a lot promotion is listed only for the product that owns the lot, and carries that lot", () => {
  const notes = describePromotions([
    promo({ id: "mine", scope: "LOT", name: "Giảm lô L1", startsAt: at("2026-12-01"), endsAt: at("2026-12-10", "23:59"), lotItemIds: ["lot-1"] }),
    promo({ id: "other-product", scope: "LOT", lotItemIds: ["lot-9"] }),
  ], product, ancestors, TODAY, new Set(["lot-1", "lot-2"]));
  assert.deepEqual(notes.map((note) => [note.id, note.scope, note.lotItemId, note.state]), [["mine", "LOT", "lot-1", "ACTIVE"]]);
  assert.equal(describePromotions([promo({ id: "mine", scope: "LOT", lotItemIds: ["lot-1"] })], product, ancestors, TODAY).length, 0, "without the product's lots nothing matches");
});

test("the endpoint reads one product with its promotions, answers null when it can no longer be read and rejects an unknown alert", async (t) => {
  let asked;
  promotionRows = [{ ...promo({ id: "ended", name: "Sale cuối tuần" }), targets: [], _count: { redemptions: 0 } }];
  t.mock.method(buildSnapshotModule, "buildSnapshot", async (_business, _today, options) => {
    asked = options;
    return { asOf: "2026-12-02", today: TODAY, variants: [variant()] };
  });
  const result = await aiInsightsService.salesHistory(BUSINESS, "known");
  assert.deepEqual(asked, { variantId: "v1" });
  assert.equal(result.history.days.length, WINDOW);
  assert.equal(result.history.asOf, "2026-12-02");
  assert.deepEqual(result.history.promotions.map((note) => [note.name, note.state]), [["Sale cuối tuần", "ENDED"]]);

  buildSnapshotModule.buildSnapshot.mock.restore();
  t.mock.method(buildSnapshotModule, "buildSnapshot", async () => ({ asOf: "2026-12-02", today: TODAY, variants: [] }));
  assert.deepEqual(await aiInsightsService.salesHistory(BUSINESS, "known"), { history: null });
  await assert.rejects(aiInsightsService.salesHistory(BUSINESS, "missing"), /not found/);
});

test("the sales are still shown when the promotions cannot be read, with the promotions marked unknown", async (t) => {
  t.mock.method(buildSnapshotModule, "buildSnapshot", async () => ({ asOf: "2026-12-02", today: TODAY, variants: [variant()] }));
  t.mock.method(console, "error", () => {});
  promotionError = new Error("database busy");
  t.after(() => { promotionError = null; });
  const result = await aiInsightsService.salesHistory(BUSINESS, "known");
  assert.equal(result.history.days.length, WINDOW);
  assert.equal(result.history.promotions, null);
});

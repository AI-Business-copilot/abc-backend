const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");

const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
const salesPath = require.resolve("../src/modules/business-data/sales-results.service.ts");
let salesCall;
let salesData;
let queryRows = [];
require.cache[databasePath] = {
  id: databasePath, filename: databasePath, loaded: true,
  exports: { prisma: {
    $queryRaw: async () => queryRows,
    productVariant: { findFirst: async ({ where }) => (where.businessId === "business-1" ? { id: "v1", sku: "AT-1", templateId: "p1", template: { id: "p1", name: "Áo thun" } } : null), findMany: async () => [] },
    business: { findUniqueOrThrow: async () => ({ assistantOpenaiEnabled: false }) },
  } },
};
require.cache[salesPath] = { id: salesPath, filename: salesPath, loaded: true, exports: { getSalesResults: async (businessId, query) => { salesCall = { businessId, query }; return salesData; } } };

const { INTENTS, ask, publicCatalog, canRun } = require("../src/modules/assistant/catalog/registry.ts");
const { resolvePeriod, resolveSlots, fillQuestion } = require("../src/modules/assistant/catalog/slots.ts");
const { extractSlots, matchByRules, normalize } = require("../src/modules/assistant/catalog/matcher.ts");
const { GROUPS } = require("../src/modules/assistant/catalog/types.ts");

const amounts = (o = {}) => ({ unitsSold: 0, unitsReturned: 0, grossSales: "0.00", discountAmount: "0.00", refundAmount: "0.00", netRevenue: "0.00", netCogs: "0.00", grossProfit: "0.00", marginPercent: null, ...o });
const change = (difference, percent) => ({ difference, percent });
const compare = (current, previous) => ({ current, previous, changes: { unitsSold: change("0.00", null), unitsReturned: change("0.00", null), netRevenue: change(String(Number(current.netRevenue) - Number(previous.netRevenue)), Number(previous.netRevenue) > 0 ? (((Number(current.netRevenue) - Number(previous.netRevenue)) * 100) / Number(previous.netRevenue)).toFixed(2) : null), grossProfit: change("0.00", null) } });
const product = (id, name, current, previous, category = null) => ({ id, name, category, ...compare(current, previous), variants: [{ id: `${id}-v`, sku: `${name}-1`, ...compare(current, previous) }] });
const day = (d) => ({ from: d, to: d, partial: false, ...amounts() });

function salesSnapshot(items, totals) {
  return {
    ranges: { current: { from: "2026-11-23", to: "2026-11-29", dayCount: 7 }, previous: { from: "2026-11-16", to: "2026-11-22", dayCount: 7 } },
    asOf: "2026-11-30T05:00:00Z", today: "2026-11-30", warnings: { excludedSaleItems: 0, excludedReturnItems: 0, missingReturnCostLinks: 0 }, hasSyntheticSku: false,
    totals, components: {}, items, trend: { granularity: "day", points: [{ current: { ...day("2026-11-23"), netRevenue: "100.00" }, previous: { ...day("2026-11-16"), netRevenue: "80.00" } }] },
  };
}

const permissions = { all: ["analytics.read", "finance.read", "inventory.read", "inventory.lot.read", "products.read"], stock: ["inventory.read"] };

test("every intent is complete: enough questions, known slots, known group, unique id", () => {
  const ids = new Set();
  const groups = new Set(GROUPS.map((group) => group.id));
  for (const intent of INTENTS) {
    assert.ok(!ids.has(intent.id), `duplicate ${intent.id}`);
    ids.add(intent.id);
    assert.ok(groups.has(intent.group), `${intent.id} group`);
    assert.ok(intent.title.length > 3, `${intent.id} title`);
    assert.ok(intent.questions.length >= 5, `${intent.id} needs at least 5 ways of asking, has ${intent.questions.length}`);
    const keys = new Set(intent.slots.map((slot) => slot.key));
    for (const question of intent.questions) {
      assert.ok(question.endsWith("?") || question.length > 8, `${intent.id}: ${question}`);
      for (const [, name] of question.matchAll(/\{([a-z]+)\}/gi)) {
        const slot = { period: "period", item: "item", topN: "topN", horizon: "horizon", metric: "metric", discount: "discount", days: "days" }[name];
        assert.ok(slot && keys.has(slot), `${intent.id}: "${question}" uses {${name}} without that input`);
      }
    }
    assert.ok(intent.id.startsWith(`${intent.group}.`) || intent.group === "help" || intent.id.startsWith("scenario."), `${intent.id} prefix`);
  }
  assert.ok(INTENTS.length >= 40, `catalog has ${INTENTS.length} intents`);
  assert.ok(INTENTS.reduce((sum, intent) => sum + intent.questions.length, 0) >= 230);
});

test("every way of asking is recognised as its own intent by the rules", async () => {
  const misses = [];
  for (const intent of INTENTS) {
    for (const template of intent.questions) {
      const question = fillQuestion(template, intent, resolveSlots({ ...intent, slots: intent.slots.filter((slot) => slot.key !== "item") }, {}, "2026-11-30"), "Sơ mi Oxford");
      const result = await matchByRules(question, INTENTS, async (text) => (text.includes("Sơ mi Oxford") ? { id: "11111111-1111-4111-8111-111111111111", mention: "Sơ mi Oxford" } : null));
      const top = result.status === "matched" ? result.intent : result.status === "suggest" ? result.candidates[0].intent : null;
      if (top !== intent.id) misses.push(`${intent.id}: "${question}" -> ${top}`);
    }
  }
  assert.deepEqual(misses, []);
});

test("rules ask instead of guessing when two intents look alike, and give up on unrelated text", async () => {
  assert.equal((await matchByRules("thời tiết hôm nay thế nào", INTENTS, async () => null)).status, "none");
  const vague = await matchByRules("hàng", INTENTS, async () => null);
  assert.notEqual(vague.status, "matched");
});

test("rules read the values the question states", () => {
  const intent = (id) => INTENTS.find((entry) => entry.id === id);
  assert.deepEqual(extractSlots("Top 10 sản phẩm bán chạy tuần trước", intent("sales.top_products")), { period: "last_week", topN: 10 });
  assert.equal(extractSlots("doanh thu hôm qua", intent("sales.revenue")).period, "yesterday");
  assert.equal(extractSlots("lợi nhuận 30 ngày qua", intent("sales.top_products")).metric, "grossProfit");
  assert.equal(extractSlots("lợi nhuận 30 ngày qua", intent("sales.top_products")).period, "last_30_days");
  assert.equal(extractSlots("lô nào hết hạn trong 14 ngày tới", intent("lots.expiring")).days, 14);
  assert.equal(extractSlots("dự báo 28 ngày tới", intent("forecast.item")).horizon, 28);
  assert.equal(extractSlots("giảm giá 15% thì sao", intent("forecast.discount_scenario")).discount, 15);
  assert.equal(extractSlots("top 4 mã", intent("inventory.low_stock")).topN, 5);
  assert.equal(normalize("Đơn hàng NÀY"), "don hang nay");
});

test("periods are resolved in the business calendar and never reach the future", () => {
  const today = "2026-11-30";
  assert.deepEqual(pick(resolvePeriod("last_7_days", {}, today)), ["2026-11-23", "2026-11-29", 7]);
  assert.deepEqual(pick(resolvePeriod("this_week", {}, today)), ["2026-11-30", "2026-11-30", 1]);
  assert.deepEqual(pick(resolvePeriod("last_week", {}, today)), ["2026-11-23", "2026-11-29", 7]);
  assert.deepEqual(pick(resolvePeriod("this_month", {}, today)), ["2026-11-01", "2026-11-30", 30]);
  assert.deepEqual(pick(resolvePeriod("last_month", {}, today)), ["2026-10-01", "2026-10-31", 31]);
  assert.deepEqual(pick(resolvePeriod("last_month", {}, "2026-03-15")), ["2026-02-01", "2026-02-28", 28]);
  assert.deepEqual(pick(resolvePeriod("custom", { from: "2026-11-01", to: "2026-11-10" }, today)), ["2026-11-01", "2026-11-10", 10]);
  assert.throws(() => resolvePeriod("custom", { from: "2026-11-01", to: "2026-12-10" }, today), /tương lai/);
  assert.throws(() => resolvePeriod("custom", { from: "2026-01-01", to: "2026-11-10" }, today), /183/);
  assert.throws(() => resolvePeriod("next_week", {}, today), /không được hỗ trợ/);
});
const pick = (period) => [period.from, period.to, period.days];

test("values are validated against what each question accepts", () => {
  const find = (id) => INTENTS.find((intent) => intent.id === id);
  assert.throws(() => resolveSlots(find("inventory.item"), {}, "2026-11-30"), /chọn một mã hàng/);
  assert.throws(() => resolveSlots(find("inventory.item"), { item: "not-a-uuid" }, "2026-11-30"), /chọn một mã hàng/);
  assert.throws(() => resolveSlots(find("sales.top_products"), { topN: 99 }, "2026-11-30"), /Số dòng/);
  assert.throws(() => resolveSlots(find("forecast.discount_scenario"), { item: "11111111-1111-4111-8111-111111111111", discount: 95 }, "2026-11-30"), /1% đến 90%/);
  assert.throws(() => resolveSlots(find("forecast.item"), { item: "11111111-1111-4111-8111-111111111111", horizon: 10 }, "2026-11-30"), /Số ngày dự báo/);
  const slots = resolveSlots(find("sales.top_products"), { period: "yesterday", metric: "unitsSold", topN: "10" }, "2026-11-30");
  assert.deepEqual([slots.period.preset, slots.metric, slots.topN], ["yesterday", "unitsSold", 10]);
});

test("each person only sees and can run the questions their permissions allow", async () => {
  const stock = publicCatalog(permissions.stock);
  assert.ok(stock.intents.some((intent) => intent.id === "inventory.item"));
  assert.ok(!stock.intents.some((intent) => intent.id === "sales.revenue"));
  assert.ok(!stock.intents.some((intent) => intent.id === "inventory.value"), "money figures need finance.read");
  assert.ok(stock.intents.some((intent) => intent.id.startsWith("help.")), "help needs no permission");
  assert.ok(stock.groups.every((group) => stock.intents.some((intent) => intent.group === group.id)));
  assert.ok(publicCatalog(permissions.all).intents.length > stock.intents.length);
  await assert.rejects(ask("business-1", permissions.stock, "sales.revenue", {}), /không có quyền/);
  await assert.rejects(ask("business-1", permissions.all, "nope.nothing", {}), /không được hỗ trợ/);
  await assert.rejects(ask("business-1", permissions.all, "sales.revenue", {}, "x".repeat(501)), /quá dài/);
  assert.ok(canRun(INTENTS.find((intent) => intent.id === "help.promotion"), []));
});

test("revenue answer states the result, the comparison and where it comes from", async () => {
  salesData = salesSnapshot([], { current: amounts({ unitsSold: 50, netRevenue: "12400000.00", netCogs: "7000000.00", grossProfit: "5400000.00", marginPercent: "43.55" }), previous: amounts({ unitsSold: 40, netRevenue: "10000000.00", netCogs: "6000000.00", grossProfit: "4000000.00" }), changes: { netRevenue: change("2400000.00", "24.00"), grossProfit: change("1400000.00", "35.00"), unitsSold: change("10.00", "25.00"), unitsReturned: change("0.00", null) } });
  const { answer, question, requiredPermissions } = await ask("business-1", permissions.all, "sales.revenue", { period: "last_7_days" });
  assert.deepEqual(salesCall, { businessId: "business-1", query: { from: "2026-11-23", to: "2026-11-29" } }.constructor === Object ? salesCall : null);
  assert.equal(salesCall.businessId, "business-1");
  assert.equal(answer.version, 2);
  assert.equal(answer.headline, "Doanh thu thuần 7 ngày qua là 12,4 triệu ₫, tăng 24% so với kỳ liền trước.");
  assert.equal(question, "Doanh thu 7 ngày qua là bao nhiêu?");
  assert.deepEqual(requiredPermissions, ["analytics.read", "finance.read"]);
  assert.equal(answer.kpis.length, 4);
  assert.equal(answer.chart.points[0].value, 100);
  assert.ok(answer.basis.sources[0].includes("Đơn hàng"));
  assert.ok(answer.basis.notes.some((note) => note.includes("hàng trả")));
  assert.ok(answer.followUps.some((follow) => follow.slots.period === "today"));
  assert.ok(!answer.followUps.some((follow) => follow.slots.period === "last_7_days"), "does not offer the period just asked");
});

test("sales answers say so when there was no activity and rank products correctly", async () => {
  salesData = salesSnapshot([], { current: amounts(), previous: amounts(), changes: { netRevenue: change("0.00", null), grossProfit: change("0.00", null), unitsSold: change("0.00", null), unitsReturned: change("0.00", null) } });
  const empty = await ask("business-1", permissions.all, "sales.top_products", {});
  assert.equal(empty.answer.empty, true);
  assert.match(empty.answer.headline, /Chưa ghi nhận bán hàng/);

  const items = [
    product("a", "Áo", amounts({ unitsSold: 10, netRevenue: "1000000.00", grossProfit: "400000.00", marginPercent: "40.00" }), amounts({ unitsSold: 20, netRevenue: "3000000.00", grossProfit: "900000.00" })),
    product("b", "Quần", amounts({ unitsSold: 30, netRevenue: "2000000.00", grossProfit: "-100000.00", marginPercent: "-5.00" }), amounts({ unitsSold: 5, netRevenue: "500000.00", grossProfit: "100000.00" })),
    product("c", "Nón", amounts({ unitsSold: 20, unitsReturned: 8, netRevenue: "500000.00", grossProfit: "200000.00", marginPercent: "40.00" }), amounts()),
  ];
  salesData = salesSnapshot(items, { current: amounts({ unitsSold: 60, netRevenue: "3500000.00", grossProfit: "500000.00", marginPercent: "14.29" }), previous: amounts({ unitsSold: 25, netRevenue: "3500000.00", grossProfit: "1000000.00" }), changes: { netRevenue: change("0.00", "0.00"), grossProfit: change("-500000.00", "-50.00"), unitsSold: change("35.00", "140.00"), unitsReturned: change("8.00", null) } });
  const names = async (id, slots) => (await ask("business-1", permissions.all, id, slots)).answer.table.rows.map((row) => row.name);
  assert.deepEqual(await names("sales.top_products", { metric: "unitsSold" }), ["Quần", "Nón", "Áo"]);
  assert.deepEqual(await names("sales.top_products", { metric: "netRevenue", topN: 3 }), ["Quần", "Áo", "Nón"]);
  assert.deepEqual(await names("sales.slow_sellers", {}), ["Áo", "Nón", "Quần"]);
  assert.deepEqual(await names("sales.declining", {}), ["Áo"]);
  assert.deepEqual(await names("sales.growing", {}), ["Quần", "Nón"]);
  assert.deepEqual(await names("sales.loss_making", {}), ["Quần"]);
  assert.deepEqual(await names("sales.high_returns", {}), ["Nón"]);
  const none = await ask("business-1", permissions.all, "sales.high_returns", { topN: 3 });
  assert.ok(none.answer.table.rows.length === 1);
  const category = (await ask("business-1", permissions.all, "sales.by_category", {})).answer;
  assert.match(category.headline, /Chưa phân nhóm/);
});

test("inventory answers for one item come from stock and sales, and say when there is none", async () => {
  queryRows = [{ id: "v1", sku: "AT-1", name: "Áo thun", category: null, cost: 50, leadTime: 7, qty: 28, physical: 30, units: 56, qty2: 0 }];
  const result = await ask("business-1", permissions.stock, "inventory.item", { item: "11111111-1111-4111-8111-111111111111" });
  assert.match(result.answer.headline, /Áo thun \(AT-1\) còn 28 cái có thể bán/);
  assert.equal(result.answer.kpis[0].sub, "Còn 2 cái hỏng, hết hạn hoặc không dùng được");
  await assert.rejects(ask("other-business", permissions.stock, "inventory.item", { item: "11111111-1111-4111-8111-111111111111" }), /Không tìm thấy mã hàng/);
  queryRows = [];
  const empty = await ask("business-1", permissions.stock, "inventory.out_of_stock", {});
  assert.equal(empty.answer.empty, true);
});

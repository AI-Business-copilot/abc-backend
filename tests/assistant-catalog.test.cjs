const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");

function mock(path, exports) {
  const resolved = require.resolve(path);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

// What each raw query returns, picked by what the query reads. Order totals come in the order they are asked.
const db = { stock: [], sold: [], incoming: [], orders: [], units: [], purchaseOrders: [], receipts: [], spend: [], expenses: [], returns: null, audit: [], lastCosts: [], offers: [] };
function rawQuery(strings) {
  const sql = strings.join("?");
  if (sql.includes("hr_payroll_payments")) return db.expenses.shift() ?? [];
  if (sql.includes("customer_returns")) return [db.returns ?? { slips: 0, refund: 0 }];
  if (sql.includes("stock_audit_items")) return db.audit;
  if (sql.includes("actual_cost")) return db.lastCosts;
  if (sql.includes("supply_price")) return db.offers;
  if (sql.includes("po_code")) return db.purchaseOrders;
  if (sql.includes("\"physical\"")) return db.stock;
  if (sql.includes("GROUP BY oi.\"variant_id\"")) return db.sold;
  if (sql.includes("purchase_order_items")) return db.incoming;
  if (sql.includes("AS \"orders\"")) return [db.orders.shift() ?? { orders: 0, net: 0 }];
  if (sql.includes("AS \"units\"")) return [db.units.shift() ?? { units: 0 }];
  if (sql.includes("\"oldest\"")) return db.receipts;
  if (sql.includes("purchase_receipts")) return db.spend;
  return [];
}
let costs = [];
let suppliers = [];
let scrapPending = 0;
let lastAudit = null;
mock("../src/shared/infrastructure/database/prisma.client.ts", { prisma: {
  $queryRaw: async (strings) => rawQuery(strings),
  productVariant: {
    findFirst: async ({ where }) => (where.businessId === "business-1" ? { id: "v1", sku: "AT-1", templateId: "p1", template: { id: "p1", name: "Áo thun" } } : null),
    findMany: async (query) => (query.select?.costPrice ? costs : []),
  },
  business: { findUniqueOrThrow: async () => ({ assistantOpenaiEnabled: false }) },
  supplier: { findMany: async () => suppliers },
  scrapOrder: { count: async () => scrapPending },
  stockAudit: { findFirst: async () => lastAudit },
  aiInsightRun: { findFirst: async () => ({ finishedAt: new Date(), dataAsOf: new Date("2026-12-06T00:00:00Z") }) },
} });

let salesCall;
let salesData;
mock("../src/modules/business-data/sales-results.service.ts", { getSalesResults: async (businessId, query) => { salesCall = { businessId, query }; return salesData; } });
let restock = { items: [], summary: { pendingAmount: "0.00" }, forecastAsOf: "2026-12-06", forecastReady: true };
mock("../src/modules/ai-forecast/replenishment.service.ts", { replenishmentService: { list: async () => restock } });
let attention = [];
mock("../src/modules/inventory/services/lot.service.ts", { LotService: class { async getLotAttention() { return { items: attention, total: attention.length, summary: {} }; } } });
let risky = [];
mock("../src/modules/ai-insights/ai-insights.service.ts", { STALE_DATA_HOURS: 36, aiInsightsService: { list: async () => ({ items: risky, total: risky.length }) } });
const simulation = require("../src/modules/business-data/profit-simulation.service.ts");
mock("../src/modules/business-data/profit-simulation.service.ts", { ...simulation, getSimulationBasis: async () => { throw new Error("no forecast in tests"); } });

const { INTENTS, RENAMED, ask, publicCatalog, canRun, intentById } = require("../src/modules/assistant/catalog/registry.ts");
const { resolvePeriod, resolveSlots, fillQuestion } = require("../src/modules/assistant/catalog/slots.ts");
const { extractSlots, matchByRules, normalize } = require("../src/modules/assistant/catalog/matcher.ts");
const { GROUPS } = require("../src/modules/assistant/catalog/types.ts");
const { shopFactors, profitLeft } = require("../src/modules/assistant/catalog/profit-factors.ts");

const amounts = (o = {}) => ({ unitsSold: 0, unitsReturned: 0, grossSales: "0.00", discountAmount: "0.00", refundAmount: "0.00", netRevenue: "0.00", netCogs: "0.00", grossProfit: "0.00", marginPercent: null, ...o });
/** Amounts of a period from its sales and cost, with nothing discounted or returned. */
const sold = (units, revenue, cost) => amounts({ unitsSold: units, grossSales: revenue, netRevenue: revenue, netCogs: cost, grossProfit: (Number(revenue) - Number(cost)).toFixed(2), marginPercent: Number(revenue) > 0 ? (((Number(revenue) - Number(cost)) * 100) / Number(revenue)).toFixed(2) : null });
const change = (current, previous) => ({ difference: (current - previous).toFixed(2), percent: previous > 0 ? (((current - previous) * 100) / previous).toFixed(2) : null });
const compare = (current, previous) => ({
  current, previous,
  changes: {
    unitsSold: change(current.unitsSold, previous.unitsSold), unitsReturned: change(current.unitsReturned, previous.unitsReturned),
    netRevenue: change(Number(current.netRevenue), Number(previous.netRevenue)), grossProfit: change(Number(current.grossProfit), Number(previous.grossProfit)),
  },
});
const product = (id, name, current, previous) => ({ id, name, category: null, ...compare(current, previous), variants: [] });
const day = (d, revenue) => ({ from: d, to: d, partial: false, ...amounts({ netRevenue: revenue }) });
const zeroReturn = { units: 0, cost: "0.00", refund: "0.00", loss: "0.00", slips: 0, estimatedLines: 0 };
const noLoss = { units: 0, value: "0.00", orders: 0 };

function salesSnapshot(items, totals, lotImpact = { loss: { current: noLoss, previous: noLoss }, vendorReturn: { current: zeroReturn, previous: zeroReturn }, products: [] }) {
  return {
    ranges: { current: { from: "2026-11-23", to: "2026-11-29", dayCount: 7 }, previous: { from: "2026-11-16", to: "2026-11-22", dayCount: 7 } },
    asOf: "2026-11-30T05:00:00Z", today: "2026-11-30", warnings: { excludedSaleItems: 0, excludedReturnItems: 0, missingReturnCostLinks: 0 }, hasSyntheticSku: false,
    totals, components: {}, items, lotImpact,
    trend: { granularity: "day", points: [{ current: day("2026-11-23", "100.00"), previous: day("2026-11-16", "80.00") }] },
  };
}

// Sữa rửa mặt sells less, its lot went back to the supplier at a loss and some of it was destroyed; Kem sells more but costs more.
const vendorNow = { units: 40, cost: "2000000.00", refund: "1000000.00", loss: "1000000.00", slips: 2, estimatedLines: 0 };
const scrapNow = { units: 6, value: "120000.00", orders: 1 };
const shopItems = [
  product("p1", "Sữa rửa mặt", sold(10, "1000000.00", "600000.00"), sold(30, "3000000.00", "1800000.00")),
  product("p2", "Kem", sold(20, "2000000.00", "1200000.00"), sold(10, "1000000.00", "500000.00")),
];
const shopSales = () => salesSnapshot(shopItems, compare(sold(30, "3000000.00", "1800000.00"), sold(40, "4000000.00", "2300000.00")), {
  loss: { current: scrapNow, previous: noLoss }, vendorReturn: { current: vendorNow, previous: zeroReturn },
  products: [{ productId: "p1", productName: "Sữa rửa mặt", loss: { current: scrapNow, previous: noLoss }, vendorReturn: { current: vendorNow, previous: zeroReturn }, lots: [{ lotNumber: "L2", stoppedOn: "2026-11-25" }] }],
});

const permissions = {
  all: ["analytics.read", "finance.read", "inventory.read", "inventory.lot.read", "products.read"],
  stock: ["inventory.read"],
};
const ITEM = "11111111-1111-4111-8111-111111111111";

test("the catalog keeps only the owner's key questions, each complete and in a known group", () => {
  assert.equal(INTENTS.length, 17);
  assert.deepEqual(GROUPS.map((group) => group.id), ["today", "sales", "stock", "lots", "money", "product"]);
  const ids = new Set();
  for (const intent of INTENTS) {
    assert.ok(!ids.has(intent.id), `duplicate ${intent.id}`);
    ids.add(intent.id);
    assert.ok(intent.id.startsWith(`${intent.group}.`), `${intent.id} prefix`);
    assert.ok(intent.title.length > 3 && intent.hint.length > 10, `${intent.id} title and hint`);
    assert.ok(intent.questions.length >= 6, `${intent.id} needs at least 6 ways of asking, has ${intent.questions.length}`);
    const keys = new Set(intent.slots.map((slot) => slot.key));
    for (const question of intent.questions) {
      for (const [, name] of question.matchAll(/\{([a-z]+)\}/gi)) assert.ok(keys.has(name), `${intent.id}: "${question}" uses {${name}} without that input`);
    }
  }
  for (const group of GROUPS) {
    const count = INTENTS.filter((intent) => intent.group === group.id).length;
    assert.ok(count >= 1 && count <= 4, `${group.id} has ${count} questions`);
  }
  // Every merged question points at one that exists; dropped ones are refused.
  for (const [old, now] of Object.entries(RENAMED)) assert.ok(ids.has(now), `${old} -> ${now}`);
  assert.equal(intentById("sales.revenue").id, "sales.overview");
  assert.equal(intentById("help.promotion"), undefined);
  assert.equal(intentById("data.freshness"), undefined);
});

test("every way of asking is recognised as its own question by the rules", async () => {
  const misses = [];
  for (const intent of INTENTS) {
    for (const template of intent.questions) {
      const question = fillQuestion(template, intent, resolveSlots({ ...intent, slots: intent.slots.filter((slot) => slot.key !== "item") }, {}, "2026-11-30"), "Sơ mi Oxford");
      const result = await matchByRules(question, INTENTS, async (text) => (text.includes("Sơ mi Oxford") ? { id: ITEM, mention: "Sơ mi Oxford" } : null));
      const top = result.status === "matched" ? result.intent : result.status === "suggest" ? result.candidates[0].intent : null;
      if (top !== intent.id) misses.push(`${intent.id}: "${question}" -> ${top}`);
    }
  }
  assert.deepEqual(misses, []);
});

test("free text the owner types lands on the right question", async () => {
  const cases = [
    ["hôm nay cửa hàng thế nào", "today.overview"], ["có việc gì cần làm không", "today.todo"], ["doanh thu tuần này", "sales.overview"],
    ["lãi tháng trước bao nhiêu", "sales.overview"], ["món nào bán chạy nhất", "sales.top_products"], ["hàng nào bán lỗ", "sales.low_margin"],
    ["cần nhập hàng gì", "stock.to_order"], ["hàng nào tồn nhiều", "stock.tied_capital"], ["hàng đặt về chưa", "stock.pending_orders"],
    ["lô nào sắp hết hạn", "lots.to_handle"], ["nợ nhà cung cấp bao nhiêu", "money.supplier_debt"],
    ["hôm nay thế nào", "today.overview"], ["tuần này lãi bao nhiêu", "sales.overview"], ["sao tuần này bán ít vậy", "sales.overview"],
    ["có cảnh báo gì không", "today.todo"], ["cần làm gì hôm nay", "today.todo"], ["hàng gì sắp hết", "stock.to_order"],
    ["tháng này nhập hàng hết bao nhiêu", "money.purchase_spend"], ["mặt hàng nào bán chạy tháng này", "sales.top_products"],
    ["lãi thực tháng này", "money.real_profit"], ["trừ chi phí còn lãi bao nhiêu", "money.real_profit"], ["chi phí tháng này hết bao nhiêu", "money.real_profit"],
    ["chi phí nhập hàng tháng này", "money.purchase_spend"], ["tháng này lãi bao nhiêu", "sales.overview"],
    ["kiểm kê lệch bao nhiêu", "stock.audit_diff"], ["có bị mất hàng không", "stock.audit_diff"],
    ["tháng này hủy hàng mất bao nhiêu", "lots.loss"], ["mất bao nhiêu vì hàng hết hạn", "lots.loss"], ["hàng hết hạn trị giá bao nhiêu", "lots.to_handle"],
  ];
  const strict = [];
  for (const [question, expected] of cases) {
    const result = await matchByRules(question, INTENTS, async () => null);
    if (result.status !== "matched" || result.intent !== expected) strict.push(`"${question}" was not answered directly (${result.status})`);
  }
  assert.deepEqual(strict, []);
  const misses = [];
  for (const [question, expected] of cases) {
    const result = await matchByRules(question, INTENTS, async () => null);
    const top = result.status === "matched" ? result.intent : result.status === "suggest" ? result.candidates[0].intent : null;
    if (top !== expected) misses.push(`"${question}" -> ${top} (${result.status}), expected ${expected}`);
  }
  assert.deepEqual(misses, []);
  assert.equal((await matchByRules("thời tiết hôm nay thế nào", INTENTS, async () => null)).status, "none");
  assert.notEqual((await matchByRules("hàng", INTENTS, async () => null)).status, "matched");
});

test("rules read the values the question states", () => {
  const intent = (id) => INTENTS.find((entry) => entry.id === id);
  assert.deepEqual(extractSlots("Top 10 sản phẩm bán chạy tuần trước", intent("sales.top_products")), { period: "last_week", topN: 10 });
  assert.equal(extractSlots("doanh thu hôm qua", intent("sales.overview")).period, "yesterday");
  assert.equal(extractSlots("lợi nhuận 30 ngày qua", intent("sales.top_products")).metric, "grossProfit");
  assert.equal(extractSlots("lợi nhuận 30 ngày qua", intent("sales.top_products")).period, "last_30_days");
  assert.equal(extractSlots("giảm giá 15% thì sao", intent("product.discount")).discount, 15);
  assert.equal(extractSlots("dự báo 28 ngày tới", intent("product.discount")).horizon, 28);
  assert.equal(extractSlots("top 4 mã", intent("stock.tied_capital")).topN, 5);
  // Lists of things to do have no ranking input, and a period the question does not offer is left to its default.
  assert.equal(extractSlots("top 4 mã", intent("stock.to_order")).topN, undefined);
  assert.equal(extractSlots("lãi thực hôm nay", intent("money.real_profit")).period, undefined);
  assert.equal(extractSlots("lãi thực tháng trước", intent("money.real_profit")).period, "last_month");
  assert.equal(normalize("Đơn hàng NÀY"), "don hang nay");
});

test("periods are resolved in the business calendar and never reach the future", () => {
  const today = "2026-11-30";
  const pick = (period) => [period.from, period.to, period.days];
  assert.deepEqual(pick(resolvePeriod("last_7_days", {}, today)), ["2026-11-23", "2026-11-29", 7]);
  assert.deepEqual(pick(resolvePeriod("this_week", {}, today)), ["2026-11-30", "2026-11-30", 1]);
  assert.deepEqual(pick(resolvePeriod("last_month", {}, "2026-03-15")), ["2026-02-01", "2026-02-28", 28]);
  assert.deepEqual(pick(resolvePeriod("custom", { from: "2026-11-01", to: "2026-11-10" }, today)), ["2026-11-01", "2026-11-10", 10]);
  assert.throws(() => resolvePeriod("custom", { from: "2026-11-01", to: "2026-12-10" }, today), /tương lai/);
  assert.throws(() => resolvePeriod("next_week", {}, today), /không được hỗ trợ/);
});

test("values are validated against what each question accepts", () => {
  const find = (id) => INTENTS.find((intent) => intent.id === id);
  assert.throws(() => resolveSlots(find("product.overview"), {}, "2026-11-30"), /chọn một mã hàng/);
  assert.throws(() => resolveSlots(find("product.overview"), { item: "not-a-uuid" }, "2026-11-30"), /chọn một mã hàng/);
  assert.throws(() => resolveSlots(find("sales.top_products"), { topN: 99 }, "2026-11-30"), /Số dòng/);
  assert.throws(() => resolveSlots(find("product.discount"), { item: ITEM, discount: 95 }, "2026-11-30"), /1% đến 90%/);
  const slots = resolveSlots(find("sales.top_products"), { period: "yesterday", metric: "unitsSold", topN: "10" }, "2026-11-30");
  assert.deepEqual([slots.period.preset, slots.metric, slots.topN], ["yesterday", "unitsSold", 10]);
});

test("each person only sees and can run the questions their permissions allow", async () => {
  const stock = publicCatalog(permissions.stock);
  assert.deepEqual(stock.intents.map((intent) => intent.id), ["stock.audit_diff", "product.overview"]);
  assert.deepEqual(stock.groups.map((group) => group.id), ["stock", "product"]);
  assert.equal(publicCatalog(permissions.all).intents.length, 17);
  assert.equal(publicCatalog([]).intents.length, 0);
  assert.ok(!canRun(INTENTS.find((intent) => intent.id === "stock.tied_capital"), permissions.stock), "money figures need finance.read");
  await assert.rejects(ask("business-1", permissions.stock, "sales.overview", {}), /không có quyền/);
  await assert.rejects(ask("business-1", permissions.stock, "sales.revenue", {}), /không có quyền/, "an old question keeps the permissions of the new one");
  await assert.rejects(ask("business-1", permissions.all, "help.promotion", {}), /không được hỗ trợ/);
  await assert.rejects(ask("business-1", permissions.all, "sales.overview", {}, "x".repeat(501)), /quá dài/);
});

test("how sales went: revenue, the profit left after stock losses, and the factors that moved it, adding up exactly", async () => {
  salesData = shopSales();
  const { answer, question, requiredPermissions } = await ask("business-1", permissions.all, "sales.overview", { period: "last_7_days" });
  assert.equal(salesCall.businessId, "business-1");
  assert.equal(question, "Bán hàng 7 ngày qua thế nào?");
  assert.deepEqual(requiredPermissions, ["analytics.read", "finance.read"]);
  assert.equal(answer.headline, "7 ngày qua doanh thu 3 triệu ₫ (giảm 25% so với kỳ liền trước), lãi 80.000 ₫, lãi giảm 1,6 triệu ₫. Giảm chủ yếu vì mất vốn khi trả NCC (−1 triệu ₫) và bán ít hơn (−300.000 ₫).");
  assert.equal(answer.tone, "warn");
  assert.deepEqual(answer.kpis.map((kpi) => [kpi.label, kpi.value]), [["Doanh thu", "3 triệu ₫"], ["Lãi còn lại", "80.000 ₫"], ["Mất do hàng tồn", "1,1 triệu ₫"]]);
  assert.equal(answer.kpis[2].sub, "Hủy 120.000 ₫ · trả NCC mất 1 triệu ₫");
  assert.deepEqual(answer.table.rows, [
    { factor: "Mất vốn khi trả NCC", value: "−1 triệu ₫" }, { factor: "Bán ít hơn", value: "−300.000 ₫" },
    { factor: "Giá nhập tăng", value: "−200.000 ₫" }, { factor: "Hủy hàng nhiều hơn", value: "−120.000 ₫" },
  ]);
  // The factors add up exactly to the move of the profit left: from 1,7 million last period to 80.000 now, in cents.
  const factors = shopFactors(salesData);
  assert.equal(factors.reduce((sum, factor) => sum + factor.value, 0), (80000 - 1700000) * 100);
  assert.deepEqual([profitLeft(salesData, "current"), profitLeft(salesData, "previous")], [8000000, 170000000]);
  assert.ok(answer.basis.notes[0].startsWith("Lãi còn lại = lợi nhuận gộp"));
  assert.ok(answer.followUps.length <= 3);
  // Stock was lost this period, so the loss is offered before the best sellers; the real profit comes last.
  assert.deepEqual(answer.followUps.map((follow) => follow.intent), ["sales.profit_drop", "lots.loss", "money.real_profit"]);
  // Real profit over 7 days would mislead, so it is offered for this month.
  assert.deepEqual([answer.followUps[2].label, answer.followUps[2].slots], ["Lãi thực tháng này sau chi phí?", { period: "this_month" }]);
});

test("old questions saved in conversations run as the question that replaced them", async () => {
  salesData = shopSales();
  const { answer } = await ask("business-1", permissions.all, "sales.revenue", { period: "last_7_days" });
  assert.equal(answer.intent, "sales.overview");
  assert.equal(answer.title, "Kết quả bán hàng và vì sao lãi thay đổi");
});

test("which products pulled profit down, why, and which sell at a loss or a thin margin", async () => {
  salesData = shopSales();
  const drop = (await ask("business-1", permissions.all, "sales.profit_drop", {})).answer;
  assert.equal(drop.headline, "1 sản phẩm làm lãi giảm tổng 1,9 triệu ₫ so với kỳ trước; giảm nhiều nhất là Sữa rửa mặt (−1,9 triệu ₫, vì mất vốn khi trả NCC).");
  assert.deepEqual(drop.table.rows, [{ name: "Sữa rửa mặt", change: "−1,9 triệu ₫", reason: "Mất vốn khi trả NCC", units: "10 (30)" }]);
  const top = (await ask("business-1", permissions.all, "sales.top_products", { metric: "unitsSold" })).answer;
  assert.deepEqual(top.table.rows.map((row) => row.name), ["Kem", "Sữa rửa mặt"]);
  assert.match(top.headline, /^Kem dẫn đầu số lượng bán 7 ngày qua với 20 sản phẩm \(66,7% tổng số lượng bán\)/);

  salesData = salesSnapshot([
    product("a", "Áo", sold(10, "1000000.00", "600000.00"), amounts()),
    product("b", "Quần", sold(5, "500000.00", "550000.00"), amounts()),
    product("c", "Mũ", sold(5, "1000000.00", "800000.00"), amounts()),
  ], compare(sold(20, "2500000.00", "1950000.00"), amounts()));
  // The shop's margin is 22%; Mũ (20%) is not 10 points below it, so only the loss counts.
  const thin = (await ask("business-1", permissions.all, "sales.low_margin", {})).answer;
  assert.deepEqual(thin.table.rows.map((row) => [row.name, row.state]), [["Quần", "Bán lỗ"]]);
  assert.equal(thin.headline, "1 sản phẩm bán lỗ 7 ngày qua; đáng lo nhất là Quần (lỗ 50.000 ₫).");

  salesData = salesSnapshot([], compare(amounts(), amounts()));
  const empty = (await ask("business-1", permissions.all, "sales.top_products", {})).answer;
  assert.equal(empty.empty, true);
  assert.match(empty.headline, /Chưa ghi nhận bán hàng/);
});

test("today compares with the same time yesterday, and the last 7 days with the 7 before", async () => {
  salesData = shopSales();
  db.orders = [{ orders: 5, net: 2000000 }, { orders: 4, net: 1600000 }, { orders: 10, net: 4000000 }];
  const { answer } = await ask("business-1", permissions.all, "today.overview", {});
  assert.match(answer.headline, /^Đến \d\d:\d\d hôm nay bán được 2 triệu ₫ \(5 đơn\), tăng 25% so với cùng giờ hôm qua\. 7 ngày qua doanh thu 3 triệu ₫ \(giảm 25% so với 7 ngày trước đó\), lãi còn lại 80\.000 ₫\.$/);
  assert.deepEqual(answer.kpis.map((kpi) => kpi.value), ["2 triệu ₫", "4 triệu ₫", "3 triệu ₫"]);
  assert.match(answer.kpis[0].sub, /^5 đơn · cùng giờ hôm qua 1,6 triệu ₫ \(\+25%\)$/);
  assert.equal(answer.chart.compareLabel, "7 ngày trước đó");
  // The 7 days end yesterday.
  assert.deepEqual(salesCall.query, { from: resolvePeriod("last_7_days", {}, addDay(salesCall.query.to)).from, to: salesCall.query.to });
  assert.deepEqual(answer.followUps.map((follow) => follow.intent), ["today.todo", "sales.overview"]);
});
const addDay = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

const lot = (over) => ({
  lotItemId: "li-1", lotId: "l-1", lotNumber: "L2", productId: "p1", productName: "Sữa rửa mặt", variantId: "v-srm", sku: "SRM-1",
  expirationDate: new Date("2026-12-21T00:00:00Z"), daysUntilExpiry: 14, kind: "AT_MARK", quantity: 10, shelfCell: null, handling: "NONE", scrapOrder: null,
  lotHandling: { nextAction: "RETURN", onShelf: 10, return: { returnableQty: 10, deadline: "2026-12-08", opensOn: "2026-11-21", refundPct: 50, supplier: { id: "s1", name: "NCC B" } } },
  ...over,
});
const lotsNow = () => [
  lot({ lotItemId: "li-2", lotNumber: "L-EXP", variantId: "v1", productName: "Áo thun", kind: "EXPIRED", quantity: 4, daysUntilExpiry: -2, expirationDate: new Date("2026-12-05T00:00:00Z"), lotHandling: { nextAction: "SCRAP", onShelf: 4, return: { returnableQty: 0, deadline: null, opensOn: null, refundPct: null, supplier: null } } }),
  lot({ lotItemId: "li-3", lotNumber: "L3", lotHandling: { nextAction: "WAIT_RETURN", onShelf: 0, return: { returnableQty: 0, deadline: "2026-12-30", opensOn: "2026-12-15", refundPct: 50, supplier: { id: "s1", name: "NCC B" } } } }),
  lot({ lotItemId: "li-4", lotNumber: "L4", lotHandling: { nextAction: "RETURN", onShelf: 3, return: { returnableQty: 3, deadline: "2026-12-12", opensOn: null, refundPct: null, supplier: { id: "s1", name: "NCC B" } } }, quantity: 3 }),
  lot(),
];

test("lots to handle: the ones that can still go back come first by deadline, with what to do and what they are worth", async () => {
  attention = lotsNow();
  costs = [{ id: "v-srm", costPrice: 110000 }, { id: "v1", costPrice: 50000 }];
  risky = [{ current: true, reasonCode: "DEMAND_BELOW_STOCK_BEFORE_EXPIRY", productName: "Kem", lotNumber: "K1", sku: "KEM-1", expirationDate: "2027-01-10", severity: "HIGH", metrics: { atRiskQty: 7 } }];
  const { answer } = await ask("business-1", permissions.all, "lots.to_handle", {});
  assert.equal(answer.headline, "2 lô còn trả NCC được (hạn chót sớm nhất 08/12/2026); 1 lô cần cách ly hoặc hủy; 1 lô sắp đến mốc mà bán không kịp; 1 lô đã xử lý, đang chờ. Hàng cần xử lý trị giá khoảng 1,6 triệu ₫ theo giá vốn.");
  assert.deepEqual(answer.table.rows.map((row) => [row.lot, row.todo]), [
    ["L2", "Trả 10 cho NCC B trước hết 08/12/2026, hoàn 50%"],
    ["L4", "Trả 3 cho NCC B trước hết 12/12/2026"],
    ["L-EXP", "Hết hạn, lập phiếu hủy"],
    ["L3", "Đã cách ly, chờ đến hạn trả NCC (từ 15/12/2026)"],
    ["K1", "Sắp đến mốc, bán không kịp: đẩy bán hoặc khuyến mãi"],
  ]);
  assert.deepEqual(answer.kpis.map((kpi) => kpi.value), ["2 lô", "1 lô", "1 lô"]);
  assert.deepEqual(answer.actions[0], { label: "Lập phiếu trả NCC", to: "/purchases/returns?lotItemId=li-1" });

  // Without finance.read the value is left out; without lots there is nothing to do.
  const noMoney = (await ask("business-1", ["inventory.lot.read"], "lots.to_handle", {})).answer;
  assert.ok(!/giá vốn/.test(noMoney.headline));
  assert.equal(noMoney.kpis[2].value, "—");
  attention = []; risky = [];
  const none = (await ask("business-1", permissions.all, "lots.to_handle", {})).answer;
  assert.equal(none.empty, true);
});

test("what needs doing now gathers restocking, lots, scrap approvals and late or draft orders, urgent first", async () => {
  restock = { items: [{ variantId: "v1", productName: "Áo thun", suggestedQty: 12, status: "PENDING", urgency: "CRITICAL", orderByDate: "2026-12-09", stockoutDate: "2026-12-10", supplierName: "NCC A", supply: null }], summary: { pendingAmount: "600000.00" }, forecastAsOf: "2026-12-06", forecastReady: true };
  attention = lotsNow();
  scrapPending = 2;
  db.purchaseOrders = [
    { id: "po1", code: "PO-1", supplier: "NCC A", status: "ORDERED", expected: "2020-01-01", remaining: 5, amount: 100000 },
    { id: "po2", code: "PO-2", supplier: "NCC B", status: "DRAFT", expected: null, remaining: 3, amount: 50000 },
  ];
  const { answer } = await ask("business-1", permissions.all, "today.todo", {});
  assert.equal(answer.headline, "Có 5 việc cần làm: nhập hàng sắp hết; trả hàng cận date cho NCC; cách ly hoặc hủy lô cận date, hết hạn; theo dõi đơn nhập; duyệt phiếu hủy.");
  assert.equal(answer.table.rows[1].detail, "2 lô còn trả được; sớm nhất Sữa rửa mặt (lô L2) hạn chót 08/12/2026");
  assert.equal(answer.table.rows[3].detail, "1 đơn trễ hẹn, 1 đơn nháp chờ duyệt");
  assert.equal(answer.actions.length, 2);
  assert.deepEqual(answer.followUps.map((follow) => follow.intent), ["stock.to_order", "lots.to_handle", "stock.pending_orders"]);

  // Someone who cannot see lots does not get them.
  const analyst = (await ask("business-1", ["analytics.read"], "today.todo", {})).answer;
  assert.equal(analyst.headline, "Có 1 việc cần làm: nhập hàng sắp hết.");
  restock = { ...restock, items: [] }; attention = []; scrapPending = 0; db.purchaseOrders = [];
  assert.equal((await ask("business-1", permissions.all, "today.todo", {})).answer.headline, "Hiện không có việc gì cần xử lý gấp.");
});

test("stock: what ties up money, and the purchase orders still open", async () => {
  db.stock = [
    { id: "a", sku: "A-1", name: "Áo len", category: null, cost: 10000, leadTime: 7, qty: 100, physical: 100 },
    { id: "b", sku: "B-1", name: "Bút", category: null, cost: 50000, leadTime: 7, qty: 10, physical: 10 },
    { id: "c", sku: "C-1", name: "Cốc", category: null, cost: 2000, leadTime: 7, qty: 200, physical: 200 },
  ];
  db.sold = [{ id: "b", units: 28 }, { id: "c", units: 56 }];
  const tied = (await ask("business-1", permissions.all, "stock.tied_capital", {})).answer;
  assert.equal(tied.headline, "Kho đang giữ 1,9 triệu ₫ vốn; 1,4 triệu ₫ (73,7%) nằm ở 2 mã bán chậm, nhiều nhất là Áo len (1 triệu ₫).");
  assert.deepEqual(tied.table.rows.map((row) => [row.name, row.cover]), [["Áo len", "Không bán được"], ["Cốc", "100 ngày"]]);

  db.purchaseOrders = [
    { id: "po3", code: "PO-3", supplier: "NCC C", status: "ORDERED", expected: "2999-01-01", remaining: 2, amount: 20000 },
    { id: "po2", code: "PO-2", supplier: "NCC B", status: "DRAFT", expected: null, remaining: 3, amount: 50000 },
    { id: "po1", code: "PO-1", supplier: "NCC A", status: "PARTIALLY_RECEIVED", expected: "2020-01-01", remaining: 5, amount: 100000 },
  ];
  const orders = (await ask("business-1", permissions.all, "stock.pending_orders", {})).answer;
  assert.equal(orders.headline, "1 đơn trễ hẹn, 1 đơn nháp chờ duyệt, 1 đơn đang về. Trễ nhất là PO-1 của NCC A (dự kiến 01/01/2020).");
  assert.deepEqual(orders.table.rows.map((row) => [row.code, row.state]), [["PO-1", "Trễ hẹn"], ["PO-2", "Nháp, chờ duyệt"], ["PO-3", "Đang về"]]);
  db.stock = []; db.sold = []; db.purchaseOrders = [];
});

test("supplier debt shows each supplier with its unpaid receipts", async () => {
  suppliers = [{ id: "s1", name: "NCC A", phone: "0900", debtAmount: 300000 }, { id: "s2", name: "NCC B", phone: null, debtAmount: 200000 }];
  db.receipts = [{ supplierId: "s1", receipts: 2, oldest: "2026-11-01" }];
  const { answer } = await ask("business-1", permissions.all, "money.supplier_debt", {});
  assert.equal(answer.headline, "Đang nợ 2 nhà cung cấp, tổng 500.000 ₫; nhiều nhất là NCC A (300.000 ₫).");
  assert.deepEqual(answer.table.rows.map((row) => [row.name, row.receipts, row.oldest]), [["NCC A", 2, "2026-11-01"], ["NCC B", 0, null]]);
  assert.equal(answer.kpis[1].sub, "Cũ nhất nhận ngày 01/11/2026");
  // No receipt is recorded as unpaid: the receipt columns are left out rather than showing zeros.
  db.receipts = [];
  const plain = (await ask("business-1", permissions.all, "money.supplier_debt", {})).answer;
  assert.deepEqual([plain.kpis.length, plain.table.columns.map((column) => column.key)], [1, ["name", "debt", "phone"]]);
  suppliers = [];
  assert.equal((await ask("business-1", permissions.all, "money.supplier_debt", {})).answer.headline, "Hiện không nợ nhà cung cấp nào.");
});

test("one product: stock, how long it lasts, last 7 days against the 7 before, restocking and its lots in one answer", async () => {
  db.stock = [{ id: "v1", sku: "AT-1", name: "Áo thun", category: null, cost: 50, leadTime: 7, qty: 28, physical: 30 }];
  db.sold = [{ id: "v1", units: 56 }];
  db.units = [{ units: 14 }, { units: 10 }];
  restock = { items: [{ variantId: "v1", productName: "Áo thun", suggestedQty: 12, status: "PENDING", urgency: "HIGH", orderByDate: "2026-12-09", supplierName: "NCC A", supply: null }], summary: { pendingAmount: "0" }, forecastReady: true };
  attention = lotsNow();
  const { answer } = await ask("business-1", permissions.all, "product.overview", { item: ITEM });
  assert.equal(answer.headline, "Áo thun (AT-1) còn 28 có thể bán, đủ bán khoảng 14 ngày. 7 ngày qua bán 14 (tăng 40% so với 7 ngày trước đó). Nên nhập 12 từ NCC A, đặt trước 09/12/2026. Lô L-EXP: hết hạn, lập phiếu hủy.");
  assert.deepEqual(answer.kpis.map((kpi) => [kpi.label, kpi.value]), [["Có thể bán", "28"], ["Bán 7 ngày qua", "14"], ["Đang về", "0"]]);
  assert.deepEqual(answer.table.rows.map((row) => row.lot), ["L-EXP"]);
  assert.deepEqual(answer.followUps.map((follow) => follow.intent), ["product.discount"]);

  // Only stock rights: no restocking, no lots, no money.
  db.units = [];
  const staff = (await ask("business-1", permissions.stock, "product.overview", { item: ITEM })).answer;
  assert.equal(staff.headline, "Áo thun (AT-1) còn 28 có thể bán, đủ bán khoảng 14 ngày. 7 ngày qua bán 0.");
  assert.equal(staff.table, undefined);
  assert.deepEqual(staff.followUps, []);
  await assert.rejects(ask("other-business", permissions.stock, "product.overview", { item: ITEM }), /Không tìm thấy mã hàng/);
  db.stock = []; db.sold = []; attention = [];
});

test("follow-ups never pass three, the answer's own first", async () => {
  salesData = shopSales();
  for (const id of ["sales.overview", "sales.top_products", "sales.profit_drop", "money.purchase_spend"]) {
    const { answer } = await ask("business-1", permissions.all, id, { period: "last_7_days" });
    assert.ok(answer.followUps.length <= 3, `${id} has ${answer.followUps.length}`);
    assert.ok(!answer.followUps.some((follow) => follow.intent === id && follow.slots.period === "last_7_days"), `${id} offers the period just asked`);
  }
});

test("real profit takes running costs and wages off the profit left, and says so when none were recorded", async () => {
  salesData = shopSales();
  db.expenses = [[{ label: "Thuê mặt bằng", kind: "expense", total: 30000 }, { label: "Lương nhân viên", kind: "payroll", total: 20000 }], []];
  await assert.rejects(ask("business-1", permissions.all, "money.real_profit", { period: "last_7_days" }), /không áp dụng/);
  const { answer } = await ask("business-1", permissions.all, "money.real_profit", { period: "last_30_days" });
  assert.ok(!answer.followUps.some((follow) => ["today", "last_7_days"].includes(follow.slots.period)), "no follow-up for a period it does not offer");
  assert.equal(answer.headline, "30 ngày qua lãi thực 30.000 ₫: lãi 80.000 ₫ từ bán hàng, trừ chi phí 30.000 ₫ và lương 20.000 ₫. Kỳ trước lãi thực 1,7 triệu ₫.");
  assert.deepEqual(answer.kpis.map((kpi) => [kpi.label, kpi.value]), [["Lãi từ bán hàng", "80.000 ₫"], ["Chi phí và lương", "50.000 ₫"], ["Lãi thực", "30.000 ₫"]]);
  assert.deepEqual(answer.table.rows.map((row) => [row.item, row.value]), [
    ["Lãi còn lại từ bán hàng", "+80.000 ₫"], ["Thuê mặt bằng", "−30.000 ₫"], ["Lương nhân viên", "−20.000 ₫"], ["Lãi thực", "+30.000 ₫"],
  ]);
  assert.ok(answer.basis.notes.some((note) => note.includes("Không trừ tiền trả nhà cung cấp")));
  assert.equal(answer.tone, "warn");
  // Nothing recorded: the answer says the real profit is the sales profit and asks for the costs, rather than inventing any.
  db.expenses = [[], []];
  const none = (await ask("business-1", permissions.all, "money.real_profit", { period: "last_30_days" })).answer;
  assert.match(none.headline, /^30 ngày qua lãi 80\.000 ₫ từ bán hàng; chưa ghi chi phí hay lương nào/);
  assert.equal(none.table, undefined);
});

test("the last stock count: what is short or over against the books, worth how much, and the goods found broken", async () => {
  lastAudit = { id: "a1", auditCode: "KK-01", completedAt: new Date("2026-12-02T01:36:28Z"), scopeType: "CATEGORY", category: { name: "Mỹ phẩm" } };
  db.audit = [
    { name: "Sữa", sku: "S-1", diff: 2, value: 40000, damaged: 0 }, { name: "Kem", sku: "K-1", diff: -3, value: -150000, damaged: 1 },
    { name: "Áo", sku: "A-1", diff: 0, value: 0, damaged: 0 },
  ];
  const { answer } = await ask("business-1", permissions.all, "stock.audit_diff", {});
  assert.equal(answer.headline, "Lần kiểm kê gần nhất (KK-01, 02/12/2026, danh mục Mỹ phẩm) đếm 3 mã: thiếu 3 sản phẩm ở 1 mã (150.000 ₫), thừa 2 sản phẩm ở 1 mã (40.000 ₫); đếm được 1 sản phẩm hỏng. Mã thiếu: Kem.");
  assert.deepEqual(answer.table.rows.map((row) => [row.name, row.diff]), [["Kem", -3], ["Sữa", 2]]);
  assert.equal(answer.tone, "warn");
  // Without finance rights the quantities stay, the money goes.
  const staff = (await ask("business-1", permissions.stock, "stock.audit_diff", {})).answer;
  assert.equal(staff.headline, "Lần kiểm kê gần nhất (KK-01, 02/12/2026, danh mục Mỹ phẩm) đếm 3 mã: thiếu 3 sản phẩm ở 1 mã, thừa 2 sản phẩm ở 1 mã; đếm được 1 sản phẩm hỏng. Mã thiếu: Kem.");
  assert.ok(!staff.table.columns.some((column) => column.key === "value"));
  db.audit = [{ name: "Áo", sku: "A-1", diff: 0, value: 0, damaged: 0 }];
  assert.equal((await ask("business-1", permissions.all, "stock.audit_diff", {})).answer.headline, "Lần kiểm kê gần nhất (KK-01, 02/12/2026, danh mục Mỹ phẩm) đếm 1 mã, khớp sổ sách, không lệch.");
  lastAudit = null;
  assert.equal((await ask("business-1", permissions.all, "stock.audit_diff", {})).answer.headline, "Chưa có lần kiểm kê nào hoàn tất.");
  db.audit = [];
});

test("what destroyed goods and returns to suppliers lost, product by product", async () => {
  salesData = shopSales();
  const { answer } = await ask("business-1", permissions.all, "lots.loss", { period: "last_7_days" });
  assert.equal(answer.headline, "7 ngày qua mất 1,1 triệu ₫ vì hàng tồn: hủy 6 sản phẩm mất 120.000 ₫; trả NCC 40 sản phẩm mất 1 triệu ₫ (NCC hoàn 1 triệu ₫). Mất nhiều nhất là Sữa rửa mặt (1,1 triệu ₫).");
  assert.deepEqual(answer.table.rows, [{ name: "Sữa rửa mặt", scrapped: 6, scrap: 120000, returned: 40, vendor: 1000000 }]);
  assert.equal(answer.tone, "bad");
  salesData = salesSnapshot(shopItems, compare(sold(30, "3000000.00", "1800000.00"), sold(40, "4000000.00", "2300000.00")));
  const none = (await ask("business-1", permissions.all, "lots.loss", { period: "last_7_days" })).answer;
  assert.equal(none.headline, "7 ngày qua không mất gì vì hủy hàng hay trả nhà cung cấp.");
});

test("today mentions customer returns, and one product tells its last purchase cost and a cheaper offer", async () => {
  salesData = shopSales();
  db.orders = [{ orders: 5, net: 2000000 }, { orders: 4, net: 1600000 }, { orders: 10, net: 4000000 }];
  db.returns = { slips: 2, refund: 378000 };
  const today = (await ask("business-1", permissions.all, "today.overview", {})).answer;
  assert.match(today.headline, /so với cùng giờ hôm qua\. Khách trả hàng 2 phiếu, đã hoàn 378\.000 ₫\. 7 ngày qua/);
  assert.match(today.kpis[0].sub, / · khách trả hoàn 378\.000 ₫$/);
  db.returns = null;

  const { costSentence } = require("../src/modules/assistant/catalog/intents/product.ts");
  const last = { cost: 12000, supplier: "NCC A", day: "2026-12-01" };
  assert.equal(costSentence({ last, previous: { cost: 10000, supplier: "NCC A", day: "2026-11-01" }, cheapest: { price: 11000, supplier: "NCC B" } }), "Lần nhập gần nhất 12.000 ₫ một sản phẩm từ NCC A (01/12/2026), tăng 20% so với lần trước; NCC B đang chào 11.000 ₫.");
  assert.equal(costSentence({ last, previous: null, cheapest: { price: 12000, supplier: "NCC A" } }), "Lần nhập gần nhất 12.000 ₫ một sản phẩm từ NCC A (01/12/2026).");
  assert.equal(costSentence({ last: null, previous: null, cheapest: null }), "");

  db.stock = [{ id: "v1", sku: "AT-1", name: "Áo thun", category: null, cost: 50, leadTime: 7, qty: 28, physical: 30 }];
  db.lastCosts = [last];
  const product = (await ask("business-1", permissions.all, "product.overview", { item: ITEM })).answer;
  assert.match(product.headline, /Lần nhập gần nhất 12\.000 ₫ một sản phẩm từ NCC A \(01\/12\/2026\)\./);
  const staff = (await ask("business-1", permissions.stock, "product.overview", { item: ITEM })).answer;
  assert.doesNotMatch(staff.headline, /Lần nhập/);
  db.stock = []; db.lastCosts = [];
});

test("only rankings ask how many rows; lists of things to do show the most urgent ones with the total", () => {
  const catalog = publicCatalog(permissions.all).intents;
  const ranked = catalog.filter((intent) => intent.slots.some((slot) => slot.key === "topN")).map((intent) => intent.id);
  assert.deepEqual(ranked, ["sales.top_products", "sales.profit_drop", "sales.low_margin", "stock.tied_capital"]);
  assert.deepEqual(catalog.find((intent) => intent.id === "sales.top_products").slots.find((slot) => slot.key === "topN").options.map((option) => option.label), ["Top 3 sản phẩm", "Top 5 sản phẩm", "Top 10 sản phẩm", "Top 20 sản phẩm"]);
  for (const id of ["lots.to_handle", "stock.to_order", "stock.pending_orders", "stock.audit_diff", "money.supplier_debt"]) assert.deepEqual(catalog.find((intent) => intent.id === id).slots, [], `${id} runs at once`);
  assert.deepEqual(catalog.find((intent) => intent.id === "money.real_profit").slots[0].options.map((option) => option.value), ["last_30_days", "this_month", "last_month"]);
});

test("follow-ups only offer questions the person may ask", async () => {
  attention = lotsNow();
  const owner = (await ask("business-1", permissions.all, "lots.to_handle", {})).answer;
  assert.ok(owner.followUps.some((follow) => follow.intent === "lots.loss"));
  const keeper = (await ask("business-1", ["inventory.lot.read"], "lots.to_handle", {})).answer;
  assert.ok(!keeper.followUps.some((follow) => follow.intent === "lots.loss"));
  attention = [];
});

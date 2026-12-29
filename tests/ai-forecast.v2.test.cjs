require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { attachForecasts, stockoutCounts28 } = require("../src/modules/ai-forecast/forecast-client");
const { parseForecastResponseV2, parseListPriceResponse, parsePriceResponse } = require("../src/modules/ai-forecast/forecast-client-v2");
const { buildPlan, effectiveDiscount, isClosed } = require("../src/modules/ai-forecast/forecast-context");
const { quantileSafetyStock } = require("../src/modules/ai-forecast/replenishment");
const { resolveSettings } = require("../src/modules/ai-insights/settings");

const band = (scale) => ({ p05: 0.5 * scale, p10: 0.7 * scale, p25: 0.85 * scale, p50: scale, p75: 1.15 * scale, p90: 1.4 * scale, p95: 1.6 * scale });

function okResult(id = "v", overrides = {}) {
  const daily = Array(28).fill(1);
  const totals = { d7: 7, d14: 14, d28: 28 };
  return {
    variant_id: id, status: "OK", series_days: 60, model: "LIGHTGBM_V2", selection_reason: "MODEL",
    daily, totals, segments: { days_1_7: 7, days_8_14: 7, days_15_28: 14 },
    quantiles: { d7: band(7), d14: band(14), d28: band(28) }, daily_sigma: 1,
    next_day_forecast: { status: "OK", policy: "next-day-v1", totals },
    confidence: "HIGH", backtest: { count: 4, model: { mae: 1, wape: 0.3, bias: 0 }, mean_28: { mae: 1.2, wape: 0.4, bias: 0.1 } },
    comparison: ["MEAN_28", "LIGHTGBM_V2"].map((model) => ({ model, totals, count: 4, mae: 1, wape: 0.3, bias: 0 })),
    drivers: [{ key: "promotion", effect: 0.25, max_discount: 0.2, days_in_14: 5 }], events: [{ id: "tet", date: "2026-02-17", days_from_origin: 10 }],
    active_share: 0.8, stockout_share: 0, calibration_scale: 1, warnings: [], ...overrides,
  };
}

const envelope = (results) => ({
  request_id: "r", as_of: "2026-01-31", api_version: "v2", dataset_kind: "synthetic-v3", model_version: "m", feature_schema: "x", results,
});
const lengths = new Map([["v", 60]]);

test("parses a v2 result into the shared forecast shape with drivers, bands and events", () => {
  const result = parseForecastResponseV2(envelope([okResult()]), "r", "2026-01-31", lengths).get("v");
  assert.equal(result.model, "LIGHTGBM_V2");
  assert.equal(result.dailyRates.length, 28);
  assert.equal(result.dailyRate, 1);
  assert.equal(result.wape, 0.3);
  assert.equal(result.details.drivers[0].daysIn14, 5);
  assert.equal(result.details.events[0].daysFromOrigin, 10);
  assert.equal(result.details.quantiles.d14.p90, 14 * 1.4);
});

test("rejects inconsistent v2 responses", () => {
  const bad = (change) => assert.throws(() => parseForecastResponseV2(envelope([change(okResult())]), "r", "2026-01-31", lengths), /không hợp lệ/);
  bad((row) => ({ ...row, daily: Array(27).fill(1) }));
  bad((row) => ({ ...row, totals: { d7: 8, d14: 14, d28: 28 } }));
  bad((row) => ({ ...row, selection_reason: "BACKTEST_WORSE" }));
  bad((row) => ({ ...row, model: "LIGHTGBM" }));
  bad((row) => ({ ...row, series_days: 59 }));
  bad((row) => ({ ...row, quantiles: { ...row.quantiles, d7: { ...band(7), p50: 0 } } }));
  assert.throws(() => parseForecastResponseV2({ ...envelope([okResult()]), api_version: "v1" }, "r", "2026-01-31", lengths), /không hợp lệ/);
  assert.throws(() => parseForecastResponseV2(envelope([okResult(), okResult()]), "r", "2026-01-31", lengths), /không hợp lệ/);
});

test("a baseline fallback is accepted when its reason is not MODEL", () => {
  const row = okResult("v", { model: "MEAN_28", selection_reason: "FEW_CLEAN_DAYS", quantiles: null, confidence: null, drivers: [] });
  const result = parseForecastResponseV2(envelope([row]), "r", "2026-01-31", lengths).get("v");
  assert.equal(result.details.selectionReason, "FEW_CLEAN_DAYS");
  assert.equal(result.details.quantiles, null);
});

test("short histories stay unavailable in v2", () => {
  const row = { variant_id: "v", status: "INSUFFICIENT_DATA", series_days: 60, reason: "CENSORED_HISTORY" };
  const result = parseForecastResponseV2(envelope([row]), "r", "2026-01-31", lengths).get("v");
  assert.equal(result.status, "INSUFFICIENT_DATA");
  assert.equal(result.reason, "CENSORED_HISTORY");
});

const DAY = 86_400_000;
const at = (date) => Date.parse(`${date}T00:00:00+07:00`);
const promotion = (overrides) => ({
  id: "p", discountType: "PERCENTAGE", discountValue: 20, scope: "STORE", minOrderAmount: null,
  startsAt: at("2026-02-03"), endsAt: at("2026-02-06"), productTemplateIds: [], categoryIds: [], ...overrides,
});
const contextOf = (...promotions) => ({ promotions, categoryAncestors: { child: ["child", "parent"], other: ["other"] } });

test("effective discount follows scope, category tree, day coverage and the best promotion", () => {
  const variant = { productTemplateId: "t1", categoryId: "child", basePrice: 100_000 };
  assert.equal(effectiveDiscount("2026-02-02", variant, contextOf(promotion())), 0);
  assert.equal(effectiveDiscount("2026-02-03", variant, contextOf(promotion())), 0.2);
  assert.equal(effectiveDiscount("2026-02-05", variant, contextOf(promotion())), 0.2);
  assert.equal(effectiveDiscount("2026-02-06", variant, contextOf(promotion())), 0);
  const category = promotion({ scope: "CATEGORY", categoryIds: ["parent"], discountValue: 30 });
  assert.equal(effectiveDiscount("2026-02-04", variant, contextOf(promotion(), category)), 0.3);
  assert.equal(effectiveDiscount("2026-02-04", { ...variant, categoryId: "other" }, contextOf(category)), 0);
  const product = promotion({ scope: "PRODUCT", productTemplateIds: ["t1"], discountType: "FIXED_AMOUNT", discountValue: 10_000 });
  assert.equal(effectiveDiscount("2026-02-04", variant, contextOf(product)), 0.1);
  assert.equal(effectiveDiscount("2026-02-04", { ...variant, productTemplateId: "t2" }, contextOf(product)), 0);
  assert.equal(effectiveDiscount("2026-02-04", variant, contextOf(promotion({ minOrderAmount: 200_000 }))), 0);
  assert.equal(effectiveDiscount("2026-02-04", variant, contextOf(promotion({ discountValue: 95 }))), 0.9);
  const flash = promotion({ startsAt: at("2026-02-04") + DAY / 2, endsAt: at("2026-02-05") });
  assert.equal(effectiveDiscount("2026-02-04", variant, contextOf(flash)), 0.1);
  assert.equal(effectiveDiscount("2026-02-04", variant, undefined), 0);
});

test("the 28-day plan starts after the as-of day and marks closed days", () => {
  const plan = buildPlan("2026-02-01", { productTemplateId: "t" }, contextOf(promotion()), [{ from: "2026-02-10", to: "2026-02-12" }]);
  assert.equal(plan.length, 28);
  assert.equal(plan[0].date, "2026-02-02");
  assert.equal(plan[27].date, "2026-03-01");
  assert.deepEqual(plan.filter((day) => day.discount > 0).map((day) => day.date), ["2026-02-03", "2026-02-04", "2026-02-05"]);
  assert.deepEqual(plan.filter((day) => !day.store_open).map((day) => day.date), ["2026-02-10", "2026-02-11", "2026-02-12"]);
  assert.equal(isClosed("2026-02-09", [{ from: "2026-02-10", to: "2026-02-12" }]), false);
});

test("closed ranges are validated and sorted", () => {
  const ok = resolveSettings({ forecast: { closedRanges: [{ from: "2026-02-20", to: "2026-02-22", note: "  Nghỉ  " }, { from: "2026-02-10", to: "2026-02-12" }] } });
  assert.deepEqual(ok.forecast.closedRanges.map((range) => range.from), ["2026-02-10", "2026-02-20"]);
  assert.equal(ok.forecast.closedRanges[1].note, "Nghỉ");
  assert.deepEqual(resolveSettings({}).forecast.closedRanges, []);
  const invalid = (ranges) => assert.throws(() => resolveSettings({ forecast: { closedRanges: ranges } }), /đợt nghỉ|ngày nghỉ/i);
  invalid([{ from: "2026-02-12", to: "2026-02-10" }]);
  invalid([{ from: "2026-02-30", to: "2026-03-01" }]);
  invalid([{ from: "2026-02-10", to: "2026-02-15" }, { from: "2026-02-15", to: "2026-02-18" }]);
  invalid([{ from: "2026-01-01", to: "2026-03-30" }]);
  invalid("nope");
});

test("quantile safety stock is the service-level quantile above the mean and scales with lead time", () => {
  const forecast = { totals: { d7: 7, d14: 14, d28: 28 }, details: { selectionReason: "MODEL", quantiles: { d7: band(7), d14: band(14), d28: band(28) } } };
  assert.ok(Math.abs(quantileSafetyStock(forecast, 7, 90) - 7 * 0.4) < 1e-9);
  assert.ok(Math.abs(quantileSafetyStock(forecast, 14, 90) - 14 * 0.4) < 1e-9);
  const middle = quantileSafetyStock(forecast, 10, 90);
  assert.ok(middle > 7 * 0.4 && middle < 14 * 0.4);
  assert.ok(Math.abs(quantileSafetyStock(forecast, 3, 90) - 7 * 0.4 * Math.sqrt(3 / 7)) < 1e-9);
  assert.ok(quantileSafetyStock(forecast, 7, 80) < quantileSafetyStock(forecast, 7, 95));
  assert.equal(quantileSafetyStock(forecast, 7, 99), null);
  assert.equal(quantileSafetyStock({ ...forecast, details: { ...forecast.details, selectionReason: "FEW_CLEAN_DAYS" } }, 7, 90), null);
  assert.equal(quantileSafetyStock({ totals: forecast.totals }, 7, 90), null);
});

test("v2 requests carry the plan, realised discounts, closed days and the true age", async (t) => {
  const saved = Object.fromEntries(["FORECAST_RESEARCH_URL", "FORECAST_RESEARCH_TOKEN", "FORECAST_SERVICE_API"].map((key) => [key, process.env[key]]));
  process.env.FORECAST_RESEARCH_URL = "http://127.0.0.1:8001";
  process.env.FORECAST_RESEARCH_TOKEN = "token";
  delete process.env.FORECAST_SERVICE_API;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  let request;
  t.mock.method(global, "fetch", async (url, init) => {
    request = { url, body: JSON.parse(init.body) };
    const payload = envelope([okResult("a")]);
    payload.request_id = request.body.request_id;
    payload.as_of = request.body.as_of;
    return new Response(JSON.stringify(payload), { status: 200 });
  });
  const variant = {
    variantId: "a", category: "Đồ uống", ageDays: 400, grossDailySales: Array(60).fill(2),
    forecastStockoutDays: [...Array(32).fill(null), ...Array(23).fill(false), true, null, true, null, true],
    historyDiscount: Array(60).fill(0.1), productTemplateId: "t", categoryId: null, basePrice: 1000,
  };
  const settings = { forecast: { minSeriesDays: 28, closedRanges: [{ from: "2026-01-20", to: "2026-01-21" }, { from: "2026-02-10", to: "2026-02-10" }] } };
  const result = await attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants: [variant] }, settings,
    { promotions: contextOf(promotion()), calibrationScale: 1.1 });
  assert.ok(request.url.endsWith("/v2/forecasts:predict"));
  const sent = request.body.variants[0];
  assert.equal(sent.age_days, 400);
  assert.equal(sent.category, null, "a shop category the model never saw is sent as unknown");
  assert.equal(sent.history.length, 60);
  assert.equal(sent.history.at(-1).date, "2026-01-31");
  assert.equal(sent.history.at(-1).discount, 0.1);
  assert.deepEqual(sent.history.filter((day) => !day.store_open).map((day) => day.date), ["2026-01-20", "2026-01-21"]);
  assert.equal(sent.plan.length, 28);
  assert.equal(sent.plan.find((day) => day.date === "2026-02-04").discount, 0.2);
  assert.equal(sent.plan.find((day) => day.date === "2026-02-10").store_open, false);
  assert.deepEqual(request.body.calibration, { scale: 1.1 });
  assert.equal(result.variants[0].forecast.details.selectionReason, "MODEL");
  assert.equal(result.variants[0].forecast.details.plannedDiscounts.length, 28);
  assert.equal(result.variants[0].forecast.details.plannedDiscounts[4], 0.2);
  assert.equal(result.variants[0].forecast.details.modelCategory.source, "UNKNOWN");
  // The last 28 days only: 3 out of stock, 2 the ledger could not tell (the unverified days before them are not counted).
  assert.equal(result.variants[0].forecast.details.stockoutDays28, 3);
  assert.equal(result.variants[0].forecast.details.unknownStockoutDays28, 2);
});

test("stock-outs of the last 28 days: verified out, verified in, and days that cannot be told, a missing day among them", () => {
  assert.deepEqual(stockoutCounts28(Array(60).fill(false)), { stockoutDays28: 0, unknownStockoutDays28: 0 });
  assert.deepEqual(stockoutCounts28([...Array(40).fill(null), ...Array(18).fill(false), true, null]), { stockoutDays28: 1, unknownStockoutDays28: 9 });
  // A product younger than 28 days: the days the history does not reach are not known to be in stock.
  assert.deepEqual(stockoutCounts28(Array(10).fill(false)), { stockoutDays28: 0, unknownStockoutDays28: 18 });
  assert.deepEqual(stockoutCounts28([]), { stockoutDays28: 0, unknownStockoutDays28: 28 });
  assert.deepEqual(stockoutCounts28([...Array(27).fill(false), undefined]), { stockoutDays28: 0, unknownStockoutDays28: 1 });
});

function useService(t) {
  const saved = Object.fromEntries(["FORECAST_RESEARCH_URL", "FORECAST_RESEARCH_TOKEN", "FORECAST_SERVICE_API"].map((key) => [key, process.env[key]]));
  process.env.FORECAST_RESEARCH_URL = "http://127.0.0.1:8001";
  process.env.FORECAST_RESEARCH_TOKEN = "token";
  delete process.env.FORECAST_SERVICE_API;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
}

const pricedVariant = () => ({
  variantId: "a", category: null, ageDays: 400, grossDailySales: Array(60).fill(2), forecastStockoutDays: Array(60).fill(false),
  historyDiscount: Array(60).fill(0), productTemplateId: "t", categoryId: null, basePrice: 132000,
  // 120k until ten days ago, 132k since; no sale (and so no price) on one day.
  historyRegularPrice: [...Array(50).fill(120000), null, ...Array(9).fill(132000)],
});

test("v2 requests carry the list price of each day with a sale and the shop's current price for the plan", async (t) => {
  useService(t);
  let body;
  t.mock.method(global, "fetch", async (url, init) => {
    body = JSON.parse(init.body);
    const payload = envelope([okResult("a")]);
    payload.request_id = body.request_id;
    payload.as_of = body.as_of;
    return new Response(JSON.stringify(payload), { status: 200 });
  });
  await attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants: [pricedVariant()] },
    { forecast: { minSeriesDays: 28, closedRanges: [] } }, { promotions: contextOf() });
  const sent = body.variants[0];
  assert.equal(sent.history[0].regular_price, 120000);
  assert.equal("regular_price" in sent.history[50], false, "a day without a sale has no price");
  assert.equal(sent.history.at(-1).regular_price, 132000);
  assert.ok(sent.plan.every((day) => day.regular_price === 132000));
  const { toV2Variant } = require("../src/modules/ai-forecast/forecast-client-v2");
  const unpriced = toV2Variant({ ...pricedVariant(), basePrice: 0, historyRegularPrice: undefined }, "2026-01-31",
    { forecast: { minSeriesDays: 28, closedRanges: [] } }, contextOf());
  assert.ok(unpriced.history.every((day) => !("regular_price" in day)) && unpriced.plan.every((day) => !("regular_price" in day)));
});

test("an older service that refuses list prices gets the request again without them, and later batches leave them out", async (t) => {
  useService(t);
  const requests = [];
  t.mock.method(global, "fetch", async (url, init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    const priced = request.variants.some((item) => [...item.history, ...item.plan].some((day) => "regular_price" in day));
    if (priced) return new Response("{}", { status: 422 });
    const payload = envelope(request.variants.map((item) => okResult(item.variant_id)));
    payload.request_id = request.request_id;
    payload.as_of = request.as_of;
    return new Response(JSON.stringify(payload), { status: 200 });
  });
  const warn = t.mock.method(console, "warn", () => {});
  const variants = Array.from({ length: 201 }, (_, index) => ({ ...pricedVariant(), variantId: `v${index}` }));
  const result = await attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants },
    { forecast: { minSeriesDays: 28, closedRanges: [] } }, { promotions: contextOf() });
  assert.equal(requests.length, 3, "refused once, sent again, then the second batch goes without prices at once");
  assert.equal(result.variants[200].forecast.status, "OK");
  assert.equal(warn.mock.callCount(), 1);
});

test("a price response refused over the newer fields is asked again without them", async (t) => {
  useService(t);
  const { fetchPriceResponse } = require("../src/modules/ai-forecast/forecast-client");
  const { toV2Variant } = require("../src/modules/ai-forecast/forecast-client-v2");
  const bodies = [];
  t.mock.method(global, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if ([...body.variant.history, ...body.variant.plan].some((day) => "regular_price" in day) || body.variant.adjustments?.month_cycle) {
      return new Response("{}", { status: 422 });
    }
    return new Response(JSON.stringify({
      request_id: body.request_id, as_of: body.as_of, api_version: "v2", days: body.days, status: "OK", model: "LIGHTGBM_V2",
      selection_reason: "MODEL", clipped: false, levels: [{ discount: 0, units: 10, uplift: 0, low: 8, high: 12 }, { discount: 0.1, units: 12, uplift: 0.2, low: 9, high: 15 }],
    }), { status: 200 });
  });
  t.mock.method(console, "warn", () => {});
  const variant = { ...toV2Variant(pricedVariant(), "2026-01-31", { forecast: { minSeriesDays: 28, closedRanges: [] } }, contextOf()),
    adjustments: { promotion: 1.2, month_cycle: [1.1, 1, 0.9] } };
  const result = await fetchPriceResponse(variant, "2026-01-31", 7, [0.1]);
  assert.equal(result.status, "OK");
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1].variant.adjustments, { promotion: 1.2 });
});

test("a recognised product is sent in the model's own product group", async (t) => {
  const saved = Object.fromEntries(["FORECAST_RESEARCH_URL", "FORECAST_RESEARCH_TOKEN", "FORECAST_SERVICE_API"].map((key) => [key, process.env[key]]));
  process.env.FORECAST_RESEARCH_URL = "http://127.0.0.1:8001";
  process.env.FORECAST_RESEARCH_TOKEN = "token";
  delete process.env.FORECAST_SERVICE_API;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  let request;
  t.mock.method(global, "fetch", async (url, init) => {
    request = JSON.parse(init.body);
    const payload = envelope([okResult("a")]);
    payload.request_id = request.request_id;
    payload.as_of = request.as_of;
    return new Response(JSON.stringify(payload), { status: 200 });
  });
  const variant = {
    variantId: "a", name: "Áo thun cổ tròn - Trắng / L", category: "Áo", categoryPath: ["Áo", "Thời trang"], ageDays: 400,
    grossDailySales: Array(60).fill(2), forecastStockoutDays: Array(60).fill(false), historyDiscount: Array(60).fill(0),
    productTemplateId: "t", categoryId: null, basePrice: 1000,
  };
  const result = await attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants: [variant] },
    { forecast: { minSeriesDays: 28, closedRanges: [] } }, { promotions: contextOf() });
  assert.equal(request.variants[0].category, "ao_thun");
  assert.deepEqual(result.variants[0].forecast.details.modelCategory, { category: "ao_thun", sector: "fashion", source: "PRODUCT_NAME" });
});

test("the factors the service applied are kept; a service that does not report them applied none", () => {
  const applied = Array(28).fill(1).map((value, index) => (index < 3 ? 1.3 : value));
  const result = parseForecastResponseV2(envelope([okResult("v", { factor_multipliers: applied })]), "r", "2026-01-31", lengths).get("v");
  assert.deepEqual(result.details.factorMultipliers, applied);
  assert.equal(parseForecastResponseV2(envelope([okResult()]), "r", "2026-01-31", lengths).get("v").details.factorMultipliers, undefined);
  for (const bad of [Array(27).fill(1), [3, ...Array(27).fill(1)], [-1, ...Array(27).fill(1)]]) {
    assert.throws(() => parseForecastResponseV2(envelope([okResult("v", { factor_multipliers: bad })]), "r", "2026-01-31", lengths), /không hợp lệ/);
  }
  // The weekday part, rescaled for the product so each week keeps its total, is kept too; null or left out, there is none.
  const weekdays = Array.from({ length: 28 }, (_, index) => [0.95, 0.95, 1, 1, 1, 1.08, 1.02][index % 7]);
  assert.deepEqual(parseForecastResponseV2(envelope([okResult("v", { weekday_multipliers: weekdays })]), "r", "2026-01-31", lengths).get("v").details.weekdayMultipliers, weekdays);
  assert.equal(parseForecastResponseV2(envelope([okResult("v", { weekday_multipliers: null })]), "r", "2026-01-31", lengths).get("v").details.weekdayMultipliers, undefined);
  assert.throws(() => parseForecastResponseV2(envelope([okResult("v", { weekday_multipliers: Array(27).fill(1) })]), "r", "2026-01-31", lengths), /không hợp lệ/);
});

test("a product's factors are sent with it and kept beside its forecast", async (t) => {
  const saved = Object.fromEntries(["FORECAST_RESEARCH_URL", "FORECAST_RESEARCH_TOKEN", "FORECAST_SERVICE_API"].map((key) => [key, process.env[key]]));
  process.env.FORECAST_RESEARCH_URL = "http://127.0.0.1:8001";
  process.env.FORECAST_RESEARCH_TOKEN = "token";
  delete process.env.FORECAST_SERVICE_API;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  let request;
  t.mock.method(global, "fetch", async (url, init) => {
    request = JSON.parse(init.body);
    const payload = envelope([okResult("a"), okResult("b")]);
    payload.request_id = request.request_id;
    payload.as_of = request.as_of;
    return new Response(JSON.stringify(payload), { status: 200 });
  });
  const variant = (variantId) => ({
    variantId, category: null, ageDays: 400, grossDailySales: Array(60).fill(2), forecastStockoutDays: Array(60).fill(false),
    historyDiscount: Array(60).fill(0), productTemplateId: "t", categoryId: null, basePrice: 1000,
  });
  const adjustments = new Map([["a", { promotion: 1.4, events: { gift: { buildup: 1.6 } } }]]);
  const result = await attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants: [variant("a"), variant("b")] },
    { forecast: { minSeriesDays: 28, closedRanges: [] } }, { promotions: contextOf(), adjustments });
  assert.deepEqual(request.variants[0].adjustments, { promotion: 1.4, events: { gift: { buildup: 1.6 } } });
  assert.equal("adjustments" in request.variants[1], false);
  assert.deepEqual(result.variants[0].forecast.details.adjustments, { promotion: 1.4, events: { gift: { buildup: 1.6 } } });
  assert.equal(result.variants[1].forecast.details.adjustments, undefined);
});

test("the shop's calibration of the expected range moves a model forecast's range and keeps the service's beside it", async (t) => {
  const saved = Object.fromEntries(["FORECAST_RESEARCH_URL", "FORECAST_RESEARCH_TOKEN", "FORECAST_SERVICE_API"].map((key) => [key, process.env[key]]));
  process.env.FORECAST_RESEARCH_URL = "http://127.0.0.1:8001";
  process.env.FORECAST_RESEARCH_TOKEN = "token";
  delete process.env.FORECAST_SERVICE_API;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  t.mock.method(global, "fetch", async (url, init) => {
    const request = JSON.parse(init.body);
    const payload = envelope([okResult("a")]);
    payload.request_id = request.request_id;
    payload.as_of = request.as_of;
    return new Response(JSON.stringify(payload), { status: 200 });
  });
  const variant = {
    variantId: "a", category: null, ageDays: 400, grossDailySales: Array(60).fill(2), forecastStockoutDays: Array(60).fill(false),
    historyDiscount: Array(60).fill(0), productTemplateId: "t", categoryId: null, basePrice: 1000,
  };
  const wider = { p05: 1.5, p10: 1.5, p25: 1.5, p75: 1.5, p90: 1.5, p95: 1.5 };
  const intervals = {
    ORDINARY: { status: "NOT_HELPFUL", weeks: 100, scales: wider, coverage80: 0.8, check: null },
    SPECIAL: { status: "READY", weeks: 100, scales: wider, coverage80: 0.6, check: null },
  };
  // From 01/02/2026 every window reaches the days before Tet (17/02), so each is calibrated as a special week.
  const result = await attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants: [variant] },
    { forecast: { minSeriesDays: 28, closedRanges: [] } }, { promotions: contextOf(), intervals });
  const details = result.variants[0].forecast.details;
  assert.deepEqual(details.intervalStrata, { d7: "SPECIAL", d14: "SPECIAL", d28: "SPECIAL" });
  assert.equal(details.serviceQuantiles.d7.p90, 7 * 1.4);
  assert.equal(details.quantiles.d7.p50, details.serviceQuantiles.d7.p50);
  assert.ok(Math.abs(details.quantiles.d7.p90 - (7 + 1.5 * (7 * 1.4 - 7))) < 1e-9);
  // Without a calibration that passed its check nothing moves and nothing extra is kept.
  const plain = await attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants: [variant] },
    { forecast: { minSeriesDays: 28, closedRanges: [] } }, { promotions: contextOf(), intervals: { ...intervals, SPECIAL: { ...intervals.SPECIAL, status: "WAITING" } } });
  assert.equal(plain.variants[0].forecast.details.serviceQuantiles, undefined);
});

test("the past weeks' corrections are sent, and dropped once when an older service refuses them", async (t) => {
  const saved = Object.fromEntries(["FORECAST_RESEARCH_URL", "FORECAST_RESEARCH_TOKEN", "FORECAST_SERVICE_API"].map((key) => [key, process.env[key]]));
  process.env.FORECAST_RESEARCH_URL = "http://127.0.0.1:8001";
  process.env.FORECAST_RESEARCH_TOKEN = "token";
  delete process.env.FORECAST_SERVICE_API;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const variant = (variantId) => ({
    variantId, category: null, ageDays: 400, grossDailySales: Array(60).fill(2), forecastStockoutDays: Array(60).fill(false),
    historyDiscount: Array(60).fill(0), productTemplateId: "t", categoryId: null, basePrice: 1000,
  });
  const past = new Map([["a", [{ as_of: "2026-01-24", calibration_scale: 1.2 }]], ["b", []]]);
  const serve = (refuse) => {
    const requests = [];
    t.mock.method(global, "fetch", async (url, init) => {
      const request = JSON.parse(init.body);
      requests.push(request);
      if (refuse && request.variants.some((item) => "backtest_corrections" in item)) return new Response("{}", { status: 422 });
      const payload = envelope([okResult("a"), okResult("b")]);
      payload.request_id = request.request_id;
      payload.as_of = request.as_of;
      return new Response(JSON.stringify(payload), { status: 200 });
    });
    return requests;
  };
  const run = () => attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants: [variant("a"), variant("b")] },
    { forecast: { minSeriesDays: 28, closedRanges: [] } }, { promotions: contextOf(), backtestCorrections: past });

  const accepted = serve(false);
  await run();
  assert.equal(accepted.length, 1);
  assert.deepEqual(accepted[0].variants.map((item) => item.backtest_corrections), [[{ as_of: "2026-01-24", calibration_scale: 1.2 }], []]);

  const warn = t.mock.method(console, "warn", () => {});
  const refused = serve(true);
  const result = await run();
  assert.equal(refused.length, 2);
  assert.ok(refused[1].variants.every((item) => !("backtest_corrections" in item)));
  assert.equal(refused[1].request_id, refused[0].request_id);
  assert.equal(result.variants[0].forecast.status, "OK");
  assert.equal(warn.mock.callCount(), 1);
});

test("an older service that refuses the promotion-inside-event factors gets the request again without them", async (t) => {
  const saved = Object.fromEntries(["FORECAST_RESEARCH_URL", "FORECAST_RESEARCH_TOKEN", "FORECAST_SERVICE_API"].map((key) => [key, process.env[key]]));
  process.env.FORECAST_RESEARCH_URL = "http://127.0.0.1:8001";
  process.env.FORECAST_RESEARCH_TOKEN = "token";
  delete process.env.FORECAST_SERVICE_API;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const variant = (variantId) => ({
    variantId, category: null, ageDays: 400, grossDailySales: Array(60).fill(2), forecastStockoutDays: Array(60).fill(false),
    historyDiscount: Array(60).fill(0), productTemplateId: "t", categoryId: null, basePrice: 1000,
  });
  const adjustments = new Map([
    ["a", { promotion: 1.2, overlaps: { gift: { buildup: 1.1 } } }],
    ["b", { overlaps: { tet: { after: 0.9 } } }],
  ]);
  const requests = [];
  t.mock.method(global, "fetch", async (url, init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    if (request.variants.some((item) => item.adjustments?.overlaps)) return new Response("{}", { status: 422 });
    const payload = envelope([okResult("a"), okResult("b")]);
    payload.request_id = request.request_id;
    payload.as_of = request.as_of;
    return new Response(JSON.stringify(payload), { status: 200 });
  });
  const warn = t.mock.method(console, "warn", () => {});
  const result = await attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants: [variant("a"), variant("b")] },
    { forecast: { minSeriesDays: 28, closedRanges: [] } }, { promotions: contextOf(), adjustments });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].variants.map((item) => item.adjustments), [{ promotion: 1.2 }, undefined]);
  assert.equal(result.variants[0].forecast.status, "OK");
  assert.deepEqual(result.variants[0].forecast.details.adjustments, { promotion: 1.2 });
  assert.equal(warn.mock.callCount(), 1);
});

test("a product's own correction is sent with it and kept beside its forecast", async (t) => {
  const saved = Object.fromEntries(["FORECAST_RESEARCH_URL", "FORECAST_RESEARCH_TOKEN", "FORECAST_SERVICE_API"].map((key) => [key, process.env[key]]));
  process.env.FORECAST_RESEARCH_URL = "http://127.0.0.1:8001";
  process.env.FORECAST_RESEARCH_TOKEN = "token";
  delete process.env.FORECAST_SERVICE_API;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  let request;
  t.mock.method(global, "fetch", async (url, init) => {
    request = JSON.parse(init.body);
    const payload = envelope([okResult("a"), okResult("b")]);
    payload.request_id = request.request_id;
    payload.as_of = request.as_of;
    return new Response(JSON.stringify(payload), { status: 200 });
  });
  const make = (variantId) => ({
    variantId, category: null, ageDays: 400, grossDailySales: Array(60).fill(2), forecastStockoutDays: Array(60).fill(false),
    historyDiscount: Array(60).fill(0), productTemplateId: "t", categoryId: null, basePrice: 1000,
  });
  const corrections = new Map([
    ["a", { scale: 1.4, reason: "APPLIED", windows: 3, medianRatio: 1.6 }],
    ["b", { scale: 1, reason: "INCONSISTENT", windows: 3, medianRatio: 1.02 }],
  ]);
  const result = await attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants: [make("a"), make("b")] }, { forecast: { minSeriesDays: 28, closedRanges: [] } },
    { promotions: contextOf(promotion()), corrections });
  assert.equal(request.variants[0].calibration_scale, 1.4);
  assert.equal("calibration_scale" in request.variants[1], false);
  assert.equal(request.calibration, undefined);
  assert.deepEqual(result.variants[0].forecast.details.correction, corrections.get("a"));
  assert.equal(result.variants[1].forecast.details.correction.reason, "INCONSISTENT");
});

const priceAnswer = (levels, extra = {}) => ({
  request_id: "r", as_of: "2026-01-31", api_version: "v2", days: 7, status: "OK", model: "LIGHTGBM_V2", selection_reason: "MODEL", clipped: false,
  levels: levels.map(([discount, units]) => ({ discount, units, uplift: units / levels[0][1] - 1, low: units * 0.7, high: units * 1.4 })), ...extra,
});

test("price response is accepted only when it is consistent", () => {
  const ok = parsePriceResponse(priceAnswer([[0, 10], [0.1, 12], [0.2, 16]]), "r", "2026-01-31", 7);
  assert.equal(ok.status, "OK");
  assert.equal(ok.levels[2].units, 16);
  const bad = (answer, days = 7) => assert.throws(() => parsePriceResponse(answer, "r", "2026-01-31", days), /không hợp lệ/);
  bad(priceAnswer([[0, 10], [0.2, 16], [0.1, 12]]));            // discounts must ascend
  bad(priceAnswer([[0, 10], [0.1, 8]]));                          // sales cannot fall as the discount deepens
  bad(priceAnswer([[0.1, 10], [0.2, 12]]));                       // must include the no-discount reference
  bad(priceAnswer([[0, 10], [0.1, 12]], { api_version: "v1" }));
  bad(priceAnswer([[0, 10], [0.1, 12]]), 14);                     // answers a different period
  bad(priceAnswer([[0, 10], [0.1, 12]], { request_id: "other" }));
  bad(priceAnswer([[0, 10], [0.1, 12]], { selection_reason: "NOPE" }));
  assert.deepEqual(parsePriceResponse({ request_id: "r", as_of: "2026-01-31", api_version: "v2", days: 7, status: "UNAVAILABLE", reason: "SHORT_HISTORY" }, "r", "2026-01-31", 7),
    { status: "UNAVAILABLE", reason: "SHORT_HISTORY" });
});

test("a price driver carries the newest list price change; a malformed one is refused", () => {
  const price = { key: "price", effect: -0.12, change_date: "2026-01-20", from_price: 200000, to_price: 230000 };
  const result = parseForecastResponseV2(envelope([okResult("v", { drivers: [price] })]), "r", "2026-01-31", lengths).get("v");
  assert.deepEqual(result.details.drivers[0], { key: "price", effect: -0.12, priceChange: { date: "2026-01-20", from: 200000, to: 230000 } });
  for (const broken of [{ change_date: "20/01/2026" }, { from_price: 0 }, { to_price: undefined }]) {
    assert.throws(() => parseForecastResponseV2(envelope([okResult("v", { drivers: [{ ...price, ...broken }] })]), "r", "2026-01-31", lengths), /không hợp lệ/);
  }
});

test("every factor measurement is kept, any size; one left out stays unknown and a malformed list is dropped, not the forecast", () => {
  const sent = [
    { key: "promotion", status: "MEASURED", effect: 0.5, days: 14, from: "2026-02-01", to: "2026-02-14", max_discount_14: 0.3, days_in_14: 6, days_in_28: 6, overlap_days: 5 },
    { key: "events", status: "MEASURED", effect: 0, days: 28, from: "2026-02-01", to: "2026-02-28", overlap_days: 5 },
    { key: "closure", status: "ABSENT", days: 28, from: "2026-02-01", to: "2026-02-28" },
    { key: "price", status: "NOT_MEASURED", reason: "NO_BASE", days: 14, from: "2026-02-01", to: "2026-02-14", change_date: "2026-01-20", from_price: 200000, to_price: 180000 },
  ];
  const result = parseForecastResponseV2(envelope([okResult("v", { factor_measurements: sent })]), "r", "2026-01-31", lengths).get("v");
  assert.deepEqual(result.details.factorMeasurements, [
    { key: "promotion", status: "MEASURED", effect: 0.5, days: 14, from: "2026-02-01", to: "2026-02-14", maxDiscount14: 0.3, daysIn14: 6, daysIn28: 6, overlapDays: 5 },
    { key: "events", status: "MEASURED", effect: 0, days: 28, from: "2026-02-01", to: "2026-02-28", overlapDays: 5 },
    { key: "closure", status: "ABSENT", days: 28, from: "2026-02-01", to: "2026-02-28" },
    { key: "price", status: "NOT_MEASURED", reason: "NO_BASE", days: 14, from: "2026-02-01", to: "2026-02-14", priceChange: { date: "2026-01-20", from: 200000, to: 180000 } },
  ]);
  // An older service sends none: the field stays out, never an empty list read as "nothing there".
  assert.equal(parseForecastResponseV2(envelope([okResult()]), "r", "2026-01-31", lengths).get("v").details.factorMeasurements, undefined);
  const events = sent[1];
  for (const broken of [
    [{ ...events, key: "trend" }], [events, events], [{ ...events, days: 14 }], [{ ...events, status: "SMALL" }],
    [{ ...events, effect: undefined }], [{ ...sent[2], effect: 0 }], [{ ...sent[3], reason: undefined }], [{ ...events, from: "01/02" }],
    [{ ...events, key: "toString" }], "nope", [1, 2, 3, 4, 5],
  ]) {
    const warn = console.warn;
    const warned = [];
    console.warn = (message) => warned.push(message);
    try {
      const kept = parseForecastResponseV2(envelope([okResult("v", { factor_measurements: broken })]), "r", "2026-01-31", lengths).get("v");
      assert.equal(kept.status, "OK");
      assert.equal(kept.details.factorMeasurements, undefined);
      assert.equal(kept.dailyRates.length, 28);
      assert.equal(warned.length, 1);
    } finally {
      console.warn = warn;
    }
  }
});

const listAnswer = (levels, extra = {}) => ({
  request_id: "r", as_of: "2026-01-31", api_version: "v2", days: 7, status: "OK", model: "LIGHTGBM_V2", selection_reason: "MODEL",
  clipped: false, current_price: 100000, levels: levels.map(([price, units]) => ({ list_price: price, units, uplift: units / 10 - 1, low: units * 0.8, high: units * 1.2 })), ...extra,
});

test("a list price response is accepted only when it is consistent", () => {
  const ok = parseListPriceResponse(listAnswer([[90000, 12], [100000, 10], [110000, 9]]), "r", "2026-01-31", 7);
  assert.equal(ok.status, "OK");
  assert.equal(ok.currentPrice, 100000);
  assert.deepEqual(ok.levels.map((level) => level.listPrice), [90000, 100000, 110000]);
  const bad = (answer) => assert.throws(() => parseListPriceResponse(answer, "r", "2026-01-31", 7), /không hợp lệ/);
  bad(listAnswer([[110000, 9], [100000, 10]]));                    // prices must ascend
  bad(listAnswer([[100000, 10], [110000, 11]]));                   // a dearer price cannot sell more
  bad(listAnswer([[90000, 12], [110000, 9]]));                     // today's price must be one of them
  bad(listAnswer([[100000, 10], [110000, 9]], { current_price: undefined }));
});

test("a list price request goes to the price response with list_prices; a service without them is reported, not retried", async (t) => {
  useService(t);
  const { fetchListPriceResponse } = require("../src/modules/ai-forecast/forecast-client");
  const { toV2Variant } = require("../src/modules/ai-forecast/forecast-client-v2");
  const bodies = [];
  let refuse = false;
  t.mock.method(global, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push({ url, body });
    if (refuse) return new Response("{}", { status: 422 });
    return new Response(JSON.stringify({ ...listAnswer([[90000, 12], [100000, 10]]), request_id: body.request_id }), { status: 200 });
  });
  const variant = toV2Variant(pricedVariant(), "2026-01-31", { forecast: { minSeriesDays: 28, closedRanges: [] } }, contextOf());
  const result = await fetchListPriceResponse(variant, "2026-01-31", 7, [90000]);
  assert.equal(result.status, "OK");
  assert.match(bodies[0].url, /price-response/);
  assert.deepEqual(bodies[0].body.list_prices, [90000]);
  assert.equal("discounts" in bodies[0].body, false);
  refuse = true;
  await assert.rejects(fetchListPriceResponse(variant, "2026-01-31", 7, [90000]), (error) => error.statusCode === 503);
  assert.equal(bodies.length, 2);
});

test("list prices simulated are steps around today's price, rounded and distinct", () => {
  const { listPriceLevels } = require("../src/modules/business-data/profit-simulation.service");
  assert.deepEqual(listPriceLevels(250000), [200000, 213000, 225000, 238000, 263000, 275000, 288000, 300000]);
  assert.deepEqual(listPriceLevels(10), [8, 9, 11, 12]);
});

test("reads the weekday reference line and the simple methods' backtest; older services may leave both out", () => {
  const reference = { method: "WEEKDAY_MEAN", daily: Array(28).fill(0.5), totals: { d7: 3.5, d14: 7, d28: 14 } };
  const backtest = {
    count: 4, actual: 30, model: { mae: 1, wape: 0.3, bias: 0 }, mean_28: { mae: 1.2, wape: 0.4, bias: 0.1 },
    weekday: { mae: 1.1, wape: 0.35, bias: -0.05 }, ses: { mae: 1.3, wape: 0.5, bias: 0.02 }, croston: null,
  };
  const result = parseForecastResponseV2(envelope([okResult("v", { reference, backtest })]), "r", "2026-01-31", lengths).get("v");
  assert.deepEqual(result.details.reference, reference);
  assert.equal(result.details.backtest.actual, 30);
  assert.deepEqual(result.details.backtest.simple, { weekday: { mae: 1.1, wape: 0.35, bias: -0.05 }, ses: { mae: 1.3, wape: 0.5, bias: 0.02 }, croston: null });
  const old = parseForecastResponseV2(envelope([okResult()]), "r", "2026-01-31", lengths).get("v");
  assert.equal(old.details.reference, undefined);
  assert.equal(old.details.backtest.simple, undefined);
  // Too few plain days: the service sends null and the forecast simply has no reference.
  const thin = parseForecastResponseV2(envelope([okResult("v", { reference: null })]), "r", "2026-01-31", lengths).get("v");
  assert.equal(thin.details.reference, undefined);
  const bad = (change) => assert.throws(() => parseForecastResponseV2(envelope([okResult("v", change)]), "r", "2026-01-31", lengths), /không hợp lệ/);
  bad({ reference: { ...reference, method: "MEAN_28" } });
  bad({ reference: { ...reference, totals: { d7: 4, d14: 7, d28: 14 } } });
  bad({ reference: { ...reference, daily: Array(27).fill(0.5) } });
  bad({ backtest: { ...backtest, actual: -1 } });
});

test("the shop's comparison pools every method over the same products, weighted by what they sold", () => {
  const { compareMethods } = require("../src/modules/ai-forecast/forecast-methods");
  const score = (wape, bias = 0) => ({ mae: 1, wape, bias });
  const product = (actual, model, weekday, count = 4) => ({
    count, actual, model: score(model, 0.1), mean28: score(0.5), simple: { weekday: score(weekday, -0.1), ses: score(0.6), croston: score(0.55) },
  });
  const result = compareMethods([
    product(100, 0.2, 0.4),   // AI clearly closer
    product(50, 0.42, 0.4),   // within 5 points: equal
    product(10, 0.9, 0.5),    // AI further off
    product(80, 0.1, 0.1, 1), // one week only: left out
    { count: 4, actual: 40, model: score(0.3), mean28: score(0.4) }, // older service, no simple methods: left out
    null,
  ]);
  assert.equal(result.products, 3);
  assert.equal(result.weeks, 12);
  assert.equal(result.units, 160);
  assert.deepEqual(result.versusReference, { better: 1, equal: 1, worse: 1 });
  assert.deepEqual(result.methods.map((entry) => entry.method), ["MODEL", "WEEKDAY_MEAN", "MEAN_28", "CROSTON_SBA", "SES"]);
  const model = result.methods.find((entry) => entry.method === "MODEL");
  assert.equal(model.wape, Math.round(((0.2 * 100 + 0.42 * 50 + 0.9 * 10) / 160) * 10_000) / 10_000);
  assert.equal(model.bias, 0.1);
  assert.deepEqual(compareMethods([]), { products: 0, weeks: 0, units: 0, methods: [], versusReference: { better: 0, equal: 0, worse: 0 } });
});

test("the served forecast is compared when every product has it, and then decides the product-by-product count", () => {
  const { compareMethods } = require("../src/modules/ai-forecast/forecast-methods");
  const score = (wape, bias = 0) => ({ mae: 1, wape, bias });
  const product = (actual, model, served) => ({
    count: 4, actual, model: score(model), mean28: score(0.5), simple: { weekday: score(0.4), ses: score(0.6), croston: score(0.55) },
    ...(served === undefined ? {} : { served: score(served, 0.02) }),
  });
  // The model alone is no better than the weekday line, but with the shop's corrections it is.
  const both = compareMethods([product(100, 0.4, 0.25), product(50, 0.42, 0.3)]);
  assert.equal(both.methods[0].method, "SERVED");
  assert.equal(both.methods[0].wape, Math.round(((0.25 * 100 + 0.3 * 50) / 150) * 10_000) / 10_000);
  assert.deepEqual(both.versusReference, { better: 2, equal: 0, worse: 0 });
  // One product without it: the row is left out and the model alone is counted, so every row rests on the same products.
  const mixed = compareMethods([product(100, 0.4, 0.25), product(50, 0.42)]);
  assert.ok(!mixed.methods.some((entry) => entry.method === "SERVED"));
  assert.deepEqual(mixed.versusReference, { better: 0, equal: 2, worse: 0 });
});

test("parses the served forecast's backtest score", () => {
  const backtest = { count: 4, actual: 30, model: { mae: 1, wape: 0.3, bias: 0 }, mean_28: { mae: 1.2, wape: 0.4, bias: 0.1 }, served: { mae: 0.9, wape: 0.25, bias: 0.02 } };
  const result = parseForecastResponseV2(envelope([okResult("v", { backtest })]), "r", "2026-01-31", lengths).get("v");
  assert.deepEqual(result.details.backtest.served, { mae: 0.9, wape: 0.25, bias: 0.02 });
  assert.equal(parseForecastResponseV2(envelope([okResult()]), "r", "2026-01-31", lengths).get("v").details.backtest.served, undefined);
});

test("parses each scored week, newest first, one per counted week", () => {
  const week = (asOf, extra = {}) => ({ as_of: asOf, actual: 14, model: 12, mean_28: 15, weekday: 13, ses: 16, croston: 11, ...extra });
  const base = { count: 2, actual: 28, model: { mae: 1, wape: 0.3, bias: 0 }, mean_28: { mae: 1.2, wape: 0.4, bias: 0.1 } };
  const parse = (weeks) => parseForecastResponseV2(envelope([okResult("v", { backtest: { ...base, weeks } })]), "r", "2026-01-31", lengths).get("v").details.backtest.weeks;
  assert.deepEqual(parse([week("2026-01-24", { served: 13.5, days: 5 }), week("2026-01-17")]), [
    { asOf: "2026-01-24", days: 5, actual: 14, model: 12, mean28: 15, weekday: 13, ses: 16, croston: 11, served: 13.5 },
    { asOf: "2026-01-17", actual: 14, model: 12, mean28: 15, weekday: 13, ses: 16, croston: 11 }, // an older service: whole weeks
  ]);
  const bad = (weeks) => assert.throws(() => parse(weeks), /không hợp lệ/);
  bad([week("2026-01-24")]);                          // fewer weeks than counted
  bad([week("2026-01-17"), week("2026-01-24")]);      // oldest first
  bad([week("2026-01-24"), week("24/01", {})]);       // not a date
  bad([week("2026-01-24", { model: -1 }), week("2026-01-17")]);
  bad([week("2026-01-24", { days: 8 }), week("2026-01-17")]);
  bad([week("2026-01-24", { days: 4.5 }), week("2026-01-17")]);
});

test("each past week is sent with the corrections of its own time, never learned from that week", () => {
  const { pastCorrections } = require("../src/modules/ai-forecast/forecast-backtest-corrections");
  // Every past week sold half again what the model said, at a volume where that is beyond chance; a week counts once it
  // has ended by the cut day.
  const windows = new Map([["v", ["2026-02-21", "2026-02-14", "2026-02-07", "2026-01-31"].map((asOf) => ({ asOf, actual: 150, predicted: 100, rawPredicted: 100 }))]]);
  const evidence = { measuredAt: "2026-02-28", days: [], behaviour: undefined };
  const result = pastCorrections("2026-03-01", evidence, windows, ["v", "w"]).get("v");
  // Cut 22/02 knows the weeks of 14/02, 07/02 and 31/01; 15/02 knows two; 08/02 only one, too few; 01/02 none.
  assert.deepEqual(result.map((entry) => entry.as_of), ["2026-02-22", "2026-02-15"]);
  assert.ok(result.every((entry) => entry.calibration_scale > 1 && entry.adjustments === undefined));
  assert.ok(result[0].calibration_scale > result[1].calibration_scale); // more agreeing weeks, closer to 1.5
  assert.deepEqual(pastCorrections("2026-03-01", evidence, windows, ["v", "w"]).get("w"), []);
  // Six past weeks are sent for, the six the service scores: a week known long before every cut corrects all six.
  const early = new Map([["v", ["2026-01-03", "2025-12-27", "2025-12-20"].map((asOf) => ({ asOf, actual: 150, predicted: 100, rawPredicted: 100 }))]]);
  assert.deepEqual(pastCorrections("2026-03-01", evidence, early, ["v"]).get("v").map((entry) => entry.as_of),
    ["2026-02-22", "2026-02-15", "2026-02-08", "2026-02-01", "2026-01-25", "2026-01-18"]);
});

test("the decision of today carries the decision each past scored week got, so the screen shows from which week it corrected", () => {
  const { withPastDecisions } = require("../src/modules/ai-forecast/forecast-backtest-corrections");
  const windows = new Map([["v", ["2026-02-21", "2026-02-14", "2026-02-07", "2026-01-31"].map((asOf) => ({ asOf, actual: 150, rawPredicted: 100 }))]]);
  const today = { scale: 1.4, reason: "APPLIED", windows: 4, medianRatio: 1.5 };
  const past = withPastDecisions("2026-03-01", new Map([["v", today]]), windows).get("v").past;
  assert.deepEqual(past.map((entry) => [entry.asOf, entry.reason]), [
    ["2026-02-22", "APPLIED"], ["2026-02-15", "APPLIED"], ["2026-02-08", "NOT_ENOUGH_WINDOWS"], ["2026-02-01", "NOT_ENOUGH_WINDOWS"],
    ["2026-01-25", "NOT_ENOUGH_WINDOWS"], ["2026-01-18", "NOT_ENOUGH_WINDOWS"],
  ]);
  assert.ok(past[0].scale > 1 && past[2].scale === 1);
  // Each decision carries the weeks it read, only those ended before its own week, so the screen can show why.
  assert.deepEqual(past[0].weeks.map((week) => week.from), ["2026-02-15", "2026-02-08", "2026-02-01"]);
  assert.equal(past[0].windows, 3);
  assert.deepEqual(past[3].weeks, []);
});

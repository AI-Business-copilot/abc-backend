require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { attachForecasts } = require("../src/modules/ai-forecast/forecast-client");
const { parseForecastResponseV2, parsePriceResponse } = require("../src/modules/ai-forecast/forecast-client-v2");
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
    variantId: "a", category: "Đồ uống", ageDays: 400, grossDailySales: Array(60).fill(2), forecastStockoutDays: Array(60).fill(false),
    historyDiscount: Array(60).fill(0.1), productTemplateId: "t", categoryId: null, basePrice: 1000,
  };
  const settings = { forecast: { minSeriesDays: 28, closedRanges: [{ from: "2026-01-20", to: "2026-01-21" }, { from: "2026-02-10", to: "2026-02-10" }] } };
  const result = await attachForecasts({ asOf: "2026-01-31", today: "2026-02-01", variants: [variant] }, settings,
    { promotions: contextOf(promotion()), calibrationScale: 1.1 });
  assert.ok(request.url.endsWith("/v2/forecasts:predict"));
  const sent = request.body.variants[0];
  assert.equal(sent.age_days, 400);
  assert.equal(sent.category, "Đồ uống");
  assert.equal(sent.history.length, 60);
  assert.equal(sent.history.at(-1).date, "2026-01-31");
  assert.equal(sent.history.at(-1).discount, 0.1);
  assert.deepEqual(sent.history.filter((day) => !day.store_open).map((day) => day.date), ["2026-01-20", "2026-01-21"]);
  assert.equal(sent.plan.length, 28);
  assert.equal(sent.plan.find((day) => day.date === "2026-02-04").discount, 0.2);
  assert.equal(sent.plan.find((day) => day.date === "2026-02-10").store_open, false);
  assert.deepEqual(request.body.calibration, { scale: 1.1 });
  assert.equal(result.variants[0].forecast.details.selectionReason, "MODEL");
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

require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { prisma } = require("../src/shared/infrastructure/database/prisma.client");
const { aiInsightsService } = require("../src/modules/ai-insights/ai-insights.service");
const { forecastHistory } = require("../src/modules/ai-forecast/forecast-history.service");
const { replenishmentService } = require("../src/modules/ai-forecast/replenishment.service");

const enabled = process.env.AI_FORECAST_ISOLATED_FLOW === "1";

test("PostgreSQL and forecast service: analysis to history and draft PO", { skip: !enabled }, async () => {
  const database = new URL(process.env.DATABASE_URL);
  assert.equal(database.protocol, "postgresql:");
  assert.equal(database.hostname, "127.0.0.1");
  assert.equal(database.pathname, "/forecast_integration");
  const forecast = new URL(process.env.FORECAST_RESEARCH_URL);
  assert.equal(forecast.protocol, "http:");
  assert.equal(forecast.hostname, "127.0.0.1");
  assert.ok(process.env.FORECAST_RESEARCH_TOKEN);
  const businessId = process.env.AI_FORECAST_TEST_BUSINESS;
  const sku = process.env.AI_FORECAST_TEST_SKU;
  const prefix = process.env.AI_FORECAST_TEST_DEMO_PREFIX;
  assert.ok(businessId && sku && prefix && sku.startsWith(prefix), "An isolated demo business and SKU are required.");
  assert.equal(await prisma.business.count(), 1, "The database must contain exactly the dedicated test business.");
  const business = await prisma.business.findUnique({ where: { id: businessId } });
  assert.ok(business && business.status === "SUSPENDED" && business.name.startsWith("FORECAST-ISOLATED-TEST-"),
    "Refusing to analyze a business without the isolated test marker.");
  const user = await prisma.user.findFirst({
    where: { status: "ACTIVE", memberships: { some: { businessId, status: "ACTIVE" } } },
    select: { id: true, authUserId: true },
  });
  const variant = await prisma.productVariant.findFirst({ where: { businessId, sku }, select: { id: true } });
  assert.ok(user && variant, "The isolated demo fixture needs an active member and the selected SKU.");
  assert.equal(await prisma.aiInsightRun.count({ where: { businessId } }), 0, "Use a fresh isolated fixture.");
  assert.equal(await prisma.purchaseOrder.count({ where: { businessId, status: "DRAFT" } }), 0);

  const v2 = (process.env.FORECAST_SERVICE_API ?? "v2") === "v2";
  if (v2) {
    // A store-wide promotion and a closed range inside the plan window must reach the model through the real queries.
    const day = (offset) => new Date(Date.now() + 7 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10); // Vietnam business date
    await prisma.promotion.create({
      data: {
        businessId, name: "ISOLATED-TEST-PROMO", discountType: "PERCENTAGE", discountValue: 20, scope: "STORE",
        startsAt: new Date(`${day(1)}T00:00:00+07:00`), endsAt: new Date(`${day(6)}T00:00:00+07:00`), status: "ACTIVE", createdBy: user.id,
      },
    });
    await aiInsightsService.updateSettings(businessId, user.id, { forecast: { closedRanges: [{ from: day(10), to: day(11) }] } });
  }

  const analysis = await aiInsightsService.run(businessId, "MANUAL", user.id);
  assert.equal(analysis.forecastStatus, "READY");
  const latest = await prisma.aiForecast.findUnique({ where: { businessId_variantId: { businessId, variantId: variant.id } } });
  assert.ok(latest && latest.status === "OK" && latest.runId === analysis.runId);
  if (v2) {
    const stored = latest.result;
    assert.equal(stored.dailyRates.length, 28);
    assert.ok(stored.details && stored.details.quantiles, "v2 results carry calibrated quantiles");
    assert.ok(["MODEL", "FEW_CLEAN_DAYS", "LOW_VOLUME", "CALENDAR_UNSUPPORTED"].includes(stored.details.selectionReason));
    // today + 10 and + 11 are closed, so they sit at plan indexes 10 and 11 (index 0 is today) for both the model and the baseline
    assert.equal(stored.dailyRates[10], 0);
    assert.equal(stored.dailyRates[11], 0);
    assert.ok(stored.dailyRates[9] > 0 || stored.totals.d28 === 0);
    if (stored.details.selectionReason === "MODEL") {
      assert.ok(stored.details.drivers.some((driver) => driver.key === "promotion"), "the active promotion must show up as a driver");
      assert.ok(stored.details.drivers.some((driver) => driver.key === "closure"), "the closed range must show up as a driver");
    }
    console.log(`v2 forecast ${stored.model}/${stored.details.selectionReason}, drivers: ${JSON.stringify(stored.details.drivers)}`);
    // the price table reads one SKU through the real queries and the price-response endpoint
    const { getPriceResponse } = require("../src/modules/business-data/profit-simulation.service");
    const curve = await getPriceResponse(businessId, { variantId: variant.id, days: "7" });
    assert.equal(curve.status, "READY", JSON.stringify(curve));
    assert.equal(curve.levels[0].discountPercent, 0);
    assert.ok(curve.levels.length >= 8);
    for (let index = 1; index < curve.levels.length; index++) assert.ok(curve.levels[index].units >= curve.levels[index - 1].units);
    assert.ok(curve.levels.at(-1).units > curve.levels[0].units, "a 50% discount must raise expected sales");
    assert.equal(curve.plannedPromotion, true, "the 20% promotion created above falls inside the period");
    console.log(`price response ${curve.model}: ${curve.levels.map((l) => `${l.discountPercent}%->${l.units}`).join(" ")}`);
  }
  const history = await forecastHistory(businessId, variant.id);
  const item = history.items.find((row) => row.runId === analysis.runId);
  assert.ok(item);
  assert.equal(item.nextDayEvaluation.status, "OK");
  assert.deepEqual(item.nextDayEvaluation.evaluations.map((row) => row.status), Array(3).fill("PENDING"));

  const suggestion = await prisma.aiReplenishmentItem.findFirst({
    where: { businessId, runId: analysis.runId, status: "PENDING", supplierId: { not: null } },
    orderBy: { id: "asc" },
  });
  assert.ok(suggestion, "The isolated fixture must produce a supplier-backed suggestion.");
  const result = await replenishmentService.createDraftOrders(businessId, user.authUserId, user.id, {
    items: [{ id: suggestion.id }],
  });
  assert.equal(result.orders.length, 1);
  const order = await prisma.purchaseOrder.findUnique({ where: { id: result.orders[0].id }, include: { purchaseOrderItems: true } });
  assert.ok(order && order.businessId === businessId && order.status === "DRAFT");
  assert.equal(order.purchaseOrderItems.length, 1);
  assert.equal(order.purchaseOrderItems[0].variantId, suggestion.variantId);
  assert.equal(order.purchaseOrderItems[0].orderedQty, suggestion.suggestedQty);
  const updated = await prisma.aiReplenishmentItem.findUnique({ where: { id: suggestion.id } });
  assert.equal(updated.status, "ORDERED");
  assert.equal(updated.poId, order.id);
});

test.after(async () => { if (enabled) await prisma.$disconnect(); });

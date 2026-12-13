/**
 * Step 2 of the factor evaluation (abc-ml `tools/factor_evaluation.py`): for every week of a simulated world, what the
 * nightly analysis would send with each product's forecast, measured with the production code from what was known before
 * that week: past model forecasts, sales, stockouts, promotions and the calendar.
 *
 *   npx ts-node --transpile-only scripts/factor-evaluation.ts <directory with world-*.json>
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { addDays, daysBetween } from "../src/modules/ai-insights/snapshot/build-snapshot";
import { measureBehaviour, segmentsOf, DIMENSIONS, type ProductBehaviour } from "../src/modules/ai-forecast/forecast-behaviour";
import { calendarEvents } from "../src/modules/ai-forecast/forecast-calendar";
import {
  adjustmentsOf, measureFactors, observedDays, type FactorDay, type FactorPromotion, type RecordForecast,
} from "../src/modules/ai-forecast/forecast-factors";

const FACTOR_HISTORY_DAYS = 182;
const BEHAVIOUR_DAYS = 730;
const FIRST_SCORED = "2025-01-05", LAST_SCORED = "2025-12-01";

interface World {
  seed: number; start: string; days: number; shops: Record<string, number[]>; store_open: number[];
  skus: Array<{ id: string; category: string; sector: string; units: number[]; stockout: number[]; listed: number[]; discount: number[] }>;
  forecasts: Array<{ sku: number; origin: string; model: boolean; daily: number[]; discounts: number[] }>;
}

const dayStart = (day: string) => Date.parse(`${day}T00:00:00+07:00`);

/** Each run of days at one discount is one promotion, known two weeks before it starts. */
function promotionsOf(id: string, start: string, discount: number[]): FactorPromotion[] {
  const result: FactorPromotion[] = [];
  for (let index = 0; index < discount.length; index++) {
    const rate = discount[index];
    if (!(rate > 0) || (index > 0 && discount[index - 1] === rate)) continue;
    let end = index;
    while (end + 1 < discount.length && discount[end + 1] === rate) end++;
    const first = addDays(start, index);
    result.push({
      id: `${first}:${rate}`, discountType: "PERCENTAGE", discountValue: Math.round(rate * 10000) / 100, scope: "PRODUCT",
      minOrderAmount: null, startsAt: dayStart(first), endsAt: dayStart(addDays(start, end + 1)), createdAt: dayStart(first) - 14 * 86_400_000,
      productTemplateIds: [id], categoryIds: [],
    });
  }
  return result;
}

function evaluate(world: World) {
  const events = calendarEvents(addDays(world.start, -60), addDays(world.start, world.days + 60));
  const closed = world.store_open.map((open) => !open);
  const promotions = world.skus.map((sku) => promotionsOf(sku.id, world.start, sku.discount));
  // The promotion each day of each product belongs to, read once.
  const promotionIds = world.skus.map((sku, index) => {
    const ids: Array<string | null> = Array(sku.discount.length).fill(null);
    for (const promotion of promotions[index]) {
      for (let day = daysBetween(world.start, new Date(promotion.startsAt + 7 * 3_600_000).toISOString().slice(0, 10));
        day < sku.discount.length && dayStart(addDays(world.start, day)) < promotion.endsAt; day++) ids[day] = promotion.id;
    }
    return ids;
  });
  const ranges = closed.flatMap((isClosed, index) => (isClosed ? [{ from: addDays(world.start, index), to: addDays(world.start, index) }] : []));
  const forecastsBySku = new Map<number, RecordForecast[]>();
  for (const forecast of world.forecasts) {
    if (!forecast.model) continue;
    const asOf = addDays(forecast.origin, -1);
    const issued = new Date(`${asOf}T15:00:00Z`);
    const list = forecastsBySku.get(forecast.sku) ?? [];
    list.push({ asOf, issuedAt: issued, availableAt: issued, dailyRates: forecast.daily, scale: 1, byModel: true, events: [], plannedDiscounts: forecast.discounts });
    forecastsBySku.set(forecast.sku, list);
  }
  const shops: Record<string, Record<string, Record<string, unknown>>> = {};
  const statuses: Record<string, Record<string, string[]>> = {};
  for (const [shop, members] of Object.entries(world.shops)) {
    console.log(`  world ${world.seed} shop ${shop} (${members.length} products) ${new Date().toISOString().slice(11, 19)}`);
    shops[shop] = {};
    statuses[shop] = {};
    for (let today = FIRST_SCORED; today <= LAST_SCORED; today = addDays(today, 7)) {
      const end = daysBetween(world.start, today); // days known: [0, end)
      const from = Math.max(0, end - BEHAVIOUR_DAYS);
      const behaviours: Array<{ variantId: string; categoryPath: string[]; behaviour: ProductBehaviour }> = [];
      for (const index of members) {
        const sku = world.skus[index];
        const slice = <T>(values: T[]) => values.slice(from, end);
        const firstDay = addDays(world.start, from);
        const discounts = slice(sku.discount).map((rate, offset) => (rate > 0 ? { rate, id: promotionIds[index][from + offset] } : { rate: 0, id: null }));
        behaviours.push({
          variantId: sku.id, categoryPath: [sku.category, `sector:${sku.sector}`],
          behaviour: measureBehaviour({
            variantId: sku.id, firstDay, sales: slice(sku.units),
            stockout: slice(sku.stockout).map((value, offset) => (sku.listed[from + offset] ? Boolean(value) : null)),
            discounts, closed: slice(closed),
          }, events),
        });
      }
      const behaviour = segmentsOf(behaviours);
      const days: FactorDay[] = [];
      for (const index of members) {
        const sku = world.skus[index];
        const forecasts = (forecastsBySku.get(index) ?? []).filter((forecast) => forecast.asOf >= addDays(today, -FACTOR_HISTORY_DAYS) && forecast.asOf < today);
        if (!forecasts.length) continue;
        const segments = Object.fromEntries(DIMENSIONS.map((dimension) => [dimension, behaviour[sku.id]?.[dimension]?.segment ?? null]));
        days.push(...observedDays({
          variantId: sku.id, segments, plan: { productTemplateId: sku.id, categoryId: null }, firstDay: world.start,
          completeThrough: addDays(today, -1), sales: sku.units.slice(0, end),
          stockout: sku.stockout.slice(0, end).map((value, offset) => (sku.listed[offset] ? Boolean(value) : null)),
          firstSale: () => null, forecasts,
        }, promotions[index], { categoryAncestors: {} }, ranges, events));
      }
      const factors = { ...measureFactors(days, addDays(today, -1)), behaviour };
      const adjustments = adjustmentsOf(factors, members.map((index) => world.skus[index].id));
      shops[shop][today] = Object.fromEntries(adjustments);
      statuses[shop][today] = factors.factors.filter((factor) => factor.status === "READY")
        .map((factor) => `${factor.key}${factor.group ? `:${factor.group}:${factor.phase}` : ""}${factor.segment ? `@${factor.segment}` : ""}=${factor.value ?? factor.values?.join("/")}`);
    }
  }
  return { shops, statuses };
}

const directory = process.argv[2];
if (!directory) throw new Error("Thiếu thư mục dữ liệu.");
for (const file of readdirSync(directory).filter((name) => /^world-\d+\.json$/.test(name)).sort()) {
  const started = Date.now();
  const world = JSON.parse(readFileSync(join(directory, file), "utf-8")) as World;
  const result = evaluate(world);
  writeFileSync(join(directory, file.replace("world-", "factors-")), JSON.stringify(result));
  const last = result.statuses.large[LAST_SCORED] ?? [];
  console.log(`world ${world.seed}: ${((Date.now() - started) / 1000).toFixed(0)}s, READY at the end (large shop): ${last.length}`);
}

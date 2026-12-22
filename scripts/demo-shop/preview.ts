/**
 * A dry run of the demo shop's story for the forecast factors, in minutes instead of the hours a seed takes: the same
 * customers (same seed) are drawn without the database, every weekly analysis asks the local forecast service as the
 * nightly run does (with the factors that passed the check), and the factors are measured with the production code.
 * Stock is assumed to be always there, so it shows what the story lets the factors learn, not what the shelves allowed.
 *
 *   npm run demo:preview -- [--days 200] [--seed 2026] [--today 2026-12-11]
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";

import { PRODUCTS, variantsOf } from "./catalog";
import {
  LAUNCHES, PROMOTION_NOTICE_DAYS, SPECIAL_LOTS, expectedUnits, promotionsFor, specialLotQty, addDays, analysisOn, doubleDay, isoDay, planDay,
} from "./scenario";
import { measureBehaviour, segmentsOf, DIMENSIONS, type ProductBehaviour } from "../../src/modules/ai-forecast/forecast-behaviour";
import { calendarEvents } from "../../src/modules/ai-forecast/forecast-calendar";
import { modelCategoryOf } from "../../src/modules/ai-forecast/forecast-category";
import { parseForecastResponseV2 } from "../../src/modules/ai-forecast/forecast-client-v2";
import {
  adjustmentsOf, measureFactors, observedDays, type FactorDay, type FactorPromotion, type ForecastFactors, type RecordForecast,
} from "../../src/modules/ai-forecast/forecast-factors";
import type { ForecastAdjustments } from "../../src/modules/ai-forecast/forecast";

const argument = (name: string) => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? process.argv[index + 1] : undefined; };
const DAYS = Number(argument("days") ?? 200);
const SEED = Number(argument("seed") ?? 2026);
const TODAY = argument("today") ?? isoDay(Date.now());
const FIRST = -DAYS;
const HISTORY_DAYS = 60;
const FACTOR_HISTORY_DAYS = 182;
const iso = (day: number) => addDays(TODAY, day);
const index = (day: number) => day - FIRST;
const dayStart = (day: string) => Date.parse(`${day}T00:00:00+07:00`);

interface Variant { id: string; product: (typeof PRODUCTS)[number]; share: number; launch: number; path: string[] }
const variants: Variant[] = PRODUCTS.filter((product) => product.demand > 0).flatMap((product) => variantsOf(product).map((variant) => ({
  id: variant.key, product, share: variant.share, launch: Math.max(FIRST, LAUNCHES[product.code] ?? FIRST),
  path: [product.category, product.branch === "COSMETICS" ? "Mỹ phẩm" : "Thời trang"],
})));

// --- The story without the database -----------------------------------------------------------------------------
const storeSale = doubleDay(FIRST, TODAY);
const units = variants.map(() => new Array<number>(DAYS + 1).fill(0));
const discount = variants.map(() => new Array<number>(DAYS + 1).fill(0));
const promotionIds = variants.map(() => new Array<string | null>(DAYS + 1).fill(null));
const promotions: FactorPromotion[][] = variants.map(() => []);
const byKey = new Map(variants.map((variant, position) => [variant.id, position]));
for (let day = FIRST; day <= 0; day++) {
  for (const order of planDay(day, iso(day), SEED, storeSale, (code) => day >= (LAUNCHES[code] ?? FIRST))) {
    for (const line of order.lines) { const position = byKey.get(line.key); if (position !== undefined) units[position][index(day)] += line.qty; }
  }
}
const plans = [
  ...promotionsFor(TODAY).map((promotion) => ({ id: promotion.key, codes: promotion.products, rate: promotion.percent / 100, from: promotion.from, to: promotion.to })),
  ...(storeSale !== null ? [{ id: "STORE", codes: PRODUCTS.map((product) => product.code), rate: 0.1, from: storeSale, to: storeSale }] : []),
];
for (const plan of plans) {
  variants.forEach((variant, position) => {
    if (!plan.codes.includes(variant.product.code)) return;
    for (let day = Math.max(plan.from, FIRST); day <= Math.min(plan.to, 0); day++) {
      discount[position][index(day)] = plan.rate; promotionIds[position][index(day)] = plan.id;
    }
    promotions[position].push({
      id: plan.id, discountType: "PERCENTAGE", discountValue: plan.rate * 100, scope: "PRODUCT", minOrderAmount: null,
      startsAt: dayStart(iso(plan.from)), endsAt: dayStart(iso(plan.to + 1)),
      createdAt: dayStart(iso(Math.max(plan.from - PROMOTION_NOTICE_DAYS, FIRST))), productTemplateIds: [variant.id], categoryIds: [],
    });
  });
}
const events = calendarEvents(addDays(iso(FIRST), -60), addDays(TODAY, 60));

// --- Weekly analyses ---------------------------------------------------------------------------------------------
const stored = variants.map(() => [] as RecordForecast[]);
let lastBehaviours: Array<{ variantId: string; categoryPath: string[]; behaviour: ProductBehaviour }> = [];

function measure(day: number): ForecastFactors {
  const end = index(day) + 1; // days known: through `day`
  const today = iso(day + 1);
  const behaviours: Array<{ variantId: string; categoryPath: string[]; behaviour: ProductBehaviour }> = variants.map((variant, position) => {
    const from = index(variant.launch);
    return {
      variantId: variant.id, categoryPath: variant.path,
      behaviour: measureBehaviour({
        variantId: variant.id, firstDay: iso(variant.launch), sales: units[position].slice(from, end),
        stockout: units[position].slice(from, end).map(() => false),
        discounts: discount[position].slice(from, end).map((rate, offset) => ({ rate, id: promotionIds[position][from + offset] })),
        closed: units[position].slice(from, end).map(() => false),
      }, events),
    };
  });
  const behaviour = segmentsOf(behaviours);
  lastBehaviours = behaviours;
  const days: FactorDay[] = [];
  variants.forEach((variant, position) => {
    const forecasts = stored[position].filter((forecast) => forecast.asOf >= addDays(today, -FACTOR_HISTORY_DAYS) && forecast.asOf < today);
    if (!forecasts.length) return;
    const segments = Object.fromEntries(DIMENSIONS.map((dimension) => [dimension, behaviour[variant.id]?.[dimension]?.segment ?? null]));
    days.push(...observedDays({
      variantId: variant.id, segments, plan: { productTemplateId: variant.id, categoryId: null }, firstDay: iso(FIRST),
      completeThrough: iso(day), sales: units[position].slice(0, end), stockout: units[position].slice(0, end).map(() => false),
      forecasts,
    }, promotions[position], { categoryAncestors: {} }, [], events));
  });
  return { ...measureFactors(days, iso(day)), behaviour };
}

async function forecast(day: number, adjustments: Map<string, ForecastAdjustments>) {
  const asOf = iso(day);
  const payload = variants.flatMap((variant, position) => {
    const age = day - variant.launch + 1;
    if (age < 1) return [];
    const length = Math.min(age, HISTORY_DAYS);
    const history = Array.from({ length }, (_, offset) => {
      const at = day - length + 1 + offset;
      return { date: iso(at), units_sold: units[position][index(at)], stockout: false, discount: discount[position][index(at)], store_open: true };
    });
    // A promotion is known once it was created, a week before it starts.
    const plan = Array.from({ length: 28 }, (_, offset) => {
      const at = day + 1 + offset;
      const known = plans.find((item) => item.codes.includes(variant.product.code) && at >= item.from && at <= item.to && item.from - PROMOTION_NOTICE_DAYS <= day);
      return { date: iso(at), discount: known?.rate ?? 0, store_open: true };
    });
    const given = adjustments.get(variant.id);
    return [{
      variant_id: variant.id, category: modelCategoryOf(variant.product.name, variant.path).category, age_days: age, history, plan,
      ...(given && Object.keys(given).length ? { adjustments: given } : {}),
    }];
  });
  const requestId = randomUUID();
  const url = new URL("/v2/forecasts:predict", process.env.FORECAST_RESEARCH_URL).toString();
  if (!url.startsWith("http://127.0.0.1")) throw new Error("Chỉ chạy thử với dịch vụ dự báo nội bộ 127.0.0.1.");
  const response = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Forecast-Token": process.env.FORECAST_RESEARCH_TOKEN ?? "" },
    body: JSON.stringify({ request_id: requestId, as_of: asOf, min_series_days: 28, variants: payload }),
  });
  if (!response.ok) throw new Error(`Dịch vụ dự báo trả HTTP ${response.status}`);
  const parsed = parseForecastResponseV2(await response.json(), requestId, asOf, new Map(payload.map((item) => [item.variant_id, item.history.length])), 28);
  for (const [id, result] of parsed) {
    if (result.status !== "OK") continue;
    // Made at 2 in the morning of the day after `asOf`, like the nightly analysis.
    const issued = new Date(`${asOf}T19:00:00Z`);
    stored[byKey.get(id)!].push({
      asOf, issuedAt: issued, availableAt: issued, dailyRates: result.dailyRates, scale: 1, byModel: result.model === "LIGHTGBM_V2",
      events: [], plannedDiscounts: payload.find((item) => item.variant_id === id)!.plan.map((entry) => entry.discount),
      factorMultipliers: result.details?.factorMultipliers,
    });
  }
}

const label = (factor: ForecastFactors["factors"][number]) =>
  `${factor.key}${factor.group ? ` ${factor.group} ${factor.phase}` : ""} ${factor.segment ?? "SHOP"}`;

(async () => {
  console.log(`Chạy thử ${DAYS} ngày, từ ${iso(FIRST)} đến ${TODAY}, seed ${SEED}.`);
  const timeline: string[] = [];
  let last: ForecastFactors | null = null;
  for (let day = FIRST; day <= 0; day++) {
    if (!analysisOn(day, FIRST) && day !== 0) continue;
    last = measure(day);
    const adjustments = adjustmentsOf(last, variants.map((variant) => variant.id));
    await forecast(day, adjustments);
    const ready = last.factors.filter((factor) => factor.status === "READY").map((factor) => `${label(factor)}=${factor.value ?? factor.values?.join("/")}`);
    timeline.push(`  ${iso(day)}: ${adjustments.size} sp được chỉnh; READY: ${ready.join(", ") || "-"}`);
  }
  console.log("Khuyến mãi:", promotionsFor(TODAY).map((promotion) => `${promotion.key} ${iso(promotion.from)}..${iso(promotion.to)} [${promotion.products.join(",")}]`).join("; "));
  // A special lot is sold first from the day it arrives: what is left of it when it reaches its mark.
  for (const lot of SPECIAL_LOTS) {
    const arrives = lot.day === "OPENING" ? FIRST : lot.day;
    const qty = specialLotQty(lot, FIRST, TODAY);
    let sold = 0;
    variants.forEach((variant, position) => {
      if (variant.product.code !== lot.product) return;
      for (let day = arrives; day < lot.leftDay; day++) sold += units[position][index(day)];
    });
    const expected = expectedUnits(variants.find((variant) => variant.product.code === lot.product)!.product, arrives, lot.leftDay, TODAY, storeSale);
    console.log(`  Lô ${lot.tag}: ${qty} sp, bán ${sold} (kỳ vọng ${expected.toFixed(0)}) tới ${iso(lot.leftDay)}, còn ${qty - sold} (cần ~${lot.leftover})`);
  }
  console.log("Từng lần phân tích:");
  console.log(timeline.join("\n"));
  if (!last) return;
  // What the last analysis lets the screens show: a factor that passed the check on every dimension, and on every level.
  const ready = last.factors.filter((factor) => factor.status === "READY");
  const dimensionOf = (factor: (typeof ready)[number]) => (factor.key === "EVENT" ? factor.group! : "PROMOTION");
  const sourcesIn = (factor: (typeof ready)[number]) => new Set(variants.flatMap((variant) => {
    const segment = last!.behaviour?.[variant.id]?.[dimensionOf(factor) as "PROMOTION"];
    return segment && segment.segment === factor.segment ? [segment.source] : [];
  }));
  const covered = {
    WEEKDAY: ready.some((factor) => factor.key === "WEEKDAY"), PROMOTION: ready.some((factor) => factor.key === "PROMOTION"),
    gift: ready.some((factor) => factor.group === "gift"), shopping_day: ready.some((factor) => factor.group === "shopping_day"),
    "riêng": ready.some((factor) => factor.scope === "SEGMENT" && sourcesIn(factor).has("OWN_HISTORY")),
    "danh mục": ready.some((factor) => factor.scope === "SEGMENT" && sourcesIn(factor).has("CATEGORY")),
    shop: ready.some((factor) => factor.scope === "SHOP" && factor.key !== "WEEKDAY"),
  };
  console.log(`\nPHỦ ${Object.values(covered).filter(Boolean).length}/7: ${Object.entries(covered).map(([name, ok]) => `${name}${ok ? "✓" : "✗"}`).join(" ")}`);
  console.log(`\nLần cuối (${last.measuredAt}): ${last.days} ngày, ${last.products} sp`);
  for (const factor of last.factors) {
    console.log(`  ${label(factor).padEnd(40)} ${factor.status.padEnd(11)} ${(factor.waitingFor ?? "").padEnd(5)} ${String(factor.value ?? factor.values?.join("/") ?? "").padEnd(32)} `
      + `occ ${factor.evidence.occasions} days ${factor.evidence.days}${factor.check ? ` check ${factor.check.before}->${factor.check.after} (${factor.check.days}d)` : ""}`);
  }
  console.log("\nNhóm của từng biến thể: nhóm/nguồn (lịch sử riêng: lift, số dịp, số bán kỳ vọng)");
  const shown = ["PROMOTION", "gift", "shopping_day"] as const;
  for (const variant of variants) {
    const segments = last.behaviour?.[variant.id];
    const own = lastBehaviours.find((item) => item.variantId === variant.id)?.behaviour;
    if (!segments || !own) continue;
    console.log(`  ${variant.id.padEnd(24)} ${shown.map((dimension) => `${dimension}=${segments[dimension].reaction ?? "?"}/${segments[dimension].source[0]}`
      + `(${own[dimension].lift ?? "-"},${own[dimension].occasions},${own[dimension].expected.toFixed(0)})`).join(" ")}`);
  }
})().catch((error) => { console.error(error); process.exit(1); });

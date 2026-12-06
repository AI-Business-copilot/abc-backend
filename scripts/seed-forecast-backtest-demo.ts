/**
 * Seeds the forecast-vs-reality demo (prefix DEMO-BT-) in an existing shop, step by step through time:
 * 60 days of sales, then for each weekly checkpoint the early-morning analysis of that day (as the nightly run would have
 * made it, with only the days before it to look at) followed by the week of sales that "really happened" after it.
 * The comparison screen then has past forecasts, what sold, the corrections made and the accuracy measured, for every
 * scenario in forecast-backtest-plan.ts. See docs/demo-forecast-backtest.md.
 *
 * Usage: npm run seed:ai-backtest -- <businessId> --confirm-demo-reset [--stress]
 *        npm run seed:ai-backtest -- <businessId> --cleanup-only
 * Only DEMO-BT- data of that shop is touched. Then press "Phân tích lại" to make today's analysis.
 */
import dotenv from "dotenv";
dotenv.config();
import { Prisma } from "@prisma/client";

import { prisma } from "../src/shared/infrastructure/database/prisma.client";
import { businessDataService } from "../src/modules/business-data/business-data.service";
import { attachForecasts } from "../src/modules/ai-forecast/forecast-client";
import { correctionsOf, loadAccuracyWindows, measureAccuracy, type ForecastAccuracy } from "../src/modules/ai-forecast/forecast-accuracy";
import { loadPromotionContext } from "../src/modules/ai-forecast/forecast-context";
import { loadInsightSettings } from "../src/modules/ai-insights/settings-store";
import { addDays, buildSnapshot, businessToday, windowStart } from "../src/modules/ai-insights/snapshot/build-snapshot";
import { BT_PREFIX, SCENARIOS, buildTimeline, planStock, productsFor, type BtProduct, type StockPlan, type Timeline } from "./forecast-backtest-plan";

const NAME_SUFFIX = " (DEMO-BT)";
const at = (day: string, hour: number) => new Date(`${day}T${String(hour).padStart(2, "0")}:00:00+07:00`);

interface Seeded {
  product: BtProduct;
  variantId: string;
  plan: StockPlan;
}

async function cleanup(businessId: string) {
  await prisma.$transaction(async (tx) => {
    const variants = await tx.productVariant.findMany({ where: { businessId, sku: { startsWith: BT_PREFIX } }, select: { id: true, templateId: true } });
    const variantIds = variants.map((variant) => variant.id);
    if (variantIds.length) {
      const orders = await tx.order.findMany({ where: { businessId, orderCode: { startsWith: BT_PREFIX } }, select: { id: true } });
      const orderIds = orders.map((order) => order.id);
      const foreign = await tx.orderItem.count({ where: { variantId: { in: variantIds }, order: { NOT: { orderCode: { startsWith: BT_PREFIX } } } } });
      const others = await tx.inventoryLedger.count({
        where: { businessId, variantId: { in: variantIds }, NOT: { OR: [{ referenceDocType: "DEMO_BT_STOCK" }, { referenceDocType: "ORDER", referenceDocId: { in: orderIds } }] } },
      });
      if (foreign || others) throw new Error("Sản phẩm DEMO-BT- đã có đơn hoặc biến động kho khác; không tự động xóa.");
      await tx.inventoryLedger.deleteMany({ where: { businessId, variantId: { in: variantIds } } });
      await tx.orderPayment.deleteMany({ where: { orderId: { in: orderIds } } });
      await tx.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
      await tx.order.deleteMany({ where: { id: { in: orderIds } } });
      await tx.$executeRaw`DELETE FROM channel_daily_product_metrics WHERE business_id = ${businessId}::uuid AND variant_id = ANY(${variantIds}::uuid[])`;
      await tx.aiInsight.deleteMany({ where: { businessId, variantId: { in: variantIds } } });
      await tx.aiReplenishmentItem.deleteMany({ where: { businessId, variantId: { in: variantIds } } });
      await tx.aiForecast.deleteMany({ where: { businessId, variantId: { in: variantIds } } });
      await tx.aiForecastHistory.deleteMany({ where: { businessId, variantId: { in: variantIds } } });
      await tx.inventoryBalance.deleteMany({ where: { variantId: { in: variantIds } } });
      await tx.productVariant.deleteMany({ where: { id: { in: variantIds } } });
      await tx.productTemplate.deleteMany({ where: { id: { in: variants.map((variant) => variant.templateId) } } });
    }
    // The replayed analyses are the only runs marked as such; they hold nothing once their forecasts are gone.
    await tx.$executeRaw`DELETE FROM ai_insight_runs WHERE business_id = ${businessId}::uuid AND summary->>'demoReplay' = 'true'`;
    await tx.category.deleteMany({ where: { businessId, code: { startsWith: BT_PREFIX } } });
    await tx.cashShift.deleteMany({ where: { businessId, shiftNotes: `AI_DEMO:${BT_PREFIX}`, orders: { none: {} }, orderPayments: { none: {} }, cashTransactions: { none: {} }, customerReturns: { none: {} } } });
  }, { timeout: 120_000 });
  console.log("Đã xóa dữ liệu DEMO-BT- cũ.");
}

async function createCatalogue(businessId: string, timeline: Timeline, products: BtProduct[]) {
  const existingShift = await prisma.cashShift.findFirst({ where: { businessId }, select: { userId: true } });
  const user = existingShift ?? await prisma.user.findFirst({ where: { memberships: { some: { businessId } } }, select: { id: true } });
  if (!user) throw new Error("Cửa hàng chưa có nhân viên để tạo ca thu ngân demo.");
  const userId = "userId" in user ? user.userId : user.id;
  const shift = await prisma.cashShift.create({
    data: { businessId, userId, openedAt: at(addDays(timeline.firstDay, -1), 6), closedAt: new Date(), shiftNotes: `AI_DEMO:${BT_PREFIX}`, openingCash: new Prisma.Decimal(0), status: "CLOSED" },
  });
  const categories = new Map<string, string>();
  for (const name of new Set(products.map((product) => product.category))) {
    const category = await prisma.category.create({ data: { businessId, name: `${name}${NAME_SUFFIX}`, code: `${BT_PREFIX}${name.replace(/\s+/g, "").toUpperCase()}` } });
    categories.set(name, category.id);
  }
  const createdAt = at(addDays(timeline.firstDay, -1), 5);
  const seeded: Seeded[] = [];
  for (const product of products) {
    const template = await prisma.productTemplate.create({
      data: {
        businessId, name: `${product.name}${NAME_SUFFIX}`, code: `${BT_PREFIX}${product.code}`, categoryId: categories.get(product.category),
        unitOfMeasure: "Cái", hasLotTracking: false, isActive: true, createdAt,
      },
    });
    const variant = await prisma.productVariant.create({
      data: {
        businessId, templateId: template.id, sku: `${BT_PREFIX}${product.code}`, basePrice: new Prisma.Decimal(product.price),
        costPrice: new Prisma.Decimal(product.cost), leadTimeDays: 5, safetyStockQty: 0, isActive: true, createdAt,
      },
    });
    await prisma.inventoryBalance.create({ data: { businessId, variantId: variant.id, quantityOnHand: 0 } });
    seeded.push({ product, variantId: variant.id, plan: planStock(product, timeline) });
  }
  return { shift, seeded };
}

/** Writes the sales, restocks and stock of every product for the days from `from` to `to`, as real documents. */
async function seedDays(businessId: string, shift: { id: string; userId: string }, seeded: Seeded[], from: string, to: string, state: { orderSeq: number }) {
  for (const item of seeded) {
    const { product, variantId } = item;
    const all = item.plan.days;
    const ledger = (quantityChanged: number, balanceAfter: number, day: string, hour: number, kind: "OPENING_STOCK" | "POS_SALE", orderId?: string) =>
      prisma.inventoryLedger.create({
        data: {
          businessId, variantId, transactionType: kind, quantityChanged, balanceAfter, unitCost: new Prisma.Decimal(product.cost),
          totalCostValue: new Prisma.Decimal(product.cost * quantityChanged), referenceDocType: orderId ? "ORDER" : "DEMO_BT_STOCK",
          referenceDocId: orderId ?? variantId, createdBy: shift.userId, createdAt: at(day, hour),
        },
      });
    let last = -1;
    for (let index = 0; index < all.length; index++) {
      const day = all[index];
      if (day.day < from || day.day > to) continue;
      last = index;
      if (index === 0) await ledger(item.plan.opening, item.plan.opening, day.day, 6, "OPENING_STOCK");
      if (day.restock > 0) await ledger(day.restock, (index === 0 ? item.plan.opening : all[index - 1].balanceAfter) + day.restock, day.day, 6, "OPENING_STOCK");
      if (day.sold <= 0) continue;
      const gross = product.price * day.sold;
      const cogs = product.cost * day.sold;
      const order = await prisma.order.create({
        data: {
          businessId, shiftId: shift.id, cashierId: shift.userId, orderCode: `${BT_PREFIX}${String(++state.orderSeq).padStart(5, "0")}`, status: "COMPLETED",
          totalGrossAmount: new Prisma.Decimal(gross), discountAmount: new Prisma.Decimal(0), totalNetAmount: new Prisma.Decimal(gross),
          totalCogsAmount: new Prisma.Decimal(cogs), grossProfit: new Prisma.Decimal(gross - cogs), createdAt: at(day.day, 12),
          orderItems: {
            create: [{
              variantId, lotItemId: null, quantity: day.sold, unitPrice: new Prisma.Decimal(product.price), unitCost: new Prisma.Decimal(product.cost),
              discountAmount: new Prisma.Decimal(0), subtotal: new Prisma.Decimal(gross),
            }],
          },
        },
      });
      await prisma.orderPayment.create({
        data: { orderId: order.id, shiftId: shift.id, paymentMethod: state.orderSeq % 3 === 0 ? "BANK_TRANSFER" : "CASH", amount: new Prisma.Decimal(gross), createdAt: at(day.day, 12) },
      });
      await ledger(-day.sold, day.balanceAfter, day.day, 12, "POS_SALE", order.id);
    }
    if (last >= 0) await prisma.inventoryBalance.updateMany({ where: { businessId, variantId, lotItemId: null }, data: { quantityOnHand: all[last].balanceAfter } });
  }
}

/**
 * The analysis of the early morning of `checkpoint`, as the nightly run would have made it: only the forecasts of the products,
 * with the correction their own earlier forecasts earned, stored as that night's official forecast. No alerts or suggestions.
 */
async function replay(businessId: string, checkpoint: string, seeded: Seeded[], state: { previous: ForecastAccuracy | null }) {
  const asOf = addDays(checkpoint, -1);
  const variantIds = seeded.map((item) => item.variantId);
  const settings = await loadInsightSettings(businessId);
  // The days the shop will close later were not declared yet on that day.
  const asKnown = { ...settings, forecast: { ...settings.forecast, closedRanges: [] } };
  await businessDataService.rebuildPosMetrics(businessId, windowStart(asOf), asOf);
  let snapshot = await buildSnapshot(businessId, checkpoint, { variantIds });
  const windows = await loadAccuracyWindows(businessId, variantIds, checkpoint);
  const corrections = correctionsOf(windows);
  const promotions = await loadPromotionContext(businessId, asOf);
  snapshot = await attachForecasts(snapshot, asKnown, { promotions, corrections });
  const accuracy = measureAccuracy(windows, corrections, checkpoint, state.previous);
  state.previous = accuracy;
  const startedAt = at(checkpoint, 2);
  const finishedAt = new Date(startedAt.getTime() + 60_000);
  const run = await prisma.aiInsightRun.create({
    data: {
      businessId, triggerType: "SCHEDULED", status: "SUCCEEDED", startedAt, finishedAt, dataAsOf: new Date(`${asOf}T00:00:00.000Z`),
      summary: { demoReplay: true, variantsAnalyzed: snapshot.variants.length, forecastStatus: "READY", forecastAccuracy: accuracy } as unknown as Prisma.InputJsonValue,
    },
  });
  const rows = snapshot.variants.filter((variant) => variant.forecast?.status === "OK").map((variant) => ({
    businessId, variantId: variant.variantId, runId: run.id, asOf: new Date(`${asOf}T00:00:00.000Z`), issuedAt: startedAt,
    result: variant.forecast as unknown as Prisma.InputJsonValue,
  }));
  await prisma.aiForecastHistory.createMany({ data: rows });
  const scaled = [...corrections.values()].filter((correction) => correction.reason === "APPLIED").length;
  console.log(`  ${checkpoint}: ${rows.length} dự báo đã lưu, ${scaled} sản phẩm được điều chỉnh, độ chính xác: ${accuracy.level}${accuracy.error === null ? "" : ` (sai số ${Math.round(accuracy.error * 100)}%)`}`);
}

async function report(businessId: string, today: string, seeded: Seeded[]) {
  const windows = await loadAccuracyWindows(businessId, seeded.map((item) => item.variantId), today);
  const corrections = correctionsOf(windows);
  console.log("\nSản phẩm | Kịch bản | Số tuần so sánh được | Tỷ lệ thực bán/dự báo gốc | Hệ số điều chỉnh nếu phân tích hôm nay");
  for (const item of seeded) {
    const list = windows.get(item.variantId) ?? [];
    const correction = corrections.get(item.variantId);
    const ratios = list.map((window) => (window.actual / window.rawPredicted).toFixed(2)).join(", ");
    console.log(`${item.product.code.padEnd(10)} | ${item.product.scenario.padEnd(10)} | ${String(list.length).padEnd(2)} | ${ratios.padEnd(22)} | ${correction ? `${correction.scale} (${correction.reason})` : "—"}`);
  }
}

async function main() {
  const businessId = process.argv[2];
  if (!businessId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(businessId)) {
    throw new Error("Truyền businessId UUID của cửa hàng demo làm tham số; không tự chọn cửa hàng.");
  }
  const flags = new Set(process.argv.slice(3));
  console.log("Cửa hàng:", businessId);
  if (flags.has("--cleanup-only")) {
    await cleanup(businessId);
    return;
  }
  if (!flags.has("--confirm-demo-reset")) throw new Error("Seed sẽ xóa dữ liệu DEMO-BT- cũ của cửa hàng; thêm --confirm-demo-reset để xác nhận.");

  const stress = flags.has("--stress");
  const today = await businessToday();
  const timeline = buildTimeline(today);
  const products = productsFor(stress);
  console.log(`Hôm nay ${today}; các mốc dự báo: ${timeline.checkpoints.join(", ")}; bộ ${stress ? "kịch bản lệch nhiều (stress)" : "chuẩn"}.`);
  await cleanup(businessId);
  const { shift, seeded } = await createCatalogue(businessId, timeline, products);
  const state = { orderSeq: 0 };
  const replayState: { previous: ForecastAccuracy | null } = { previous: null };

  console.log(`+ ${seeded.length} sản phẩm; lịch sử bán ${timeline.firstDay} đến ${addDays(timeline.checkpoints[0], -1)}.`);
  await seedDays(businessId, shift, seeded, timeline.firstDay, addDays(timeline.checkpoints[0], -1), state);
  for (let index = 0; index < timeline.checkpoints.length; index++) {
    await replay(businessId, timeline.checkpoints[index], seeded, replayState);
    const block = timeline.blocks[index];
    await seedDays(businessId, shift, seeded, block.from, block.to, state);
  }
  await businessDataService.rebuildPosMetrics(businessId, windowStart(addDays(today, -1)), addDays(today, -1));
  console.log(`+ ${state.orderSeq} đơn bán trong ${seeded.length} sản phẩm.`);
  for (const item of seeded) console.log(`  ${item.product.code}: ${SCENARIOS[item.product.scenario].label} → ${SCENARIOS[item.product.scenario].expect}`);
  await report(businessId, today, seeded);
  console.log("\nXong. Mở 'Cảnh báo và ưu tiên' rồi bấm 'Phân tích lại' để có phân tích hôm nay, sau đó xem 'Gợi ý nhập hàng' của các sản phẩm DEMO-BT-.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

/**
 * Bơm lịch sử bán hàng dài ngày cho MỘT sản phẩm đã có sẵn, để các màn hình AI
 * (cảnh báo tồn kho, dự báo, gợi ý nhập hàng, phân tích bán hàng, trợ lý) có dữ liệu demo.
 * Mô phỏng lợi nhuận cần dịch vụ dự báo v2; dữ liệu ở đây đã sẵn sàng cho màn hình đó.
 *
 * Script chỉ thay dữ liệu của đúng variant được chọn:
 * - đơn bán + thanh toán + ledger + tồn kho + metric POS
 * - nhà cung cấp / điều khoản nhập
 * - khuyến mãi quá khứ + tương lai
 * - insight / forecast / replenishment cũ của variant
 * Không đụng tới sản phẩm khác, trừ việc rebuild metric POS toàn cửa hàng
 * (hàm rebuild của backend luôn làm vậy và là idempotent).
 *
 * Cách chạy:
 *   npm run seed:product-ai -- --business <businessId> --template-code DEMO-AT01 --days 180 --final-stock 5
 * Thêm --skip-analysis để chỉ seed dữ liệu, không chạy phân tích AI.
 * Thêm --analyze-only để chỉ chạy lại phân tích AI trên dữ liệu đã seed.
 */
import dotenv from "dotenv";
dotenv.config();

import { Prisma } from "@prisma/client";

import { prisma } from "../src/shared/infrastructure/database/prisma.client";
import { buildDemoLedgerPlan } from "./ai-demo-ledger-plan";
import { businessDataService } from "../src/modules/business-data/business-data.service";
import { aiInsightsService } from "../src/modules/ai-insights/ai-insights.service";

const DAY = 86_400_000;
const PROMO_NAME_PREFIX = "[DEMO-AI-HIST]";
const LEDGER_NOTE = "AI_DEMO_HISTORY";

function supplierCodeFor(templateCode: string): string {
  return `DEMO-${templateCode.replace(/^DEMO-/, "")}-NCC`;
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

function businessDate(offsetFromToday: number): string {
  return new Date(Date.now() + 7 * 3_600_000 + offsetFromToday * DAY).toISOString().slice(0, 10);
}

/** 12:00 trưa giờ Việt Nam, cách hôm nay `daysAgo` ngày. */
function daysAgoDate(daysAgo: number): Date {
  const result = new Date(Date.now() + 7 * 3_600_000 - daysAgo * DAY);
  result.setUTCHours(5, 0, 0, 0);
  return result;
}

function atVietnam(date: string, hour: number): Date {
  return new Date(`${date}T${String(hour).padStart(2, "0")}:00:00+07:00`);
}

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Đường bán có chủ đích: 4 tháng đầu tăng dần, 1 tháng cao điểm, 2 tuần gần nhất
 * giảm mạnh để rule "doanh số giảm" bắt được. Cuối tuần bán cao hơn và có
 * nhiễu nhỏ để biểu đồ trông giống dữ liệu thật, nhưng vẫn tất định theo seed.
 */
function salesForDay(daysAgo: number): number {
  const date = new Date(Date.now() + 7 * 3_600_000 - daysAgo * DAY);
  const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
  let base: number;
  if (daysAgo > 120) base = 4.2;
  else if (daysAgo > 60) base = 6.4;
  else if (daysAgo > 30) base = 9.2;
  else if (daysAgo > 15) base = 12.2;
  else base = 5.4;
  const noise = (((daysAgo * 1103515245 + 12345) >>> 0) % 100) / 100;
  const quantity = Math.round(base * (weekend ? 1.22 : 1) + (noise - 0.5) * 1.6);
  return Math.max(1, quantity);
}

const PAST_PROMO_FROM = 46;
const PAST_PROMO_TO = 38;
const PAST_PROMO_RATE = 0.2;

function isPastPromoDay(daysAgo: number): boolean {
  return daysAgo >= PAST_PROMO_TO && daysAgo <= PAST_PROMO_FROM;
}

interface SaleDay {
  daysAgo: number;
  quantity: number;
  discountRate: number;
}

function buildSaleDays(days: number): SaleDay[] {
  return Array.from({ length: days }, (_, index) => {
    const daysAgo = index + 1;
    const base = salesForDay(daysAgo);
    const promo = isPastPromoDay(daysAgo);
    return {
      daysAgo,
      quantity: promo ? Math.max(1, Math.round(base * 1.6)) : base,
      discountRate: promo ? PAST_PROMO_RATE : 0,
    };
  });
}

async function main() {
  const businessIdArg = arg("--business");
  const templateCode = arg("--template-code") ?? "DEMO-AT01";
  const supplierCode = supplierCodeFor(templateCode);
  const variantSku = arg("--variant-sku");
  const days = Number(arg("--days") ?? 180);
  const finalStock = Number(arg("--final-stock") ?? 5);
  const skipAnalysis = hasFlag("--skip-analysis");
  const analyzeOnly = hasFlag("--analyze-only");

  if (!Number.isInteger(days) || days < 90 || days > 365) {
    throw new Error("--days phải là số nguyên từ 90 đến 365.");
  }
  if (!Number.isInteger(finalStock) || finalStock < 0) {
    throw new Error("--final-stock phải là số nguyên không âm.");
  }

  const templates = await prisma.productTemplate.findMany({
    where: {
      code: templateCode,
      ...(businessIdArg ? { businessId: businessIdArg } : {}),
    },
    include: {
      business: { select: { id: true, name: true } },
      productVariants: true,
    },
  });
  if (templates.length === 0) {
    throw new Error(`Không tìm thấy sản phẩm có mã ${templateCode}.`);
  }
  if (templates.length > 1) {
    throw new Error(`Có ${templates.length} sản phẩm cùng mã ${templateCode}; hãy truyền --business.`);
  }
  const template = templates[0];
  const variant = variantSku
    ? template.productVariants.find((item) => item.sku === variantSku)
    : template.productVariants[0];
  if (!variant) {
    throw new Error(`Không tìm thấy variant ${variantSku ?? "(đầu tiên)"} của ${template.name}.`);
  }

  const businessId = template.businessId;
  const businessName = template.business.name;
  console.log(`Cửa hàng: ${businessName} (${businessId})`);
  console.log(`Sản phẩm: ${template.name} / ${variant.sku}`);

  const [openShift, membership] = await Promise.all([
    prisma.cashShift.findFirst({
      where: { businessId, status: "OPEN" },
      select: { userId: true },
    }),
    prisma.businessMembership.findFirst({
      where: { businessId, status: "ACTIVE" },
      select: { userId: true },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  const userId = openShift?.userId ?? membership?.userId;
  if (!userId) throw new Error("Cửa hàng chưa có người dùng để gán ca bán hàng.");

  if (analyzeOnly) {
    const result = await aiInsightsService.run(businessId, "SCHEDULED", userId);
    console.log(
      JSON.stringify(
        {
          runId: result.runId,
          variantsAnalyzed: result.variantsAnalyzed,
          findings: result.findings,
          forecastStatus: result.forecastStatus,
          created: result.created,
          updated: result.updated,
          warnings: result.warnings,
        },
        null,
        2,
      ),
    );
    return;
  }

  // Chặn nếu sản phẩm đã dính chứng từ khác; tránh xoá nhầm dữ liệu thật.
  const [returnItems, purchaseItems, auditItems, scrapOrders, mixedOrders] = await Promise.all([
    prisma.customerReturnItem.count({ where: { variantId: variant.id } }),
    prisma.purchaseReceiptItem.count({ where: { variantId: variant.id } }),
    prisma.stockAuditItem.count({ where: { variantId: variant.id } }),
    prisma.scrapOrder.count({ where: { businessId, variantId: variant.id } }),
    prisma.orderItem.count({
      where: {
        variantId: { not: variant.id },
        order: { orderItems: { some: { variantId: variant.id } } },
      },
    }),
  ]);
  if (returnItems + purchaseItems + auditItems + scrapOrders > 0) {
    throw new Error("Sản phẩm đã có chứng từ trả hàng / nhập hàng / kiểm kê / xuất hủy; không tự động xoá.");
  }
  if (mixedOrders > 0) {
    throw new Error("Có đơn bán chứa cả sản phẩm này và sản phẩm khác; không tự động xoá.");
  }

  const oldOrderItems = await prisma.orderItem.findMany({
    where: { variantId: variant.id },
    select: { orderId: true },
  });
  const orderIds = [...new Set(oldOrderItems.map((item) => item.orderId))];

  console.log(`Dọn lịch sử cũ: ${orderIds.length} đơn, ledger, metric và insight của variant...`);
  await prisma.$transaction(
    async (tx) => {
      if (orderIds.length) {
        await tx.promotionRedemption.deleteMany({ where: { businessId, orderId: { in: orderIds } } });
        await tx.cashTransaction.deleteMany({
          where: { businessId, refDocType: "ORDER", refDocId: { in: orderIds } },
        });
        await tx.orderPayment.deleteMany({ where: { orderId: { in: orderIds } } });
        await tx.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
        await tx.order.deleteMany({ where: { id: { in: orderIds } } });
      }
      await tx.inventoryLedger.deleteMany({ where: { businessId, variantId: variant.id } });
      await tx.$executeRaw`
        DELETE FROM channel_daily_product_metrics
        WHERE business_id = ${businessId}::uuid AND variant_id = ${variant.id}::uuid
      `;
      await tx.aiInsight.deleteMany({ where: { businessId, variantId: variant.id } });
      await tx.aiReplenishmentItem.deleteMany({ where: { businessId, variantId: variant.id } });
      await tx.aiForecastHistory.deleteMany({ where: { businessId, variantId: variant.id } });
      await tx.aiForecast.deleteMany({ where: { businessId, variantId: variant.id } });
      await tx.aiAlertHide.deleteMany({ where: { businessId, variantId: variant.id } });
      await tx.supplierProduct.deleteMany({
        where: { businessId, variantId: variant.id, supplier: { supplierCode: supplierCode } },
      });
      await tx.promotion.deleteMany({
        where: { businessId, name: { startsWith: PROMO_NAME_PREFIX } },
      });
      await tx.cashShift.deleteMany({
        where: {
          businessId,
          shiftNotes: `${LEDGER_NOTE}:${templateCode}`,
          orders: { none: {} },
          orderPayments: { none: {} },
          cashTransactions: { none: {} },
        },
      });
    },
    { timeout: 60_000 },
  );

  // Đưa ngày tạo về quá khứ để ageDays đủ lớn cho mọi rule.
  await prisma.productTemplate.update({
    where: { id: template.id },
    data: { createdAt: daysAgoDate(days + 10), updatedAt: new Date() },
  });
  await prisma.productVariant.update({
    where: { id: variant.id },
    data: {
      createdAt: daysAgoDate(days + 9),
      leadTimeDays: 7,
      reviewPeriodDays: 7,
      safetyStockQty: 4,
      minOrderQty: 1,
      packSize: 1,
    },
  });

  const supplier = await prisma.supplier.upsert({
    where: { businessId_supplierCode: { businessId, supplierCode: supplierCode } },
    create: {
      businessId,
      name: "Xưởng may An Phát (demo AI)",
      supplierCode: supplierCode,
      isActive: true,
      debtAmount: new Prisma.Decimal(0),
    },
    update: {
      name: "Xưởng may An Phát (demo AI)",
      isActive: true,
    },
  });
  await prisma.supplierProduct.create({
    data: {
      businessId,
      supplierId: supplier.id,
      variantId: variant.id,
      supplierSku: variant.sku,
      supplierProductName: template.name,
      supplyPrice: variant.costPrice,
      purchaseUnit: template.unitOfMeasure,
      unitsPerPurchase: 1,
      purchasePrice: variant.costPrice,
      minOrderQty: 6,
      orderMultiple: 6,
      leadTimeDays: 5,
      isPreferred: true,
      isActive: true,
    },
  });

  const pastPromo = await prisma.promotion.create({
    data: {
      businessId,
      name: `${PROMO_NAME_PREFIX} Sale cuối năm - Áo thun giảm 20% (đã kết thúc)`,
      discountType: "PERCENTAGE",
      discountValue: new Prisma.Decimal(20),
      scope: "PRODUCT",
      startsAt: atVietnam(businessDate(-PAST_PROMO_FROM), 0),
      endsAt: atVietnam(businessDate(-PAST_PROMO_TO + 1), 0),
      status: "ACTIVE",
      createdBy: userId,
      targets: { create: [{ targetType: "PRODUCT", productTemplateId: template.id }] },
    },
  });
  await prisma.promotion.create({
    data: {
      businessId,
      name: `${PROMO_NAME_PREFIX} Ưu đãi tháng 12 - Áo thun giảm 15%`,
      discountType: "PERCENTAGE",
      discountValue: new Prisma.Decimal(15),
      scope: "PRODUCT",
      startsAt: atVietnam(businessDate(1), 0),
      endsAt: atVietnam(businessDate(8), 0),
      status: "ACTIVE",
      createdBy: userId,
      targets: { create: [{ targetType: "PRODUCT", productTemplateId: template.id }] },
    },
  });

  const saleDays = buildSaleDays(days);
  const ledgerPlan = buildDemoLedgerPlan(
    [{ lotItemId: null, quantityOnHand: finalStock }],
    saleDays.map((sale) => ({ daysAgo: sale.daysAgo, quantity: sale.quantity })),
    days + 1,
  );
  const saleLedgerByDay = new Map(
    ledgerPlan
      .filter((entry) => entry.transactionType === "POS_SALE")
      .map((entry) => [entry.daysAgo, entry] as const),
  );

  // Mỗi tháng một ca đã đóng để báo cáo ca/cuối ngày trông tự nhiên, không dùng
  // một ca kéo dài 6 tháng. Ca hôm nay (đang mở) không bị đụng tới.
  const shiftByMonth = new Map<string, { id: string }>();
  const firstSaleDate = daysAgoDate(days);
  const lastSaleDate = daysAgoDate(1);
  const firstYear = firstSaleDate.getUTCFullYear();
  const firstMonthIndex = firstSaleDate.getUTCMonth();
  const lastYear = lastSaleDate.getUTCFullYear();
  const lastMonthIndex = lastSaleDate.getUTCMonth();
  const monthCount = (lastYear - firstYear) * 12 + (lastMonthIndex - firstMonthIndex);
  for (let offset = 0; offset <= monthCount; offset++) {
    const year = firstYear + Math.floor((firstMonthIndex + offset) / 12);
    const monthIndex = (firstMonthIndex + offset) % 12;
    const monthStart = new Date(Date.UTC(year, monthIndex, 1, 0, 0, 0) - 7 * 3_600_000);
    const nextMonthStart = new Date(Date.UTC(year, monthIndex + 1, 1, 0, 0, 0) - 7 * 3_600_000);
    const isCurrentMonth = year === lastYear && monthIndex === lastMonthIndex;
    const shift = await prisma.cashShift.create({
      data: {
        businessId,
        userId,
        openedAt: monthStart,
        closedAt: isCurrentMonth ? new Date() : nextMonthStart,
        shiftNotes: `${LEDGER_NOTE}:${templateCode}`,
        openingCash: new Prisma.Decimal(0),
        status: "CLOSED",
      },
    });
    shiftByMonth.set(`${year}-${String(monthIndex + 1).padStart(2, "0")}`, shift);
  }

  for (const entry of ledgerPlan.filter((item) => item.transactionType === "OPENING_STOCK")) {
    await prisma.inventoryLedger.create({
      data: {
        businessId,
        variantId: variant.id,
        lotItemId: entry.lotItemId,
        transactionType: entry.transactionType,
        quantityChanged: entry.quantityChanged,
        balanceAfter: entry.balanceAfter,
        unitCost: variant.costPrice,
        totalCostValue: variant.costPrice.mul(entry.quantityChanged),
        referenceDocType: "DEMO_AI_OPENING",
        referenceDocId: variant.id,
        createdBy: userId,
        createdAt: daysAgoDate(entry.daysAgo),
      },
    });
  }

  const price = variant.basePrice;
  const cost = variant.costPrice;
  let orderSeq = 0;
  let totalUnits = 0;

  for (let index = saleDays.length - 1; index >= 0; index--) {
    const sale = saleDays[index];
    const ledgerEntry = saleLedgerByDay.get(sale.daysAgo);
    if (!ledgerEntry || ledgerEntry.quantityChanged !== -sale.quantity) {
      throw new Error(`Ledger không khớp doanh số ngày cách đây ${sale.daysAgo} ngày.`);
    }

    const gross = price.mul(sale.quantity);
    const discount = new Prisma.Decimal(Math.round(Number(gross) * sale.discountRate));
    const net = gross.minus(discount);
    const cogs = cost.mul(sale.quantity);
    const createdAt = daysAgoDate(sale.daysAgo);
    const saleShift = shiftByMonth.get(monthKey(createdAt));
    if (!saleShift) {
      throw new Error(`Không tìm thấy ca bán cho ngày cách đây ${sale.daysAgo} ngày.`);
    }

    const order = await prisma.order.create({
      data: {
        businessId,
        shiftId: saleShift.id,
        cashierId: userId,
        orderCode: `DEMO-HIST-${String(++orderSeq).padStart(5, "0")}`,
        status: "COMPLETED",
        totalGrossAmount: gross,
        discountAmount: discount,
        totalNetAmount: net,
        totalCogsAmount: cogs,
        grossProfit: net.minus(cogs),
        promotionId: sale.discountRate > 0 ? pastPromo.id : null,
        createdAt,
        orderItems: {
          create: [
            {
              variantId: variant.id,
              quantity: sale.quantity,
              unitPrice: price,
              unitCost: cost,
              discountAmount: discount,
              subtotal: gross,
              promotionId: sale.discountRate > 0 ? pastPromo.id : null,
            },
          ],
        },
      },
    });

    await prisma.orderPayment.create({
      data: {
        orderId: order.id,
        shiftId: saleShift.id,
        paymentMethod: sale.daysAgo % 3 === 0 ? "BANK_TRANSFER" : "CASH",
        amount: net,
        createdAt,
      },
    });
    await prisma.inventoryLedger.create({
      data: {
        businessId,
        variantId: variant.id,
        lotItemId: ledgerEntry.lotItemId,
        transactionType: "POS_SALE",
        quantityChanged: ledgerEntry.quantityChanged,
        balanceAfter: ledgerEntry.balanceAfter,
        unitCost: cost,
        totalCostValue: cogs.negated(),
        referenceDocType: "ORDER",
        referenceDocId: order.id,
        createdBy: userId,
        createdAt,
      },
    });
    if (sale.discountRate > 0) {
      await prisma.promotionRedemption.create({
        data: {
          businessId,
          promotionId: pastPromo.id,
          orderId: order.id,
          discountAmount: discount,
          redeemedAt: createdAt,
        },
      });
    }
    totalUnits += sale.quantity;
  }

  const balance = await prisma.inventoryBalance.findFirst({
    where: { businessId, variantId: variant.id, lotItemId: null },
    select: { id: true },
  });
  if (balance) {
    await prisma.inventoryBalance.update({
      where: { id: balance.id },
      data: { quantityOnHand: finalStock, damagedQuantity: 0, outOfStockSince: null },
    });
  } else {
    await prisma.inventoryBalance.create({
      data: { businessId, variantId: variant.id, quantityOnHand: finalStock },
    });
  }

  console.log(
    `Đã tạo ${orderSeq} đơn / ${totalUnits} sản phẩm trong ${days} ngày; tồn cuối ${finalStock}.`,
  );

  const from = businessDate(-days);
  const to = businessDate(-1);
  console.log(`Rebuild metric POS ${from} → ${to}...`);
  await businessDataService.rebuildPosMetrics(businessId, from, to);

  if (skipAnalysis) {
    console.log("Bỏ qua phân tích AI theo --skip-analysis.");
  } else {
    console.log("Chạy phân tích AI...");
    try {
      const result = await aiInsightsService.run(businessId, "SCHEDULED", userId);
      console.log(
        JSON.stringify(
          {
            runId: result.runId,
            variantsAnalyzed: result.variantsAnalyzed,
            findings: result.findings,
            forecastStatus: result.forecastStatus,
            created: result.created,
            updated: result.updated,
            warnings: result.warnings,
          },
          null,
          2,
        ),
      );
    } catch (error) {
      console.warn(
        "Phân tích AI lỗi (dữ liệu bán vẫn đã được seed):",
        error instanceof Error ? error.message : error,
      );
    }
  }

  console.log("Xong.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

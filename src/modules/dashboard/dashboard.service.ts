import { Prisma } from "@prisma/client";

import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { activeHides } from "../ai-insights/alert-hides";
import { countOpenInsights } from "../ai-insights/insight-live";
import { businessToday } from "../ai-insights/snapshot/build-snapshot";

export class DashboardService {
  async getOwnerMetrics(businessId: string, period = "30d") {
    const now = new Date();
    let startDate: Date | undefined;
    if (period === "today") {
      startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    } else if (period === "this_week" || period === "7d") {
      const day = now.getDay() || 7;
      startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day + 1);
    } else if (period === "this_month" || period === "30d") {
      startDate = new Date(now.getFullYear(), now.getMonth(), 1);
    } else if (period === "this_quarter" || period === "quarter") {
      const quarterMonth = Math.floor(now.getMonth() / 3) * 3;
      startDate = new Date(now.getFullYear(), quarterMonth, 1);
    } else if (period === "this_year" || period === "year") {
      startDate = new Date(now.getFullYear(), 0, 1);
    } else if (period === "season") {
      startDate = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    }

    const orderWhere: Prisma.OrderWhereInput = {
      businessId,
      status: "COMPLETED",
      ...(startDate ? { createdAt: { gte: startDate } } : {}),
    };

    // Orders and financial aggregates
    const ordersAgg = await prisma.order.aggregate({
      where: orderWhere,
      _sum: {
        totalNetAmount: true,
        totalCogsAmount: true,
        grossProfit: true,
      },
      _count: {
        id: true,
      },
    });

    const netRevenue = Number(ordersAgg._sum.totalNetAmount ?? 0);
    const totalCogs = Number(ordersAgg._sum.totalCogsAmount ?? 0);
    const grossProfit = Number(ordersAgg._sum.grossProfit ?? 0);
    const orderCount = ordersAgg._count.id;
    const aov = orderCount > 0 ? Math.round(netRevenue / orderCount) : 0;

    // Operating expenses from cash transactions (OUT) in period
    const expenseWhere: Prisma.CashTransactionWhereInput = {
      businessId,
      transactionType: "OUT",
      ...(startDate ? { createdAt: { gte: startDate } } : {}),
    };
    const expenseAgg = await prisma.cashTransaction.aggregate({
      where: expenseWhere,
      _sum: { amount: true },
    });
    const operatingExpenses = Number(expenseAgg._sum.amount ?? 0);
    const estNetProfit = grossProfit - operatingExpenses;

    // Cash at hand in open shift
    const openShift = await prisma.cashShift.findFirst({
      where: { businessId, status: "OPEN" },
      include: {
        user: { select: { fullName: true } },
        cashTransactions: { select: { transactionType: true, amount: true } },
        orderPayments: { where: { paymentMethod: "CASH" }, select: { amount: true } },
      },
    });

    let currentCashInDrawer = 0;
    if (openShift) {
      const openingCash = Number(openShift.openingCash ?? 0);
      const cashPayments = (openShift.orderPayments ?? []).reduce(
        (acc, p) => acc + Number(p.amount ?? 0),
        0,
      );
      const cashIn = (openShift.cashTransactions ?? [])
        .filter((t) => t.transactionType === "IN")
        .reduce((acc, t) => acc + Number(t.amount ?? 0), 0);
      const cashOut = (openShift.cashTransactions ?? [])
        .filter((t) => t.transactionType === "OUT")
        .reduce((acc, t) => acc + Number(t.amount ?? 0), 0);
      currentCashInDrawer = openingCash + cashPayments + cashIn - cashOut;
    }

    // Total supplier debt
    const supplierAgg = await prisma.supplier.aggregate({
      where: { businessId, isActive: true },
      _sum: { debtAmount: true },
    });
    const totalSupplierDebt = Number(supplierAgg._sum.debtAmount ?? 0);

    // Total active variants
    const totalVariants = await prisma.productVariant.count({
      where: { businessId, isActive: true },
    });

    // Low stock count: variants where current total quantityOnHand <= safetyStockQty
    const variants = await prisma.productVariant.findMany({
      where: { businessId, isActive: true },
      select: {
        id: true,
        safetyStockQty: true,
        inventoryBalances: { select: { quantityOnHand: true } },
      },
    });
    const lowStockCount = variants.filter((v) => {
      const totalOnHand = (v.inventoryBalances ?? []).reduce(
        (acc, b) => acc + (b.quantityOnHand ?? 0),
        0,
      );
      return totalOnHand <= (v.safetyStockQty ?? 0);
    }).length;

    // Lots expiring / expired
    const nowTime = new Date();
    const thirtyDaysLater = new Date(nowTime.getTime() + 30 * 24 * 60 * 60 * 1000);
    const nearExpiryLotsCount = await prisma.productLotItem.count({
      where: {
        businessId,
        expirationDate: { gte: nowTime, lte: thirtyDaysLater },
        status: { in: ["HEALTHY", "WARNING"] },
      },
    });
    const expiredLotsCount = await prisma.productLotItem.count({
      where: {
        businessId,
        expirationDate: { lt: nowTime },
      },
    });

    // Pending approvals count
    const [pendingAuditsCount, pendingScrapCount, pendingIncomingPOCount] = await Promise.all([
      prisma.stockAudit.count({
        where: { businessId, status: { in: ["IN_PROGRESS", "PENDING_APPROVAL"] } },
      }),
      prisma.scrapOrder.count({
        where: { businessId, status: "PENDING" },
      }),
      prisma.purchaseOrder.count({
        where: { businessId, status: { in: ["ORDERED", "PARTIALLY_RECEIVED"] } },
      }),
    ]);

    // Top selling variants
    const topOrderItems = await prisma.orderItem.groupBy({
      by: ["variantId"],
      where: {
        order: orderWhere,
      },
      _sum: {
        quantity: true,
        subtotal: true,
      },
      orderBy: {
        _sum: {
          quantity: "desc",
        },
      },
      take: 5,
    });

    const topVariantIds = topOrderItems.map((item) => item.variantId);
    const variantDetails = await prisma.productVariant.findMany({
      where: { id: { in: topVariantIds } },
      include: { template: { select: { name: true } } },
    });
    const variantMap = new Map(variantDetails.map((v) => [v.id, v]));

    const topProducts = topOrderItems.map((item) => {
      const v = variantMap.get(item.variantId);
      return {
        variantId: item.variantId,
        sku: v?.sku ?? "Unknown",
        name: v?.template?.name ?? v?.sku ?? "Sản phẩm",
        unitsSold: item._sum.quantity ?? 0,
        salesAmount: Number(item._sum.subtotal ?? 0),
      };
    });

    // Open AI Insights count
    // Alerts the owner has hidden for a while do not count as open findings, nor do stock-risk alerts that stock or
    // orders on the way already cover.
    const openAiInsightsCount = await countOpenInsights(businessId, await activeHides(prisma, businessId, await businessToday()));

    return {
      financials: {
        netRevenue,
        totalCogs,
        grossProfit,
        operatingExpenses,
        estNetProfit,
        orderCount,
        aov,
        totalSupplierDebt,
        currentCashInDrawer,
        hasOpenShift: Boolean(openShift),
      },
      inventory: {
        totalVariants,
        lowStockCount,
        nearExpiryLotsCount,
        expiredLotsCount,
      },
      pendingApprovals: {
        pendingAuditsCount,
        pendingScrapCount,
        pendingIncomingPOCount,
      },
      aiInsights: {
        openInsightsCount: openAiInsightsCount,
      },
      topProducts,
    };
  }

  async getStaffMetrics(businessId: string, userId: string) {
    // 1. Current Shift Info
    const openShift = await prisma.cashShift.findFirst({
      where: { businessId, status: "OPEN" },
      include: {
        user: { select: { id: true, fullName: true } },
      },
    });

    const shiftInfo = openShift
      ? {
          isOpen: true,
          shiftId: openShift.id,
          cashierName: openShift.user?.fullName ?? "Nhân viên",
          isMyShift: openShift.userId === userId,
          openedAt: openShift.openedAt ? openShift.openedAt.toISOString() : null,
          openingCash: Number(openShift.openingCash ?? 0),
        }
      : {
          isOpen: false,
          shiftId: null,
          cashierName: null,
          isMyShift: false,
          openedAt: null,
          openingCash: 0,
        };

    // 2. Personal stats today (non-sensitive)
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const myOrdersCount = await prisma.order.count({
      where: {
        businessId,
        cashierId: userId,
        status: "COMPLETED",
        createdAt: { gte: todayStart },
      },
    });

    const myItemsAgg = await prisma.orderItem.aggregate({
      where: {
        order: {
          businessId,
          cashierId: userId,
          status: "COMPLETED",
          createdAt: { gte: todayStart },
        },
      },
      _sum: { quantity: true },
    });
    const myUnitsSold = myItemsAgg._sum.quantity ?? 0;

    // 3. Operational Tasks
    const incomingPOs = await prisma.purchaseOrder.findMany({
      where: {
        businessId,
        status: { in: ["ORDERED", "PARTIALLY_RECEIVED"] },
      },
      select: {
        id: true,
        poCode: true,
        expectedDeliveryDate: true,
        status: true,
        supplier: { select: { name: true } },
      },
      orderBy: { orderDate: "desc" },
      take: 5,
    });

    const activeAudits = await prisma.stockAudit.findMany({
      where: {
        businessId,
        status: "IN_PROGRESS",
      },
      select: {
        id: true,
        auditCode: true,
        scopeType: true,
        countStartAt: true,
      },
      orderBy: { countStartAt: "desc" },
      take: 5,
    });

    // 4. Counter Alerts - Handle null templates and balances safely
    const lowStockVariants = await prisma.productVariant.findMany({
      where: { businessId, isActive: true },
      select: {
        id: true,
        sku: true,
        safetyStockQty: true,
        template: { select: { name: true } },
        inventoryBalances: { select: { quantityOnHand: true } },
      },
      take: 30,
    });

    const urgentLowStock = lowStockVariants
      .map((v) => {
        const balances = v.inventoryBalances ?? [];
        const onHand = balances.reduce((acc, b) => acc + (b.quantityOnHand ?? 0), 0);
        return {
          variantId: v.id,
          sku: v.sku,
          name: v.template?.name ?? v.sku ?? "Sản phẩm",
          quantityOnHand: onHand,
          safetyStockQty: v.safetyStockQty ?? 0,
        };
      })
      .filter((v) => v.quantityOnHand <= v.safetyStockQty)
      .slice(0, 5);

    // FEFO Priority Lots - Handle null templates and lot records safely
    const nowTime = new Date();
    const priorityLots = await prisma.productLotItem.findMany({
      where: {
        businessId,
        expirationDate: { gte: nowTime },
        status: { in: ["HEALTHY", "WARNING"] },
      },
      select: {
        id: true,
        expirationDate: true,
        lot: { select: { lotNumber: true } },
        variant: {
          select: {
            sku: true,
            template: { select: { name: true } },
          },
        },
      },
      orderBy: { expirationDate: "asc" },
      take: 5,
    });

    // 5. Active Promotions
    const activePromotions = await prisma.promotion.findMany({
      where: {
        businessId,
        status: "ACTIVE",
        startsAt: { lte: nowTime },
        endsAt: { gte: nowTime },
      },
      select: {
        id: true,
        name: true,
        discountType: true,
        discountValue: true,
        minOrderAmount: true,
        scope: true,
      },
      orderBy: { priority: "desc" },
      take: 5,
    });

    return {
      shift: shiftInfo,
      personalStats: {
        myOrdersCount,
        myUnitsSold,
      },
      operationalTasks: {
        incomingPOs: incomingPOs.map((po) => ({
          id: po.id,
          poCode: po.poCode,
          supplierName: po.supplier?.name ?? "Nhà cung cấp",
          expectedDeliveryDate: po.expectedDeliveryDate ? po.expectedDeliveryDate.toISOString() : null,
          status: po.status,
        })),
        activeAudits: activeAudits.map((a) => ({
          id: a.id,
          auditCode: a.auditCode,
          scopeType: a.scopeType,
          countStartAt: a.countStartAt ? a.countStartAt.toISOString() : "",
        })),
      },
      counterAlerts: {
        urgentLowStock,
        priorityLots: priorityLots.map((l) => ({
          lotItemId: l.id,
          lotNumber: l.lot?.lotNumber ?? "Lô hàng",
          sku: l.variant?.sku ?? "N/A",
          productName: l.variant?.template?.name ?? l.variant?.sku ?? "Sản phẩm",
          expirationDate: l.expirationDate ? l.expirationDate.toISOString() : "",
        })),
      },
      activePromotions: activePromotions.map((p) => ({
        id: p.id,
        name: p.name,
        discountType: p.discountType,
        discountValue: Number(p.discountValue ?? 0),
        minOrderAmount: p.minOrderAmount ? Number(p.minOrderAmount) : null,
        scope: p.scope,
      })),
    };
  }
}

export const dashboardService = new DashboardService();

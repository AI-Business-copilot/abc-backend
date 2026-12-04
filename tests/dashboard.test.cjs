require('ts-node/register/transpile-only');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const prismaPath = require.resolve('../src/shared/infrastructure/database/prisma.client');

// Mock data structures
const mockOrder = {
  aggregate: async () => ({
    _sum: {
      totalNetAmount: 15000000,
      totalCogsAmount: 9000000,
      grossProfit: 6000000,
    },
    _count: { id: 30 },
  }),
  count: async () => 5,
};

const mockCashTransaction = {
  aggregate: async () => ({
    _sum: { amount: 1200000 },
  }),
};

const mockCashShift = {
  findFirst: async () => ({
    id: 'shift-1',
    businessId: 'biz-1',
    userId: 'user-staff',
    openedAt: new Date('2026-11-18T08:00:00Z'),
    openingCash: 500000,
    user: { id: 'user-staff', fullName: 'Nguyen Van A' },
    cashTransactions: [
      { transactionType: 'IN', amount: 100000 },
      { transactionType: 'OUT', amount: 50000 },
    ],
    orderPayments: [{ amount: 450000 }],
  }),
};

const mockSupplier = {
  aggregate: async () => ({
    _sum: { debtAmount: 25000000 },
  }),
};

const mockProductVariant = {
  count: async () => 40,
  findMany: async () => [
    {
      id: 'var-1',
      sku: 'AO-THUN-DEN',
      safetyStockQty: 10,
      template: { name: 'Áo thun cotton' },
      inventoryBalances: [{ quantityOnHand: 5 }],
    },
    {
      id: 'var-2',
      sku: 'SON-LIPSTICK-01',
      safetyStockQty: 5,
      template: { name: 'Son dưỡng' },
      inventoryBalances: [{ quantityOnHand: 20 }],
    },
  ],
};

const mockProductLotItem = {
  count: async ({ where }) => {
    if (where?.status?.in) return 3; // nearExpiry
    if (where?.expirationDate?.lt) return 1; // expired
    return 0;
  },
  findMany: async () => [
    {
      id: 'lot-1',
      expirationDate: new Date('2026-12-01'),
      lot: { lotNumber: 'LOT202611' },
      variant: {
        sku: 'SON-LIPSTICK-01',
        template: { name: 'Son dưỡng môi' },
      },
    },
  ],
};

const mockStockAudit = {
  count: async () => 2,
  findMany: async () => [
    {
      id: 'audit-1',
      auditCode: 'AUD-001',
      scopeType: 'FULL_STORE',
      countStartAt: new Date('2026-11-18T07:00:00Z'),
    },
  ],
};

const mockScrapOrder = {
  count: async () => 1,
};

const mockPurchaseOrder = {
  count: async () => 4,
  findMany: async () => [
    {
      id: 'po-1',
      poCode: 'PO-2026-001',
      expectedDeliveryDate: new Date('2026-11-20'),
      status: 'ORDERED',
      supplier: { name: 'NCC May Mặc Hà Nội' },
    },
  ],
};

const mockOrderItem = {
  groupBy: async () => [
    { variantId: 'var-1', _sum: { quantity: 15, subtotal: 3000000 } },
  ],
  aggregate: async () => ({
    _sum: { quantity: 8 },
  }),
};

const mockAiInsight = {
  count: async () => 3,
  findMany: async () => [],
};

const mockPromotion = {
  findMany: async () => [
    {
      id: 'promo-1',
      name: 'Khuyến mãi mùa lễ',
      discountType: 'PERCENTAGE',
      discountValue: 10,
      minOrderAmount: 200000,
      scope: 'ALL',
    },
  ],
};

require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: {
    prisma: {
      $queryRaw: async () => [{ today: '2026-12-03' }],
      aiAlertHide: { findMany: async () => [] },
      order: mockOrder,
      cashTransaction: mockCashTransaction,
      cashShift: mockCashShift,
      supplier: mockSupplier,
      productVariant: mockProductVariant,
      productLotItem: mockProductLotItem,
      stockAudit: mockStockAudit,
      scrapOrder: mockScrapOrder,
      purchaseOrder: mockPurchaseOrder,
      orderItem: mockOrderItem,
      aiInsight: mockAiInsight,
      promotion: mockPromotion,
    },
  },
};

const { DashboardService } = require('../src/modules/dashboard/dashboard.service');

test('DashboardService: Owner metrics calculate correctly', async () => {
  const service = new DashboardService();
  const metrics = await service.getOwnerMetrics('biz-1', '30d');

  // Financials validation
  assert.equal(metrics.financials.netRevenue, 15000000);
  assert.equal(metrics.financials.totalCogs, 9000000);
  assert.equal(metrics.financials.grossProfit, 6000000);
  assert.equal(metrics.financials.operatingExpenses, 1200000);
  assert.equal(metrics.financials.estNetProfit, 4800000); // 6000000 - 1200000
  assert.equal(metrics.financials.orderCount, 30);
  assert.equal(metrics.financials.aov, 500000); // 15000000 / 30
  assert.equal(metrics.financials.totalSupplierDebt, 25000000);
  assert.equal(metrics.financials.currentCashInDrawer, 1000000); // 500000 + 450000 + 100000 - 50000
  assert.equal(metrics.financials.hasOpenShift, true);

  // Inventory & Alerts
  assert.equal(metrics.inventory.totalVariants, 40);
  assert.equal(metrics.inventory.lowStockCount, 1); // var-1 has 5 <= safety 10
  assert.equal(metrics.inventory.nearExpiryLotsCount, 3);
  assert.equal(metrics.inventory.expiredLotsCount, 1);

  // Pending Approvals
  assert.equal(metrics.pendingApprovals.pendingAuditsCount, 2);
  assert.equal(metrics.pendingApprovals.pendingScrapCount, 1);
  assert.equal(metrics.pendingApprovals.pendingIncomingPOCount, 4);

  // Top products
  assert.equal(metrics.topProducts.length, 1);
  assert.equal(metrics.topProducts[0].unitsSold, 15);
  assert.equal(metrics.topProducts[0].salesAmount, 3000000);
});

test('DashboardService: Staff metrics isolate sensitive financial data and provide operational info', async () => {
  const service = new DashboardService();
  const metrics = await service.getStaffMetrics('biz-1', 'user-staff');

  // Verify NO sensitive financial fields leaked
  assert.equal(metrics.financials, undefined);
  assert.equal(metrics.grossProfit, undefined);
  assert.equal(metrics.netRevenue, undefined);
  assert.equal(metrics.cogs, undefined);

  // Operational info present
  assert.equal(metrics.shift.isOpen, true);
  assert.equal(metrics.shift.shiftId, 'shift-1');
  assert.equal(metrics.shift.cashierName, 'Nguyen Van A');
  assert.equal(metrics.shift.isMyShift, true);
  assert.equal(metrics.shift.openingCash, 500000);

  // Personal performance
  assert.equal(metrics.personalStats.myOrdersCount, 5);
  assert.equal(metrics.personalStats.myUnitsSold, 8);

  // Operational Tasks
  assert.equal(metrics.operationalTasks.incomingPOs.length, 1);
  assert.equal(metrics.operationalTasks.incomingPOs[0].poCode, 'PO-2026-001');
  assert.equal(metrics.operationalTasks.activeAudits.length, 1);
  assert.equal(metrics.operationalTasks.activeAudits[0].auditCode, 'AUD-001');

  // Counter alerts
  assert.equal(metrics.counterAlerts.urgentLowStock.length, 1);
  assert.equal(metrics.counterAlerts.urgentLowStock[0].sku, 'AO-THUN-DEN');
  assert.equal(metrics.counterAlerts.priorityLots.length, 1);
  assert.equal(metrics.counterAlerts.priorityLots[0].lotNumber, 'LOT202611');

  // Active promotions
  assert.equal(metrics.activePromotions.length, 1);
  assert.equal(metrics.activePromotions[0].name, 'Khuyến mãi mùa lễ');
  assert.equal(metrics.activePromotions[0].discountValue, 10);
});

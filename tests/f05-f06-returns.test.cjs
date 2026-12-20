require("ts-node/register/transpile-only");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Prisma } = require("@prisma/client");

const dbPath = require.resolve("../src/shared/infrastructure/database/prisma.client");
let prismaMock = {};
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    get prisma() {
      return prismaMock;
    },
  },
};

const {
  CustomerReturnsService,
  allocateOrderLineDongTotals,
  refundVndForOrderItem,
} = require("../src/modules/customer-returns/customer-returns.service");
const { requirePermission } = require("../src/shared/auth/require-permission.middleware");
const { SalesService } = require("../src/modules/sales/sales.service");
const { VendorReturnsService, quarantineAfterReturn, returnedUnitCost } = require("../src/modules/vendor-returns/vendor-returns.service");

test("a return slip stores what the units cost: the lot's receipt cost, else the SKU's cost", async () => {
  let asked;
  const tx = { purchaseReceiptItem: { findFirst: async (query) => { asked = query; return query.where.lotItemId === "li-1" ? { actualCost: new Prisma.Decimal("58000") } : null; } } };
  assert.equal(await returnedUnitCost(tx, "biz-1", "li-1", new Prisma.Decimal("60000")), 58000);
  assert.deepEqual(asked.where, { lotItemId: "li-1", receipt: { businessId: "biz-1", status: "RECEIVED" } });
  assert.equal(await returnedUnitCost(tx, "biz-1", "li-2", new Prisma.Decimal("60000")), 60000, "a lot no receipt holds");
  assert.equal(await returnedUnitCost(tx, "biz-1", null, null), 0);
});

test("a return takes near-expiry quarantined units first, then the shelf, and the defective units last", () => {
  // 20 in stock: 10 quarantined, 4 of them defective, 10 on the shelf.
  const lot = { stockBefore: 20, quarantined: 10, defective: 4 };
  assert.deepEqual(quarantineAfterReturn({ ...lot, units: 5 }), { quarantined: 5, defective: 4 });
  assert.deepEqual(quarantineAfterReturn({ ...lot, units: 12 }), { quarantined: 4, defective: 4 }, "6 near-expiry + 6 from the shelf");
  assert.deepEqual(quarantineAfterReturn({ ...lot, units: 16 }), { quarantined: 4, defective: 4 }, "the defective units stay while anything else is left");
  assert.deepEqual(quarantineAfterReturn({ ...lot, units: 18 }), { quarantined: 2, defective: 2 });
  assert.deepEqual(quarantineAfterReturn({ ...lot, units: 25 }), { quarantined: 0, defective: 0 });
});

test("CustomerReturnsService lookupOrder batches returned qty via groupBy and searchOrdersForReturn filters by phone/code", async () => {
  let groupByCalled = 0;
  let searchWhere = null;

  prismaMock = {
    order: {
      findMany: async ({ where }) => {
        searchWhere = where;
        return [
          {
            id: "ord-1",
            orderCode: "POS-1001",
            createdAt: new Date("2026-11-30T10:00:00Z"),
            totalNetAmount: new Prisma.Decimal("200000"),
            customer: { id: "cust-1", name: "Lan", phone: "0901234567" },
            _count: { orderItems: 2 },
            orderItems: [],
            orderPayments: [],
            cashier: { id: "u-1", fullName: "Staff" },
          },
        ];
      },
      findFirst: async () => ({
        id: "ord-1",
        orderCode: "POS-1001",
        status: "COMPLETED",
        createdAt: new Date("2026-11-30T10:00:00Z"),
        totalGrossAmount: new Prisma.Decimal("200000"),
        discountAmount: new Prisma.Decimal("0"),
        totalNetAmount: new Prisma.Decimal("200000"),
        totalCogsAmount: new Prisma.Decimal("100000"),
        grossProfit: new Prisma.Decimal("100000"),
        shiftId: "shift-1",
        customer: { id: "cust-1", name: "Lan", phone: "0901234567" },
        cashier: { id: "u-1", fullName: "Staff", email: "s@test.vn" },
        orderPayments: [],
        orderItems: [
          {
            id: "oi-1",
            orderId: "ord-1",
            variantId: "v-1",
            lotItemId: null,
            quantity: 3,
            unitPrice: new Prisma.Decimal("50000"),
            unitCost: new Prisma.Decimal("25000"),
            discountAmount: new Prisma.Decimal("0"),
            subtotal: new Prisma.Decimal("150000"),
            variant: {
              id: "v-1",
              sku: "SKU-1",
              barcode: null,
              isLockedForAudit: false,
              template: { name: "Áo 1", unitOfMeasure: "Cái", hasLotTracking: false },
            },
            lotItem: null,
          },
        ],
      }),
    },
    customerReturn: {
      findMany: async () => [],
    },
    customerReturnItem: {
      groupBy: async () => {
        groupByCalled++;
        return [{ orderItemId: "oi-1", _sum: { returnQty: 1 } }];
      },
    },
  };

  const service = new CustomerReturnsService();
  const searched = await service.searchOrdersForReturn("biz-1", "090123");
  assert.equal(searched.items.length, 1);
  assert.ok(Array.isArray(searchWhere.OR));

  const detail = await service.lookupOrder("biz-1", "POS-1001", "OWNER");
  assert.equal(groupByCalled, 1);
  assert.equal(detail.items[0].previouslyReturnedQty, 1);
  assert.equal(detail.items[0].returnableQty, 2);
});

test("requirePermission blocks missing permission with 403", () => {
  let passedErr = null;
  const mw = requirePermission("vendor_returns.create");
  mw({}, { locals: { permissionCodes: ["inventory.read"] } }, (err) => {
    passedErr = err;
  });
  assert.ok(passedErr);
  assert.equal(passedErr.statusCode, 403);
});

test("SalesService get includes customerReturns and exchangeFromReturn while list attaches returnCount and summary", async () => {
  const oid = "33333333-3333-4333-8333-333333333333";
  const bid = "11111111-1111-4111-8111-111111111111";
  const txMock = {
    order: {
      findFirst: async () => ({
        id: oid,
        businessId: bid,
        orderCode: "POS-500",
        status: "COMPLETED",
        exchangeFromReturnId: "ret-parent",
        orderItems: [],
        orderPayments: [],
        customer: null,
        customerReturns: [{ id: "ret-1", returnCode: "RET-100", status: "COMPLETED" }],
        exchangeFromReturn: {
          id: "ret-parent",
          returnCode: "RET-099",
          totalRefundAmount: new Prisma.Decimal("50000"),
          originalOrder: { id: "ord-0", orderCode: "POS-499" },
        },
      }),
      findMany: async () => [{ id: oid, orderCode: "POS-500", totalNetAmount: new Prisma.Decimal("500000"), status: "COMPLETED", orderItems: [] }],
      count: async () => 1,
      groupBy: async () => [{
        status: "COMPLETED",
        _count: { id: 1 },
        _sum: { totalNetAmount: new Prisma.Decimal("500000"), discountAmount: new Prisma.Decimal("0") },
      }],
      aggregate: async () => ({
        _sum: { totalNetAmount: new Prisma.Decimal("500000"), discountAmount: new Prisma.Decimal("0") },
        _count: { _all: 1 },
      }),
    },
    inventoryLedger: { findMany: async () => [] },
    customerReturn: {
      groupBy: async () => [{ originalOrderId: oid, _count: { id: 2 }, _sum: { totalRefundAmount: 50000 } }],
      aggregate: async () => ({ _sum: { totalRefundAmount: new Prisma.Decimal("50000") } }),
      findMany: async () => [{ id: "ret-1", returnCode: "RET-100", status: "COMPLETED" }],
      findFirst: async () => ({ id: "ret-parent", returnCode: "RET-099", originalOrder: { id: "ord-0", orderCode: "POS-499" } }),
    },
  };
  prismaMock = {
    $transaction: async (fn) => fn(txMock),
  };

  const sales = new SalesService();
  const listRes = await sales.list(bid, {});
  assert.equal(listRes.items[0].returnCount, 2);
  assert.equal(listRes.summary.orderCount, 1);
  assert.equal(listRes.summary.returnedAmount, 50000);

  const detail = await sales.get(bid, oid);
  assert.equal(detail.customerReturns.length, 1);
  assert.equal(detail.customerReturns[0].returnCode, "RET-100");
  assert.equal(detail.exchangeFromReturn.originalOrder.orderCode, "POS-499");
});

test("VND order-line allocation rounds to whole dong while preserving exact order net total", () => {
  const allocated = allocateOrderLineDongTotals(
    [
      { id: "l1", subtotal: "320000", discountAmount: "33684.21" },
      { id: "l2", subtotal: "180000", discountAmount: "18947.37" },
      { id: "l3", subtotal: "450000", discountAmount: "47368.42" },
    ],
    "850000",
  );
  assert.equal(allocated.get("l1"), 286316);
  assert.equal(allocated.get("l2"), 161053);
  assert.equal(allocated.get("l3"), 402631);
  assert.equal(allocated.get("l1") + allocated.get("l2") + allocated.get("l3"), 850000);

  const r1 = refundVndForOrderItem(161053, 3, 0, 1);
  const r2 = refundVndForOrderItem(161053, 3, 1, 1);
  const r3 = refundVndForOrderItem(161053, 3, 2, 1);
  assert.equal(r1.toNumber(), 53685);
  assert.equal(r2.toNumber(), 53684);
  assert.equal(r3.toNumber(), 53684);
  assert.equal(r1.plus(r2).plus(r3).toNumber(), 161053);
});

test("VendorReturnsService validates linked receipt belongs to selected supplier and is RECEIVED", async () => {
  prismaMock = {
    $queryRaw: async () => ["supplier_payments", "supplier_credit_transfers", "supplier_debt_audits"].map(table_name => ({ table_name })),
    $transaction: async (fn) =>
      fn({
        $queryRaw: async () => [{ id: "sup-1" }],
        supplierDebtAudit: { findFirst: async () => null },
        supplier: {
          findFirst: async () => ({ id: "sup-1", businessId: "biz-1", isActive: true, debtAmount: new Prisma.Decimal("500000") }),
        },
        purchaseReceipt: {
          findFirst: async () => null,
        },
      }),
  };

  const vrService = new VendorReturnsService();
  await assert.rejects(
    vrService.createReturn(
      "biz-1",
      "u-1",
      {
        supplierId: "sup-1",
        requestId: "11111111-1111-4111-8111-111111111111",
        receiptId: "rec-missing",
        items: [{ variantId: "v-1", returnQty: 1 }],
      },
      "OWNER",
      ["vendor_returns.create"],
    ),
    (err) => err.statusCode === 404,
  );
});

test("VendorReturnsService.lotSource gives the supplier of the latest receipt, what is on hand of the lot now and whether it can go back", async () => {
  let receiptWhere = null;
  const receiptLine = {
    id: "ri-1", lotItemId: "li-1", variantId: "v-1", actualCost: new Prisma.Decimal("58000"),
    nearExpiryReturnable: true, nearExpiryRefundPct: new Prisma.Decimal("40"), nearExpiryMinDays: 7, nearExpiryMaxDays: 30, nearExpiryMinOrderQty: null,
    poItem: { orderedQty: 48 },
    receipt: { id: "rec-1", receiptCode: "PN-1", receivedAt: null, supplier: { id: "sup-1", name: "NCC A", isActive: true } },
  };
  let line = receiptLine;
  prismaMock = {
    // Today is 2026-12-10: the lot expires in 24 days, inside its 7-30 day window.
    $queryRaw: async () => [{ today: "2026-12-10" }],
    productLotItem: {
      findFirst: async () => ({
        id: "li-1", variantId: "v-1", expirationDate: new Date("2027-01-03T00:00:00Z"), lot: { lotNumber: "L1" }, status: "QUARANTINED", quarantineQty: 10,
        inventoryBalances: [{ quantityOnHand: 37, damagedQuantity: 0 }],
        variant: { sku: "KEM-1", costPrice: new Prisma.Decimal("60000"), template: { name: "Kem dưỡng" } },
      }),
    },
    inventoryBalance: { findFirst: async () => ({ quantityOnHand: 37 }) },
    purchaseReceiptItem: {
      findFirst: async ({ where }) => { receiptWhere = where; return line; },
      findMany: async () => (line ? [line] : []),
    },
    aiInsightSettings: { findUnique: async () => null },
    skuExpiryThreshold: { findMany: async () => [] },
    supplierReturnPolicy: { findMany: async () => [{ supplierId: "sup-1", variantId: "v-1", returnable: true, refundPct: new Prisma.Decimal("40"), minDaysLeft: 7, maxDaysLeft: 30, minOrderQty: null, maxReturnQty: 30, returnCycle: "MONTH" }] },
    vendorReturnItem: {
      groupBy: async () => [{ variantId: "v-1", _sum: { returnQty: 12 } }],
      findMany: async () => [{ lotItemId: "li-1", returnId: "vr-1", returnQty: 6, return: { createdAt: new Date("2026-12-05T02:00:00Z") } }],
    },
  };
  const source = await new VendorReturnsService().lotSource("biz-1", "li-1");
  assert.deepEqual(receiptWhere, { lotItemId: "li-1", receipt: { businessId: "biz-1", status: "RECEIVED" } });
  const { returnInfo, quarantine, returned, ...rest } = source;
  assert.deepEqual(returned, { quantity: 6, slips: 1, lastAt: "2026-12-05T02:00:00.000Z" });
  assert.deepEqual(rest, {
    lotItemId: "li-1", lotNumber: "L1", variantId: "v-1", sku: "KEM-1", productName: "Kem dưỡng", expirationDate: "2027-01-03", quantityOnHand: 37, unitCost: 60000,
    supplier: { id: "sup-1", name: "NCC A", isActive: true }, supplierFrom: "RECEIPT", receipt: { id: "rec-1", code: "PN-1", unitCost: 58000 },
    returnTerms: { returnable: true, refundPct: 40, source: "RECEIPT" },
  });
  assert.deepEqual([returnInfo.status, returnInfo.deadline, returnInfo.cap.remaining, returnInfo.returnableQty], ["ELIGIBLE", "2026-12-27", 18, 18]);
  assert.deepEqual(quarantine, { state: "PARTIAL", quantity: 10, stock: 37, defective: 0 });

  line = null;
  // A lot no receipt holds goes to its SKU's preferred supplier in the catalog.
  let offers = [{ variantId: "v-1", isPreferred: true, supplier: { id: "sup-2", name: "NCC B", isActive: true } }];
  prismaMock.productLotItem.findMany = async () => [{ id: "li-1", variantId: "v-1" }];
  prismaMock.supplierProduct = { findMany: async () => offers };
  const catalog = await new VendorReturnsService().lotSource("biz-1", "li-1");
  assert.deepEqual([catalog.supplier, catalog.supplierFrom, catalog.receipt], [{ id: "sup-2", name: "NCC B", isActive: true }, "CATALOG", null]);
  offers = [];
  const opening = await new VendorReturnsService().lotSource("biz-1", "li-1");
  assert.equal(opening.supplier, null);
  assert.equal(opening.receipt, null);
  assert.deepEqual(opening.returnTerms, { returnable: null, refundPct: null, source: "NONE" });
  assert.equal(opening.returnInfo.status, "NOT_STATED");

  prismaMock.productLotItem.findFirst = async () => null;
  await assert.rejects(new VendorReturnsService().lotSource("biz-1", "missing"), (err) => err.statusCode === 404);
});

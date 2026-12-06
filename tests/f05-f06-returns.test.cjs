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
const { VendorReturnsService } = require("../src/modules/vendor-returns/vendor-returns.service");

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
    $transaction: async (fn) =>
      fn({
        $queryRaw: async () => [{ id: "sup-1" }],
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
        receiptId: "rec-missing",
        items: [{ variantId: "v-1", returnQty: 1 }],
      },
      "OWNER",
      ["vendor_returns.create"],
    ),
    (err) => err.statusCode === 404,
  );
});

test("VendorReturnsService.lotSource gives the supplier of the latest receipt and what is on hand of the lot now", async () => {
  let receiptWhere = null;
  prismaMock = {
    productLotItem: {
      findFirst: async () => ({
        id: "li-1", variantId: "v-1", expirationDate: new Date("2027-01-03T00:00:00Z"), lot: { lotNumber: "L1" },
        variant: { sku: "KEM-1", costPrice: new Prisma.Decimal("60000"), template: { name: "Kem dưỡng" } },
      }),
    },
    inventoryBalance: { findFirst: async () => ({ quantityOnHand: 37 }) },
    purchaseReceiptItem: {
      findFirst: async ({ where }) => {
        receiptWhere = where;
        return { actualCost: new Prisma.Decimal("58000"), receipt: { id: "rec-1", receiptCode: "PN-1", supplier: { id: "sup-1", name: "NCC A", isActive: true } } };
      },
    },
  };
  const source = await new VendorReturnsService().lotSource("biz-1", "li-1");
  assert.deepEqual(receiptWhere, { lotItemId: "li-1", receipt: { businessId: "biz-1", status: "RECEIVED" } });
  assert.deepEqual(source, {
    lotItemId: "li-1", lotNumber: "L1", variantId: "v-1", sku: "KEM-1", productName: "Kem dưỡng", expirationDate: "2027-01-03", quantityOnHand: 37, unitCost: 60000,
    supplier: { id: "sup-1", name: "NCC A", isActive: true }, receipt: { id: "rec-1", code: "PN-1", unitCost: 58000 },
  });

  prismaMock.purchaseReceiptItem.findFirst = async () => null;
  const opening = await new VendorReturnsService().lotSource("biz-1", "li-1");
  assert.equal(opening.supplier, null);
  assert.equal(opening.receipt, null);

  prismaMock.productLotItem.findFirst = async () => null;
  await assert.rejects(new VendorReturnsService().lotSource("biz-1", "missing"), (err) => err.statusCode === 404);
});

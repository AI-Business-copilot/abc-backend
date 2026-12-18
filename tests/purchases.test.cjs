const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const { filters, uuid } = require("../src/modules/purchases/purchases.query.ts");

const calls = [];
let order;
let receipt;
let orders;
const db = {
  vendorReturn: { findMany: async () => [] },
  supplierCreditTransfer: { findMany: async () => [] },
  $queryRaw: async () => [
    { table_name: "suppliers", column_name: "payment_policy" }, { table_name: "suppliers", column_name: "max_payments" },
    { table_name: "purchase_orders", column_name: "payment_policy" }, { table_name: "purchase_orders", column_name: "max_payments" },
    { table_name: "purchase_receipts", column_name: "payment_count" },
  ],
  purchaseOrder: {
    findFirst: async (args) => { calls.push(["order", args]); return order; },
    findMany: async (args) => { calls.push(["orders", args]); return orders; },
    count: async (args) => { calls.push(["orderCount", args]); return 0; },
  },
  purchaseReceipt: {
    findFirst: async (args) => { calls.push(["receipt", args]); return receipt; },
    findMany: async (args) => { calls.push(["receipts", args]); return []; },
    count: async (args) => { calls.push(["receiptCount", args]); return 0; },
  },
  supplier: {
    findMany: async (args) => { calls.push(["suppliers", args]); return []; },
    count: async (args) => { calls.push(["supplierCount", args]); return 0; },
  },
  inventoryLedger: { findMany: async (args) => { calls.push(["ledger", args]); return []; } },
  $transaction: async (operation) => typeof operation === "function" ? operation(db) : Promise.all(operation),
};
// Replace only the database boundary: no credentials or live DB are used.
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };
const { PurchasesService } = require("../src/modules/purchases/purchases.service.ts");
const service = new PurchasesService();
const id = "11111111-1111-4111-8111-111111111111";
const businessId = "22222222-2222-4222-8222-222222222222";
const money = (value) => new Prisma.Decimal(value);
beforeEach(() => { calls.length = 0; order = undefined; receipt = undefined; orders = []; });

test("rejects invalid paging, UUID, status and dates before querying", () => {
  for (const query of [
    { page: "1.5" }, { page: "0" }, { pageSize: "101" }, { pageSize: ["2"] },
    { supplierId: "bad" }, { status: "DRAFT" }, { from: "2026-02-30" },
    { from: "2026-10-29", to: "2026-10-28" }, { search: {} },
  ]) assert.throws(() => filters(query, ["ORDERED"]), (err) => err.statusCode === 400);
  assert.throws(() => uuid("bad", "id"), (err) => err.statusCode === 400);
  assert.equal(calls.length, 0);
});

test("list queries scope rows AND counts to business and retain filters", async () => {
  await service.listOrders(businessId, { supplierId: id, status: "ordered", from: "2026-10-01", to: "2026-10-28", search: "SKU", page: "2", pageSize: "5" });
  const args = calls[0][1];
  assert.equal(args.where.businessId, businessId);
  assert.equal(args.where.supplierId, id);
  assert.equal(args.where.status, "ORDERED");
  assert.equal(args.where.orderDate.lt.toISOString(), "2026-10-29T00:00:00.000Z");
  assert.equal(args.skip, 5);
  assert.equal(args.take, 5);
  assert.equal(args.where.OR[2].purchaseOrderItems.some.variant.sku.contains, "SKU");
  assert.deepEqual(calls[1][1].where, args.where);
  assert.deepEqual(args.orderBy, [{ orderDate: "desc" }, { createdAt: { sort: "desc", nulls: "last" } }, { id: "desc" }]);

  // The orders just created can be fetched by id, so the page can bring them forward.
  const second = "33333333-3333-4333-8333-333333333333";
  await service.listOrders(businessId, { ids: `${id}, ${second},${id}` });
  assert.deepEqual(calls.at(-2)[1].where.id, { in: [id, second] });
  const many = Array.from({ length: 21 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`).join(",");
  for (const bad of [{ ids: "nope" }, { ids: many }]) {
    await assert.rejects(service.listOrders(businessId, bad), (err) => err.statusCode === 400);
  }
  calls.length = 2;
  await service.listReceipts(businessId, { poId: id, status: "RECEIVED" });
  assert.equal(calls[2][1].where.poId, id);
  assert.equal(calls[2][1].where.businessId, businessId);
  assert.deepEqual(calls[3][1].where, calls[2][1].where);
  await service.listSuppliers(businessId, { search: "vendor" });
  assert.equal(calls[4][1].where.businessId, businessId);
  assert.deepEqual(calls.find(([n]) => n === "supplierCount")[1].where, calls[4][1].where);
});

test("PO totals preserve decimals, partial receipts and cancelled history", async () => {
  order = {
    id, purchaseOrderItems: [{ id, variantId: id, orderedQty: 10, receivedQty: 4, unitPrice: money("0.10") }],
    purchaseReceipts: [
      { id: require("node:crypto").randomUUID(), status: "RECEIVED", totalAmount: money("0.30"), paidAmount: money("0.10") },
      { id: require("node:crypto").randomUUID(), status: "RECEIVED", totalAmount: money("0.10"), paidAmount: money("0.10") },
      { id: require("node:crypto").randomUUID(), status: "CANCELLED", totalAmount: money("50"), paidAmount: money("20") },
    ],
  };
  const result = await service.getOrder(businessId, id);
  assert.equal(result.paymentPolicyAvailable, true);
  await require("../src/modules/purchases/purchase-policy-schema.ts").requirePurchasePolicySchema();
  assert.deepEqual(result.totals, { orderedQty: 10, receivedQty: 4, orderedAmount: "1.00", receivedAmount: "0.40", paidAmount: "0.20", debtAmount: "0.20", creditAmount: "0.00", netDebtAmount: "0.20", returnCreditAmount: "0.00", creditAppliedAmount: "0.00", creditTransferredAmount: "0.00" });
  assert.equal(result.purchaseOrderItems[0].remainingQty, 6);
  assert.equal(result.purchaseReceipts.length, 3);
  assert.deepEqual(calls[0][1].where, { id, businessId });
});

test("summary lists retain exact package/loose totals and exclude cancelled receipts without detail payloads", async () => {
  order = {
    id, poCode: 'PO-SUMMARY', supplier: { id, name: 'Supplier' },
    purchaseOrderItems: [
      { id: "line-a", variantId: id, orderedQty: 17, receivedQty: 7, unitPrice: money('14.29'), purchaseQty: 2, purchasePrice: money(100), extraQty: 3, extraPrice: money('14.29') },
      { id: "line-b", variantId: id, orderedQty: 3, receivedQty: 1, unitPrice: money('0.10') },
    ],
    purchaseReceipts: [
      { id: require('node:crypto').randomUUID(), status: 'RECEIVED', totalAmount: money('100.10'), paidAmount: money('40.05') },
      { id: require('node:crypto').randomUUID(), status: 'CANCELLED', totalAmount: money(999), paidAmount: money(999) },
    ],
  };
  orders = [order];
  const summary = await service.listOrders(businessId, { view: 'summary', page: '2', pageSize: '5', supplierId: id, search: 'SKU' });
  const full = await service.getOrder(businessId, id);
  assert.deepEqual(summary.items[0].totals, full.totals);
  assert.equal(summary.items[0].totals.orderedAmount, '243.17');
  assert.equal(summary.items[0].totals.debtAmount, '60.05');
  assert.equal('purchaseOrderItems' in summary.items[0], false);
  assert.equal('purchaseReceipts' in summary.items[0], false);
  assert.equal(calls[0][1].where.businessId, businessId);
  assert.equal(calls[0][1].where.supplierId, id);
  assert.deepEqual(calls[0][1].where, calls[1][1].where);
  assert.equal(calls[0][1].skip, 5);
  assert.equal(calls[0][1].take, 5);
  assert.equal(calls[0][1].select.purchaseOrderItems.select.variant, undefined);
  await assert.rejects(service.listOrders(businessId, { view: 'invalid' }), error => error.statusCode === 400);
});

test("PO and receipt reads return exact purchase totals rather than rounded base-price products", async () => {
  const units = { purchaseUnit: "Thùng", purchaseQty: 2, unitsPerPurchase: 7, purchasePrice: money(100) };
  order = { id, purchaseOrderItems: [{ id, variantId: id, orderedQty: 14, receivedQty: 7, unitPrice: money("14.29"), ...units }], purchaseReceipts: [] };
  const po = await service.getOrder(businessId, id);
  assert.equal(po.totals.orderedAmount, "200.00");
  assert.equal(po.purchaseOrderItems[0].subtotal, "200.00");
  assert.equal(po.purchaseOrderItems[0].remainingQty, 7);
  receipt = { id, totalAmount: money(200), paidAmount: money(0), purchaseReceiptItems: [{ receivedQty: 14, actualCost: money("14.29"), lotItem: null, ...units }] };
  const received = await service.getReceipt(businessId, id);
  assert.equal(received.purchaseReceiptItems[0].subtotal, "200.00");
  assert.equal(received.debtAmount, "200.00");
});

test("missing or other-business documents return 404 without reading ledger", async () => {
  await assert.rejects(service.getOrder(businessId, id), (err) => err.statusCode === 404);
  await assert.rejects(service.getReceipt(businessId, id), (err) => err.statusCode === 404);
  assert.deepEqual(calls[1][1].where, { id, businessId });
  assert.equal(calls.some(([name]) => name === "ledger"), false);
});

test("receipt supports standalone receipt, lot detail and scoped receipt ledger", async () => {
  receipt = {
    id, po: null, totalAmount: money("0.30"), paidAmount: money("0.10"),
    purchaseReceiptItems: [{ receivedQty: 3, actualCost: money("0.10"), lotItem: { id: "lot-item", lot: { lotNumber: "LOT-1" }, expirationDate: new Date("2027-01-01"), manufacturingDate: null } }],
  };
  const result = await service.getReceipt(businessId, id);
  assert.equal(result.po, null);
  assert.equal(result.debtAmount, "0.20");
  assert.equal(result.purchaseReceiptItems[0].subtotal, "0.30");
  assert.equal(result.purchaseReceiptItems[0].lot.lotNumber, "LOT-1");
  assert.deepEqual(calls[1][1].where, { businessId, referenceDocId: id, OR: [
    { transactionType: "PURCHASE_RECEIPT" }, { referenceDocType: "PURCHASE_RECEIPT_CORRECTION" },
  ] });
});

test("receipt detail returns stored printable identities independently of live supplier data", async () => {
  receipt = {
    id, po: null, totalAmount: money("20"), paidAmount: money("5"), purchaseReceiptItems: [],
    supplier: { id: "supplier", name: "Renamed supplier" },
    documentSnapshot: { version: 1, supplier: { name: "Original supplier" }, items: [] },
  };
  const result = await service.getReceipt(businessId, id);
  assert.deepEqual(result.documentSnapshot, receipt.documentSnapshot);
  assert.equal(result.documentSnapshot.supplier.name, "Original supplier");
  assert.equal(result.debtAmount, "15.00");
  assert.equal(calls[0][1].include.business.select.name, true);
  assert.equal(calls[0][1].include.supplier.select.taxCode, true);
});

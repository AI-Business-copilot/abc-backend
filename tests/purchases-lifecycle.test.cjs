const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const D = (n) => new Prisma.Decimal(n);
const id = "11111111-1111-4111-8111-111111111111";
const businessId = "22222222-2222-4222-8222-222222222222";
const variantId = "33333333-3333-4333-8333-333333333333";
let order, supplier, receiptCount, receiptSum, returnSum, owner;
const calls = [];
const tx = {
  $queryRaw: async () => [{ id }],
  supplierCreditTransfer: { findMany: async () => [] },
  supplierDebtAudit: { create: async ({ data }) => calls.push(["audit", data]), findMany: async () => [] },
  businessMembership: { findFirst: async ({ where }) => { calls.push(["approvalMembership", where]); return owner ? { id } : null; } },
  user: { findUnique: async () => ({ id, status: "ACTIVE" }) },
  supplier: {
    findFirst: async ({ where }) => { calls.push(["supplier", where]); return supplier; },
    update: async ({ data }) => { calls.push(["debtWrite", data]); supplier.debtAmount = data.debtAmount; return supplier; },
  },
  purchaseOrder: {
    findFirst: async ({ where }) => { calls.push(["order", where]); return order; },
    update: async ({ data }) => { calls.push(["orderWrite", data]); return { ...order, ...data }; },
  },
  aiReplenishmentItem: {
    updateMany: async ({ where, data }) => { calls.push(["replenishmentWrite", { where, data }]); return { count: 0 }; },
  },
  supplierProduct: { findMany: async () => [{ variantId, minOrderQty: 1, orderMultiple: 1, isActive: true }] },
  productVariant: { count: async () => 1, findMany: async ({ where }) => { calls.push(["variants", where]); return [{ id: variantId }]; } },
  purchaseOrderItem: {
    deleteMany: async ({ where }) => calls.push(["deleteItems", where]),
    update: async ({ where, data }) => calls.push(["updateItem", { where, data }]),
    create: async ({ data }) => calls.push(["createItem", data]),
  },
  purchaseReceipt: {
    count: async () => receiptCount,
    findMany: async ({ where }) => { calls.push(["receipts", where]); return [{ id, status: "RECEIVED", po: null, ...receiptSum }]; },
    aggregate: async ({ where }) => { calls.push(["receipts", where]); return { _sum: receiptSum }; },
  },
  vendorReturn: { count: async () => 0, findMany: async ({ where }) => { calls.push(["returns", where]); return where.receiptId === null ? [] : [{ receiptId: id, totalReturnValue: returnSum }]; }, aggregate: async ({ where }) => { calls.push(["returns", where]); return { _sum: { totalReturnValue: returnSum } }; } },
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: { $queryRaw: async () => ["supplier_payments", "supplier_credit_transfers", "supplier_debt_audits"].map(table_name => ({ table_name })), $transaction: (work) => work(tx) } } };
const { PurchasesLifecycleService } = require("../src/modules/purchases/purchases-lifecycle.service.ts");
const { assertUsableLot } = require("../src/modules/purchases/purchases-write.service.ts");
const service = new PurchasesLifecycleService();
beforeEach(() => {
  calls.length = 0; receiptCount = 0; owner = true;
  order = { id, businessId, supplierId: id, poCode: "PO-1", status: "DRAFT", orderDate: new Date("2026-10-01"), expectedDeliveryDate: new Date("2026-10-02"),
    purchaseOrderItems: [{ id, variantId, orderedQty: 10, receivedQty: 0, unitPrice: D(20) }] };
  supplier = { id, isActive: true, debtAmount: D(90), paymentPolicy: "INSTALLMENTS", maxPayments: 3 }; receiptSum = { totalAmount: D(100), paidAmount: D(30) }; returnSum = D(10);
});

test("PO update preserves existing item IDs and scopes lookups", async () => {
  await service.updateOrder(businessId, "auth", id, { items: [{ variantId, orderedQty: 15, unitPrice: "25" }] });
  assert.deepEqual(calls.find(([key]) => key === "order")[1], { id, businessId });
  assert.equal(calls.find(([key]) => key === "supplier")[1].businessId, businessId);
  assert.equal(calls.find(([key]) => key === "variants")[1].businessId, businessId);
  const update = calls.find(([key]) => key === "updateItem")[1];
  assert.equal(update.where.id, id); assert.equal(update.data.orderedQty, 15);
  assert.equal(update.data.unitPrice.toFixed(2), "25.00");
  assert.equal(calls.some(([key]) => key === "createItem"), false);
});

test("editing document metadata preserves saved purchase units; switching to base clears them", async () => {
  Object.assign(order.purchaseOrderItems[0], { orderedQty: 14, unitPrice: D("14.29"), purchaseUnit: "Thùng", purchaseQty: 2, unitsPerPurchase: 7, purchasePrice: D(100), purchaseGroup: "Nhóm A" });
  await service.updateOrder(businessId, "auth", id, { poCode: "PO-NEW" });
  const saved = calls.find(([key]) => key === "updateItem")[1].data;
  assert.equal(saved.purchaseQty, 2); assert.equal(saved.purchasePrice.toFixed(2), "100.00");
  calls.length = 0;
  await service.updateOrder(businessId, "auth", id, { items: [{ variantId, orderedQty: 14, unitPrice: "14.29" }] });
  const plain = calls.find(([key]) => key === "updateItem")[1].data;
  assert.equal(plain.purchaseUnit, null); assert.equal(plain.purchasePrice, null);
});

test("metadata edits retain the loose part and buying edits revalidate its price", async () => {
  Object.assign(order.purchaseOrderItems[0], { orderedQty: 17, unitPrice: D("14.29"), purchaseUnit: "Thùng", purchaseQty: 2, unitsPerPurchase: 7, purchasePrice: D(100), extraQty: 3, extraPrice: D(15) });
  await service.updateOrder(businessId, "auth", id, { poCode: "PO-MIXED" });
  const saved = calls.find(([key]) => key === "updateItem")[1].data;
  assert.equal(saved.extraQty, 3);
  assert.equal(saved.extraPrice.toFixed(2), "15.00");
  supplier.isActive = false;
  await assert.rejects(service.updateOrder(businessId, "auth", id, { items: [{ variantId, orderedQty: 17, unitPrice: "14.29", purchaseUnit: "Thùng", purchaseQty: 2, unitsPerPurchase: 7, purchasePrice: "100", extraQty: 3, extraPrice: "16" }] }), error => error.statusCode === 409);
});

test("retired supplier rules cannot be bypassed by changing a pack price with the same rounded base price", async () => {
  supplier.isActive = false;
  Object.assign(order.purchaseOrderItems[0], { orderedQty: 1000, unitPrice: D("0.01"), purchaseUnit: "Kiện", purchaseQty: 1, unitsPerPurchase: 1000, purchasePrice: D(10) });
  await assert.rejects(service.updateOrder(businessId, "auth", id, { items: [{ variantId, orderedQty: 1000, unitPrice: "0.01", purchaseUnit: "Kiện", purchaseQty: 1, unitsPerPurchase: 1000, purchasePrice: "10.01" }] }), error => error.statusCode === 409);
  assert.equal(calls.some(([key]) => key === "updateItem"), false);
});

test("PO edits require delivery date for legacy orders and cannot clear an existing date", async () => {
  for (const expectedDeliveryDate of [null, ""]) {
    await assert.rejects(service.updateOrder(businessId, "auth", id, { expectedDeliveryDate }), (err) => err.statusCode === 400);
  }
  order.expectedDeliveryDate = null;
  await assert.rejects(service.updateOrder(businessId, "auth", id, { poCode: "PO-2" }), (err) => err.statusCode === 400);
  assert.equal(calls.some(([key]) => ["updateItem", "deleteItems", "orderWrite"].includes(key)), false);
  const saved = await service.updateOrder(businessId, "auth", id, { expectedDeliveryDate: "2026-10-01" });
  assert.equal(saved.expectedDeliveryDate.toISOString().slice(0, 10), "2026-10-01");
});

test("editing received PO, unknown fields or invalid dates fails before writes", async () => {
  for (const patch of [{ status: "CANCELLED" }, {}, { expectedDeliveryDate: "2026-09-01" }]) {
    await assert.rejects(service.updateOrder(businessId, "auth", id, patch), (err) => err.statusCode === 400);
  }
  receiptCount = 1;
  await assert.rejects(service.updateOrder(businessId, "auth", id, { poCode: "PO-2" }), (err) => err.statusCode === 409);
  assert.equal(calls.some(([key]) => ["updateItem", "deleteItems", "orderWrite"].includes(key)), false);
});

test("cancel only unreceived orders, return linked suggestions to pending, and allow repeating cancellation", async () => {
  assert.equal((await service.finishOrder(businessId, "auth", id, "cancel", { reason: "Supplier cancelled" })).status, "CANCELLED");
  assert.deepEqual(calls.find(([key]) => key === "replenishmentWrite")[1], {
    where: { businessId, poId: id, status: "ORDERED" },
    data: { status: "PENDING", poId: null, snoozeUntil: null, handledBy: null, handledAt: null },
  });
  order.status = "CANCELLED";
  assert.equal((await service.finishOrder(businessId, "auth", id, "cancel", { reason: "Supplier cancelled" })).status, "CANCELLED");
  order.status = "PARTIALLY_RECEIVED"; order.purchaseOrderItems[0].receivedQty = 4;
  await assert.rejects(service.finishOrder(businessId, "auth", id, "cancel", { reason: "Supplier cancelled" }), (err) => err.statusCode === 409);
});

test("close short only partial orders and preserve receipt quantities", async () => {
  await assert.rejects(service.finishOrder(businessId, "auth", id, "close", { reason: "Supplier short delivery" }), (err) => err.statusCode === 409);
  order.status = "PARTIALLY_RECEIVED"; order.purchaseOrderItems[0].receivedQty = 4;
  const result = await service.finishOrder(businessId, "auth", id, "close", { reason: "Supplier short delivery" });
  assert.equal(result.status, "CLOSED_SHORT"); assert.equal(result.purchaseOrderItems[0].receivedQty, 4);
  order.status = "COMPLETED";
  await assert.rejects(service.finishOrder(businessId, "auth", id, "close", { reason: "Supplier short delivery" }), (err) => err.statusCode === 409);
});

test("debt preview includes received receipts and completed return credits without writing", async () => {
  const result = await service.reconcileDebt(businessId, "auth", id);
  assert.equal(result.storedDebtAmount, "90.00"); assert.equal(result.calculatedDebtAmount, "60.00");
  assert.equal(result.difference, "-30.00"); assert.equal(result.applied, false);
  assert.equal(calls.find(([key]) => key === "receipts")[1].status, "RECEIVED");
  assert.equal(calls.find(([key]) => key === "returns")[1].status, "COMPLETED");
  assert.equal(calls.some(([key]) => key === "debtWrite"), false);
});

test("debt apply requires explicit intent and rejects stale preview", async () => {
  await assert.rejects(service.reconcileDebt(businessId, "auth", id, {}), (err) => err.statusCode === 400);
  await assert.rejects(service.reconcileDebt(businessId, "auth", id, { apply: true, expectedDebtAmount: "80.00", expectedCalculatedDebtAmount: "60.00", reason: "Test reconciliation" }), (err) => err.statusCode === 409);
  const result = await service.reconcileDebt(businessId, "auth", id, { apply: true, expectedDebtAmount: "90.00", expectedCalculatedDebtAmount: "60.00", reason: "Test reconciliation" });
  assert.equal(result.applied, true); assert.equal(supplier.debtAmount.toFixed(2), "60.00");
});

test("expired lot validation uses Vietnam date and allows expiration day", () => {
  const now = new Date("2026-10-28T18:00:00Z"); // 01:00 Oct 29 Vietnam
  assert.throws(() => assertUsableLot(new Date("2026-10-28"), now), (err) => err.statusCode === 400);
  assert.doesNotThrow(() => assertUsableLot(new Date("2026-10-29"), now));
});

test("foreign/missing PO and supplier return 404", async () => {
  order = null;
  await assert.rejects(service.finishOrder(businessId, "auth", id, "cancel", { reason: "Supplier cancelled" }), (err) => err.statusCode === 404);
  supplier = null;
  await assert.rejects(service.reconcileDebt(businessId, "auth", id), (err) => err.statusCode === 404);
});

test("unchanged legacy lines allow document edits after supplier retirement, buying changes fail", async () => {
  supplier.isActive = false;
  const saved = await service.updateOrder(businessId, "auth", id, { expectedDeliveryDate: "2026-10-03" });
  assert.equal(saved.expectedDeliveryDate.toISOString().slice(0, 10), "2026-10-03");
  await assert.rejects(service.updateOrder(businessId, "auth", id, { items: [{ variantId, orderedQty: 15, unitPrice: "25" }] }), err => err.statusCode === 409);
});

test("owner approval snapshots selected payment terms and records the responsible user", async () => {
  const body = { expectedOrderFingerprint: require("../src/modules/purchases/purchases-fingerprint.ts").orderFingerprint(order), supplierReference: "Email NCC-100", paymentTerms: "Pay each received delivery; balance due on agreed date", paymentDueDate: "2099-12-31" };
  const saved = await service.confirmDraft(businessId, "auth", id, body);
  assert.equal(saved.status, "ORDERED");
  assert.equal(saved.paymentPolicy, "INSTALLMENTS"); assert.equal(saved.maxPayments, 3);
  assert.equal(saved.paymentDueDate.toISOString().slice(0, 10), "2099-12-31");
  assert.equal(saved.lifecycleHistory.at(-1).supplierReference, "Email NCC-100");
  assert.equal(saved.lifecycleHistory.at(-1).userId, id);
  assert.equal(saved.lifecycleHistory.at(-1).action, "CONFIRMED");
});

test("confirmed orders cannot be silently amended; draft cancellation and short closure retain evidence", async () => {
  order.status = "ORDERED";
  await assert.rejects(service.updateOrder(businessId, "auth", id, { poCode: "PO-CHANGED" }), err => err.statusCode === 409);
  await assert.rejects(service.finishOrder(businessId, "auth", id, "cancel", {}), err => err.statusCode === 400);
  order.status = "PARTIALLY_RECEIVED"; order.purchaseOrderItems[0].receivedQty = 4;
  const saved = await service.finishOrder(businessId, "auth", id, "close", { reason: "NCC cannot supply remaining six" });
  assert.equal(saved.lifecycleHistory.at(-1).reason, "NCC cannot supply remaining six");
  assert.equal(saved.purchaseOrderItems[0].receivedQty, 4);
});

test("staff cannot approve purchases even with client-declared owner flags", async () => {
  owner = false;
  await assert.rejects(service.confirmDraft(businessId, "auth", id, { role: "OWNER", isOwner: true, expectedOrderFingerprint: require("../src/modules/purchases/purchases-fingerprint.ts").orderFingerprint(order) }), err => err.statusCode === 403);
  assert.equal(calls.some(([name]) => name === "orderWrite"), false);
  const where = calls.find(([name]) => name === "approvalMembership")[1];
  assert.deepEqual(where, { businessId, userId: id, status: "ACTIVE", role: { code: "OWNER" }, business: { status: "ACTIVE" } });
});

test("approval uses supplier defaults without invented mandatory notes and rejects stale reviews", async () => {
  const { orderFingerprint } = require("../src/modules/purchases/purchases-fingerprint.ts");
  const expectedOrderFingerprint = orderFingerprint(order);
  supplier.paymentTerms = "Supplier allows installments"; supplier.paymentDueDays = 7;
  const saved = await service.confirmDraft(businessId, "auth", id, { expectedOrderFingerprint });
  assert.equal(saved.paymentPolicy, "INSTALLMENTS"); assert.equal(saved.maxPayments, 3);
  assert.equal((saved.paymentDueDate - saved.orderDate) / 86400000, 7);
  assert.equal(saved.lifecycleHistory.at(-1).supplierReference, null);
  order.purchaseOrderItems[0].orderedQty = 20;
  await assert.rejects(service.confirmDraft(businessId, "auth", id, { expectedOrderFingerprint }), err => err.statusCode === 409);
});

test("staff can withdraw a draft but cannot cancel approved purchases or close shortages", async () => {
  owner = false;
  assert.equal((await service.finishOrder(businessId, "auth", id, "cancel", { reason: "Draft no longer needed" })).status, "CANCELLED");
  order.status = "ORDERED";
  await assert.rejects(service.finishOrder(businessId, "auth", id, "cancel", { reason: "Changed mind" }), err => err.statusCode === 403);
  await assert.rejects(service.reconcileDebt(businessId, "auth", id, { apply: true, expectedDebtAmount: "90.00", expectedCalculatedDebtAmount: "60.00", reason: "Test reconciliation" }), err => err.statusCode === 403);
});

test("approval requires a structured policy, rejects invalid limits, and snapshots an owner override", async () => {
  const { orderFingerprint } = require("../src/modules/purchases/purchases-fingerprint.ts");
  const expectedOrderFingerprint = orderFingerprint(order);
  supplier.paymentPolicy = null; supplier.maxPayments = null;
  await assert.rejects(service.confirmDraft(businessId, "auth", id, { expectedOrderFingerprint, paymentTerms: "Pay at most three times" }), err => err.statusCode === 400);
  for (const maxPayments of [null, 0, -1, 1.5, 1001, "3"]) await assert.rejects(service.confirmDraft(businessId, "auth", id, { expectedOrderFingerprint, paymentPolicy: "INSTALLMENTS", maxPayments }), err => err.statusCode === 400);
  const saved = await service.confirmDraft(businessId, "auth", id, { expectedOrderFingerprint, paymentPolicy: "INSTALLMENTS", maxPayments: 3 });
  supplier.maxPayments = 1;
  assert.equal(saved.maxPayments, 3); assert.equal(saved.paymentPolicy, "INSTALLMENTS");
  assert.equal(saved.lifecycleHistory.at(-1).maxPayments, "3");
});

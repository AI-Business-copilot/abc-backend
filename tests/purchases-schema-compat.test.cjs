const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const id = "b1e457b8-8fb6-4c06-87e0-ffa518fb9d4d";
const businessId = "22222222-2222-4222-8222-222222222222";
const receiptId = "33333333-3333-4333-8333-333333333333";
const D = value => new Prisma.Decimal(value);
const calls = [];
const supplier = { id: businessId, name: "Supplier", paymentTerms: null, paymentDueDays: null };
const variant = { id, sku: "SKU-A", template: { name: "A", unitOfMeasure: "Cái", hasLotTracking: false } };
const receipt = { id: receiptId, businessId, poId: id, supplierId: businessId, supplier,
  receiptCode: "PR-OLD", status: "RECEIVED", totalAmount: D(10), paidAmount: D(3), receivedAt: new Date(),
  po: { id, poCode: "PO-OLD", status: "PARTIALLY_RECEIVED", paymentTerms: null, paymentDueDate: null },
  purchaseReceiptItems: [{ id, receivedQty: 1, actualCost: D(10), variant, lotItem: null }],
};
const order = { id, businessId, supplierId: businessId, supplier, poCode: "PO-OLD", status: "PARTIALLY_RECEIVED",
  orderDate: new Date("2026-12-01"), expectedDeliveryDate: null,
  purchaseOrderItems: [{ id, variantId: id, orderedQty: 2, receivedQty: 1, unitPrice: D(10), variant }],
  purchaseReceipts: [receipt],
};
const db = {
  vendorReturn: { findMany: async () => [] },
  $queryRaw: async () => [], // Policy migration has not been deployed.
  purchaseOrder: {
    findFirst: async args => { calls.push(["order", args]); return order; },
    findMany: async args => { calls.push(["orders", args]); return [order]; },
    count: async () => 1,
  },
  purchaseReceipt: {
    findFirst: async args => { calls.push(["receipt", args]); return receipt; },
    findMany: async args => { calls.push(["receipts", args]); return [receipt]; },
    count: async () => 1,
  },
  supplier: { findMany: async args => { calls.push(["suppliers", args]); return [{ ...supplier, _count: { returnPolicies: 0 } }]; }, count: async () => 1 },
  inventoryLedger: { findMany: async () => [] },
  cashTransaction: { findMany: async () => [] },
  $transaction: async work => typeof work === "function" ? work(db) : Promise.all(work),
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };
const { PurchasesService } = require("../src/modules/purchases/purchases.service.ts");
const { PurchasesPaymentsService } = require("../src/modules/purchases/purchases-payments.service.ts");
const { requirePurchasePolicySchema } = require("../src/modules/purchases/purchase-policy-schema.ts");
const service = new PurchasesService();
beforeEach(() => { calls.length = 0; });

test("order detail remains readable without selecting undeployed root or joined columns", async () => {
  const result = await service.getOrder(businessId, id);
  assert.equal(result.paymentPolicyAvailable, false);
  assert.match(result.schemaWarning, /chờ cập nhật/);
  assert.equal(result.paymentPolicy, null); assert.equal(result.maxPayments, null);
  assert.equal(result.totals.debtAmount, "7.00");
  const query = calls.find(([name]) => name === "order")[1];
  assert.deepEqual(query.where, { id, businessId });
  assert.deepEqual(query.omit, { paymentPolicy: true, maxPayments: true });
  assert.equal(query.include.supplier.select.paymentPolicy, undefined);
  assert.deepEqual(query.include.purchaseReceipts.omit, { paymentCount: true });
  assert.equal(query.include.purchaseReceipts.include.supplier.select.maxPayments, undefined);
});

test("receipt detail and payment history remain readable without inventing a historical payment count", async () => {
  const result = await service.getReceipt(businessId, receiptId);
  assert.equal(result.paymentPolicyAvailable, false); assert.equal(result.paymentCount, null);
  assert.equal(result.payableAmount, "7.00");
  const query = calls.find(([name]) => name === "receipt")[1];
  assert.deepEqual(query.omit, { paymentCount: true });
  assert.equal(query.include.po.select.paymentPolicy, undefined);
  const history = await new PurchasesPaymentsService().history(businessId, receiptId);
  assert.equal(history.untrackedPaidAmount, "3.00");
  assert.deepEqual(calls.filter(([name]) => name === "receipt").at(-1)[1].select, { paidAmount: true });
});

test("full lists and suppliers retain totals and expose the read-only migration notice", async () => {
  const list = await service.listOrders(businessId, {});
  assert.equal(list.items[0].totals.receivedAmount, "10.00");
  assert.equal(list.items[0].paymentPolicyAvailable, false);
  const receipts = await service.listReceipts(businessId, {});
  assert.equal(receipts.items[0].paymentCount, null);
  const suppliers = await service.listSuppliers(businessId, {});
  assert.equal(suppliers.items[0].paymentPolicyAvailable, false);
  assert.deepEqual(calls.find(([name]) => name === "suppliers")[1].omit, { paymentPolicy: true, maxPayments: true });
  await assert.rejects(requirePurchasePolicySchema(), error => error.statusCode === 503);
});

test("authenticated GET returns 200 while mutation returns a clear 503 before touching documents", async () => {
  for (const [file, name, middleware] of [
    ["supabase-auth.middleware.ts", "requireSupabaseIdentity", (req, _res, next) => { req.identity = { id: "auth" }; next(); }],
    ["business-scope.middleware.ts", "requireBusinessScope", (_req, res, next) => { res.locals.businessId = businessId; res.locals.permissionCodes = ["inventory.read", "finance.read", "inventory.receive"]; next(); }],
  ]) {
    const path = require.resolve(`../src/shared/auth/${file}`);
    require.cache[path] = { id: path, filename: path, loaded: true, exports: { [name]: middleware } };
  }
  const express = require("express");
  const app = express(); app.use(express.json());
  app.use("/purchases", require("../src/modules/purchases/purchases.routes.ts").default);
  app.use(require("../src/shared/http/error-handler.ts").errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/purchases`;
  try {
    const response = await fetch(`${base}/orders/${id}`);
    assert.equal(response.status, 200); assert.equal((await response.json()).paymentPolicyAvailable, false);
    const mutation = await fetch(`${base}/orders/${id}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(mutation.status, 503); assert.match((await mutation.json()).error, /chờ cập nhật/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("other missing-column errors return an actionable 503 without exposing database details", () => {
  const { errorHandler } = require("../src/shared/http/error-handler.ts");
  const error = new Prisma.PrismaClientKnownRequestError("private_schema.secret_column is missing", { code: "P2022", clientVersion: "test" });
  let status, body;
  const response = { status: value => { status = value; return response; }, json: value => { body = value; } };
  errorHandler(error, {}, response, () => {});
  assert.equal(status, 503); assert.match(body.error, /CSDL chưa đồng bộ/);
  assert.ok(!body.error.includes("secret_column"));
});

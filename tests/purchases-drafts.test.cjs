const assert = require("node:assert/strict");
const { test, beforeEach, after } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const id = "11111111-1111-4111-8111-111111111111";
const businessId = "22222222-2222-4222-8222-222222222222";
const D = (n) => new Prisma.Decimal(n);
let order, owner;
const calls = [];
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: {
  $queryRaw: async (strings, ...parameters) => {
    const query = strings.join('?');
    if (query.includes('to_regclass')) return [{ ready: true }];
    assert.match(query, /FROM (product|business)_selling_price_policies/);
    assert.equal(parameters[0], businessId);
    // These receipt fixtures have no SKU overrides or store-wide price policy.
    return [];
  },
  user: { findUnique: async () => ({ id, status: "ACTIVE" }) },
  businessMembership: { findFirst: async () => owner ? { id } : null },
  purchaseOrder: { findFirst: async ({ where }) => { calls.push(where); return order; } },
  productVariant: { findMany: async () => [{ id, isActive: true, isLockedForAudit: false, template: { hasLotTracking: false } }] },
} } };
const { PurchasesDraftsService, signDraft, verifyDraft } = require("../src/modules/purchases/purchases-drafts.service.ts");
const { orderFingerprint } = require("../src/modules/purchases/purchases-fingerprint.ts");
const service = new PurchasesDraftsService();
const originalSecret = process.env.PURCHASE_DRAFT_SECRET;
after(() => { if (originalSecret === undefined) delete process.env.PURCHASE_DRAFT_SECRET; else process.env.PURCHASE_DRAFT_SECRET = originalSecret; });
beforeEach(() => {
  process.env.PURCHASE_DRAFT_SECRET = "test-only-draft-secret-32-characters-long";
  calls.length = 0;
  owner = true;
  order = { id, supplierId: id, poCode: "PO-1", status: "ORDERED", orderDate: new Date("2026-10-01"), expectedDeliveryDate: null,
    purchaseOrderItems: [{ id, variantId: id, orderedQty: 10, receivedQty: 0, unitPrice: D(10) }] };
});

test("preview returns signed client-held draft and only reads the database", async () => {
  const result = await service.preview(businessId, "auth", id, { deliveryReference: "Delivery test evidence", receiptCode: "PR-1", items: [{ poItemId: id, receivedQty: 4, actualCost: "10" }] });
  assert.equal(result.status, "DRAFT"); assert.equal(result.persisted, false); assert.equal(result.totalAmount, "40.00");
  const draft = verifyDraft(result.draftToken, businessId, "auth", id);
  assert.equal(draft.receipt.items[0].actualCost, "10.00");
  assert.deepEqual(draft.receipt.sellingPriceSnapshot, []);
  assert.equal(draft.orderFingerprint, orderFingerprint(order));
  assert.deepEqual(calls[0], { id, businessId });
});

test("package draft round-trip retains exact price and conversion without applying it twice", async () => {
  order.purchaseOrderItems[0].orderedQty = 30;
  const result = await service.preview(businessId, "auth", id, { deliveryReference: "Delivery test evidence", receiptCode: "PR-PACK", items: [{ poItemId: id, purchaseUnit: "Hộp", purchaseQty: 2, unitsPerPurchase: 13, purchasePrice: "100" }] });
  assert.equal(result.totalAmount, "200.00");
  const draft = verifyDraft(result.draftToken, businessId, "auth", id);
  assert.equal(draft.receipt.items[0].receivedQty, 26);
  assert.equal(draft.receipt.items[0].purchasePrice, "100.00");
  const { receiptInput } = require("../src/modules/purchases/purchases.input.ts");
  const normalized = receiptInput(draft.receipt);
  assert.equal(normalized.items[0].receivedQty, 26);
  assert.equal(normalized.totalAmount.toFixed(2), "200.00");
  const fingerprint = orderFingerprint(order);
  order.purchaseOrderItems[0].purchaseUnit = "Kiện";
  assert.notEqual(orderFingerprint(order), fingerprint);
});

test("staff preview signs price versions without exposing the owner's pricing snapshot", async () => {
  owner = false;
  const preview = await service.preview(businessId, "auth", id, {
    deliveryReference: "PG-STAFF", receiptCode: "PR-STAFF",
    items: [{ poItemId: id, receivedQty: 4, actualCost: "10" }],
  });
  const draft = verifyDraft(preview.draftToken, businessId, "auth", id);
  assert.equal(draft.receipt.sellingPriceSnapshot, undefined);
  assert.deepEqual(draft.receipt.sellingPriceVersions, []);
  assert.equal(preview.receipt.sellingPriceSnapshot, undefined);
  assert.equal(draft.receipt.paidAmount, "0.00");
});

test("changing the ordered loose-unit price invalidates an earlier receipt fingerprint", () => {
  order.purchaseOrderItems[0].extraQty = 3;
  order.purchaseOrderItems[0].extraPrice = D(15);
  const before = orderFingerprint(order);
  order.purchaseOrderItems[0].extraPrice = D(16);
  assert.notEqual(orderFingerprint(order), before);
});

test("draft rejects signature tampering, wrong user/business/order and expiry", () => {
  const draft = { version: 1, businessId, authUserId: "auth", orderId: id, expiresAt: Date.now() + 3600000, receipt: {}, orderFingerprint: "hash" };
  const token = signDraft(draft);
  const payload = JSON.parse(Buffer.from(token.split(".")[0], "base64url")); payload.receipt.paidAmount = "100";
  const tampered = Buffer.from(JSON.stringify(payload)).toString("base64url") + "." + token.split(".")[1];
  assert.throws(() => verifyDraft(tampered, businessId, "auth", id), (err) => err.statusCode === 400);
  for (const args of [[id, "auth", id], [businessId, "someone-else", id], [businessId, "auth", businessId]]) {
    assert.throws(() => verifyDraft(token, ...args), (err) => err.statusCode === 403);
  }
  assert.throws(() => verifyDraft(token, businessId, "auth", id, draft.expiresAt), (err) => err.statusCode === 409);
  assert.throws(() => verifyDraft("bad", businessId, "auth", id), (err) => err.statusCode === 400);
});

test("draft requires explicit server secret; changing key invalidates old drafts", () => {
  const token = signDraft({ version: 1, businessId, authUserId: "auth", orderId: id, expiresAt: Date.now() + 3600000, receipt: {}, orderFingerprint: "hash" });
  process.env.PURCHASE_DRAFT_SECRET = "another-stable-test-key-with-32-characters";
  assert.throws(() => verifyDraft(token, businessId, "auth", id), (err) => err.statusCode === 400);
  delete process.env.PURCHASE_DRAFT_SECRET;
  assert.throws(() => verifyDraft(token, businessId, "auth", id), (err) => err.statusCode === 503);
});

test("draft rejects over-counted or foreign PO lines", async () => {
  for (const items of [
    [{ poItemId: id, receivedQty: 11, actualCost: "10" }],
    [{ poItemId: businessId, receivedQty: 1, actualCost: "10" }],
  ]) await assert.rejects(service.preview(businessId, "auth", id, { deliveryReference: "Delivery test evidence", receiptCode: "PR-1", items }), (err) => err.statusCode === 400);
});

test("order fingerprint changes when quantity/price changes, ignores input line order", () => {
  const first = orderFingerprint(order);
  order.purchaseOrderItems[0].receivedQty = 1;
  assert.notEqual(orderFingerprint(order), first);
  order.purchaseOrderItems.push({ ...order.purchaseOrderItems[0], id: businessId });
  const two = orderFingerprint(order);
  order.purchaseOrderItems.reverse();
  assert.equal(orderFingerprint(order), two);
});

test("signed receipt preview preserves the actual delivery time and supplier document reference", async () => {
  const receivedAt = "2026-10-01T08:15:00+07:00";
  const result = await service.preview(businessId, "auth", id, {
    receiptCode: "PR-EVIDENCE", receivedAt, deliveryReference: "PG-NCC-002", deliveryNote: "Six units still pending",
    items: [{ poItemId: id, receivedQty: 4, actualCost: "10" }],
  });
  const draft = verifyDraft(result.draftToken, businessId, "auth", id);
  assert.equal(draft.receipt.deliveryReference, "PG-NCC-002");
  assert.equal(draft.receipt.receivedAt, new Date(receivedAt).toISOString());
  assert.equal(draft.receipt.deliveryNote, "Six units still pending");
});

test("a photo-only receipt preview signs the exact photo manifest without requiring handwritten reference", async () => {
  const photoManifest = [{ name: "delivery.png", size: 100, sha256: "a".repeat(64) }];
  const preview = await service.preview(businessId, "auth", id, { receiptCode: "PR-PHOTO", photoManifest, items: [{ poItemId: id, receivedQty: 1, actualCost: "10" }] });
  const draft = verifyDraft(preview.draftToken, businessId, "auth", id);
  assert.equal(draft.receipt.deliveryReference, null);
  assert.deepEqual(draft.receipt.photoManifest, photoManifest);
});

test("receipt previews permit deferred payments under the revised policy and bind it into the signed fingerprint", async () => {
  Object.assign(order, { paymentPolicy: "FULL_ON_RECEIPT", maxPayments: null });
  const receipt = { receiptCode: "PR-FULL", deliveryReference: "PG-FULL", paidAmount: "0", items: [{ poItemId: id, receivedQty: 4, actualCost: "10" }] };
  const unpaid = await service.preview(businessId, "auth", id, receipt);
  assert.equal(unpaid.debtAmount, "40.00");
  const preview = await service.preview(businessId, "auth", id, { ...receipt, paidAmount: "40", initialPayment: { paidAt: new Date().toISOString(), paymentReference: "BR-FULL" } });
  const signed = verifyDraft(preview.draftToken, businessId, "auth", id);
  Object.assign(order, { paymentPolicy: "INSTALLMENTS", maxPayments: 2 });
  assert.notEqual(signed.orderFingerprint, orderFingerprint(order));
});

test("preview signs a 5.6-million carton receipt paid five million with 600k debt, rejecting below-threshold amounts", async () => {
  Object.assign(order, { paymentPolicy: "FULL_ON_RECEIPT", maxPayments: null });
  order.purchaseOrderItems[0].orderedQty = 100;
  const input = {
    receiptCode: "PR-PARTIAL", deliveryReference: "PG-PARTIAL", paidAmount: "5000000",
    initialPayment: { paidAt: new Date().toISOString(), paymentReference: "TEST-CASH" },
    items: [{ poItemId: id, purchaseUnit: "Thùng", purchaseQty: 2, unitsPerPurchase: 20, purchasePrice: "2800000" }],
  };
  for (const paidAmount of ["1000", "10000", "20000", "499999"]) {
    await assert.rejects(service.preview(businessId, "auth", id, { ...input, paidAmount }), e => e.statusCode === 400);
  }
  const preview = await service.preview(businessId, "auth", id, input);
  assert.equal(preview.totalAmount, "5600000.00");
  assert.equal(preview.debtAmount, "600000.00");
  assert.equal(verifyDraft(preview.draftToken, businessId, "auth", id).receipt.paidAmount, "5000000.00");
});

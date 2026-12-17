const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");

const businessId = "11111111-1111-4111-8111-111111111111";
const receiptId = "22222222-2222-4222-8222-222222222222";
const itemId = "33333333-3333-4333-8333-333333333333";
const supplierId = "44444444-4444-4444-8444-444444444444";
const poItemId = "55555555-5555-4555-8555-555555555555";

let line; let policies; let updates; let offers;
const db = {
  purchaseReceiptItem: {
    findFirst: async () => line,
    findMany: async () => (line ? [line] : []),
    update: async ({ data }) => { updates.push(data); return { id: line.id, lotItemId: line.lotItemId, ...data }; },
  },
  supplierReturnPolicy: { findMany: async () => policies },
  productLotItem: { findMany: async () => [{ id: "lot-1", variantId: "v-1" }] },
  supplierProduct: { findMany: async () => offers },
  $transaction: async (work) => work(db),
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };

const { parseReturnTerms, returnTermsJson, termsFromPolicy, lineTerms } = require("../src/modules/purchases/return-terms.ts");
const { lotReturnTerms } = require("../src/modules/purchases/lot-return-terms.ts");
const { receiptInput } = require("../src/modules/purchases/purchases.input.ts");
const { PurchasesWriteService } = require("../src/modules/purchases/purchases-write.service.ts");

beforeEach(() => { line = null; policies = []; updates = []; offers = []; });

const NOT_STATED = { nearExpiryReturnable: null, nearExpiryRefundPct: null, nearExpiryMinDays: null, nearExpiryMaxDays: null, nearExpiryMinOrderQty: null };
const policy = (over = {}) => ({
  returnable: true, refundPct: new Prisma.Decimal(50), minDaysLeft: 14, maxDaysLeft: 30, minOrderQty: null, maxReturnQty: null, returnCycle: null, scope: "SKU", ...over,
});

test("stated terms: yes needs a 0-100% refund and, when given, a window min <= max; no carries nothing else", () => {
  assert.equal(parseReturnTerms({}), undefined);
  const yes = parseReturnTerms({ nearExpiryReturnable: true, nearExpiryRefundPct: "45.5", nearExpiryMinDays: 14, nearExpiryMaxDays: 30 });
  assert.deepEqual(returnTermsJson(yes), { nearExpiryReturnable: true, nearExpiryRefundPct: 45.5, nearExpiryMinDays: 14, nearExpiryMaxDays: 30, nearExpiryMinOrderQty: null });
  assert.equal(parseReturnTerms({ nearExpiryReturnable: true, nearExpiryRefundPct: 0 }).nearExpiryMinDays, null, "the window may be left to the policy");
  assert.deepEqual(parseReturnTerms({ nearExpiryReturnable: false }), { ...NOT_STATED, nearExpiryReturnable: false });
  assert.deepEqual(parseReturnTerms({ nearExpiryReturnable: null, nearExpiryRefundPct: null }), NOT_STATED);
  for (const bad of [
    { nearExpiryReturnable: true },
    { nearExpiryReturnable: true, nearExpiryRefundPct: 101 },
    { nearExpiryReturnable: true, nearExpiryRefundPct: "-1" },
    { nearExpiryReturnable: true, nearExpiryRefundPct: "12.345" },
    { nearExpiryReturnable: true, nearExpiryRefundPct: 10, nearExpiryMinDays: 30, nearExpiryMaxDays: 14 },
    { nearExpiryReturnable: true, nearExpiryRefundPct: 10, nearExpiryMinDays: 14 },
    { nearExpiryReturnable: true, nearExpiryRefundPct: 10, nearExpiryMinDays: -1, nearExpiryMaxDays: 3 },
    { nearExpiryReturnable: false, nearExpiryRefundPct: 30 },
    { nearExpiryReturnable: false, nearExpiryMinDays: 1, nearExpiryMaxDays: 3 },
    { nearExpiryReturnable: "yes" },
  ]) assert.throws(() => parseReturnTerms(bad), (err) => err.statusCode === 400, JSON.stringify(bad));
});

test("receiving applies the policy as it stands: a line ordered below its minimum order is not returnable, and keeps why", () => {
  assert.deepEqual(termsFromPolicy(undefined, 10), NOT_STATED);
  assert.deepEqual(termsFromPolicy(policy({ returnable: false, refundPct: null, minDaysLeft: null, maxDaysLeft: null }), 10), { ...NOT_STATED, nearExpiryReturnable: false });
  const met = termsFromPolicy(policy({ minOrderQty: 24 }), 24);
  assert.deepEqual(returnTermsJson(met), { nearExpiryReturnable: true, nearExpiryRefundPct: 50, nearExpiryMinDays: 14, nearExpiryMaxDays: 30, nearExpiryMinOrderQty: 24 });
  assert.equal(termsFromPolicy(policy({ minOrderQty: 24 }), 36).nearExpiryReturnable, true, "ordering more is fine");
  assert.deepEqual(termsFromPolicy(policy({ minOrderQty: 24 }), 12), { ...NOT_STATED, nearExpiryReturnable: false, nearExpiryMinOrderQty: 24 });
});

test("a line's own terms win over the policy; a stated yes without a window takes the policy's window", () => {
  const no = { ...NOT_STATED, nearExpiryReturnable: false };
  assert.equal(lineTerms(no, policy(), 100), no);
  const yes = parseReturnTerms({ nearExpiryReturnable: true, nearExpiryRefundPct: 70 });
  assert.deepEqual([lineTerms(yes, policy(), 1).nearExpiryMinDays, lineTerms(yes, policy(), 1).nearExpiryMaxDays], [14, 30]);
  assert.equal(lineTerms(yes, undefined, 1).nearExpiryMinDays, null);
  assert.equal(lineTerms(undefined, policy({ minOrderQty: 12 }), 6).nearExpiryReturnable, false);
});

test("receipt lines read optional return terms; leaving them out defers to the policy", () => {
  const base = { poItemId, receivedQty: 2, actualCost: "10", lotNumber: "L1", expirationDate: "2099-01-01" };
  const input = receiptInput({ deliveryReference: "Delivery test evidence", receiptCode: "PN-1", items: [base, { ...base, nearExpiryReturnable: true, nearExpiryRefundPct: 60, nearExpiryMinDays: 7, nearExpiryMaxDays: 20 }] });
  assert.equal(input.items[0].returnTerms, undefined);
  assert.equal(input.items[1].returnTerms.nearExpiryRefundPct.toNumber(), 60);
  assert.equal(input.items[1].returnTerms.nearExpiryMaxDays, 20);
  assert.throws(() => receiptInput({ deliveryReference: "Delivery test evidence", receiptCode: "PN-1", items: [{ ...base, nearExpiryReturnable: true }] }), (err) => err.statusCode === 400);
});

const receiptLine = (terms) => ({
  id: itemId, lotItemId: "lot-1", variantId: "v-1",
  nearExpiryReturnable: null, nearExpiryRefundPct: null, nearExpiryMinDays: null, nearExpiryMaxDays: null, nearExpiryMinOrderQty: null, ...terms,
  poItem: { orderedQty: 24 },
  receipt: { id: receiptId, deliveryReference: "Delivery test evidence", receiptCode: "PN-1", receivedAt: new Date("2026-11-01T03:00:00Z"), supplier: { id: supplierId, name: "NCC A", isActive: true } },
});

test("a lot's terms come from its latest receipt line, else the supplier's current policy, else nothing", async () => {
  assert.equal((await lotReturnTerms(businessId, "lot-1")).source, "NONE");

  line = receiptLine({ nearExpiryReturnable: true, nearExpiryRefundPct: new Prisma.Decimal("35"), nearExpiryMinDays: 10, nearExpiryMaxDays: 40 });
  const recorded = await lotReturnTerms(businessId, "lot-1");
  assert.deepEqual(
    [recorded.source, recorded.returnable, recorded.refundPct, recorded.minDaysLeft, recorded.maxDaysLeft, recorded.orderedQty],
    ["RECEIPT", true, 35, 10, 40, 24],
  );
  assert.equal(recorded.supplier.name, "NCC A");
  assert.equal(recorded.receipt.code, "PN-1");

  line = receiptLine({ nearExpiryReturnable: false, nearExpiryMinOrderQty: 36 });
  const short = await lotReturnTerms(businessId, "lot-1");
  assert.deepEqual([short.source, short.returnable, short.minOrderQty, short.minDaysLeft], ["RECEIPT", false, 36, null]);

  // Received before terms were kept: the supplier's policy answers for it, with the order condition checked.
  line = receiptLine({});
  policies = [{ supplierId, variantId: null, returnable: true, refundPct: new Prisma.Decimal("50"), minDaysLeft: 14, maxDaysLeft: 30, minOrderQty: null, maxReturnQty: null, returnCycle: null }];
  const fallback = await lotReturnTerms(businessId, "lot-1");
  assert.deepEqual([fallback.source, fallback.returnable, fallback.refundPct, fallback.maxDaysLeft], ["POLICY", true, 50, 30]);

  policies = [{ ...policies[0], variantId: "v-1", minOrderQty: 48 }];
  assert.deepEqual([(await lotReturnTerms(businessId, "lot-1")).returnable, (await lotReturnTerms(businessId, "lot-1")).minOrderQty], [false, 48]);

  // No receipt: the SKU's preferred supplier in the catalog, with its policy (no order to check the minimum against).
  line = null;
  offers = [{ variantId: "v-1", isPreferred: true, supplier: { id: supplierId, name: "NCC A", isActive: true } }];
  policies = [{ supplierId, variantId: "v-1", returnable: true, refundPct: new Prisma.Decimal("30"), minDaysLeft: 10, maxDaysLeft: 20, minOrderQty: 48, maxReturnQty: null, returnCycle: null }];
  const catalog = await lotReturnTerms(businessId, "lot-1");
  assert.deepEqual([catalog.supplierFrom, catalog.supplier.name, catalog.receipt, catalog.source, catalog.returnable, catalog.refundPct], ["CATALOG", "NCC A", null, "POLICY", true, 30]);
  offers = [{ variantId: "v-1", isPreferred: false, supplier: { id: supplierId, name: "NCC A", isActive: true } }, { variantId: "v-1", isPreferred: false, supplier: { id: "s-2", name: "NCC B", isActive: true } }];
  assert.equal((await lotReturnTerms(businessId, "lot-1")).supplier, null, "two suppliers and none preferred: unknown");
  offers = [];

  line = receiptLine({});
  policies = [];
  const unknown = await lotReturnTerms(businessId, "lot-1");
  assert.deepEqual([unknown.source, unknown.returnable, unknown.refundPct], ["NONE", null, null]);
  assert.equal(unknown.supplier.id, supplierId);
});

test("the terms of a received lot line can be changed later, and only those of a received lot line", async () => {
  const service = new PurchasesWriteService();
  line = { id: itemId, lotItemId: "lot-1", receipt: { status: "RECEIVED" } };
  const saved = await service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: true, nearExpiryRefundPct: 70, nearExpiryMinDays: 5, nearExpiryMaxDays: 25 });
  assert.equal(saved.nearExpiryReturnable, true);
  assert.equal(updates[0].nearExpiryRefundPct.toNumber(), 70);
  assert.deepEqual([updates[0].nearExpiryMinDays, updates[0].nearExpiryMaxDays, updates[0].nearExpiryMinOrderQty], [5, 25, null]);

  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, {}), (err) => err.statusCode === 400);
  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: false, receivedQty: 3 }), (err) => err.statusCode === 400);
  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: false, nearExpiryMinOrderQty: 3 }), (err) => err.statusCode === 400);
  line = { id: itemId, lotItemId: null, receipt: { status: "RECEIVED" } };
  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: false }), (err) => err.statusCode === 400);
  line = { id: itemId, lotItemId: "lot-1", receipt: { status: "CANCELLED" } };
  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: false }), (err) => err.statusCode === 409);
  line = null;
  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: false }), (err) => err.statusCode === 404);
  assert.equal(updates.length, 1);
});

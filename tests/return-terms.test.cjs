const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");

const businessId = "11111111-1111-4111-8111-111111111111";
const receiptId = "22222222-2222-4222-8222-222222222222";
const itemId = "33333333-3333-4333-8333-333333333333";
const supplierId = "44444444-4444-4444-8444-444444444444";
const poItemId = "55555555-5555-4555-8555-555555555555";

let line; let catalog; let updates;
const db = {
  purchaseReceiptItem: {
    findFirst: async () => line,
    update: async ({ data }) => { updates.push(data); return { id: line.id, lotItemId: line.lotItemId, ...data }; },
  },
  supplierProduct: { findMany: async () => catalog },
  $transaction: async (work) => work(db),
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };

const { parseReturnTerms, returnTermsJson, termsOrCatalog } = require("../src/modules/purchases/return-terms.ts");
const { lotReturnTerms } = require("../src/modules/purchases/lot-return-terms.ts");
const { receiptInput } = require("../src/modules/purchases/purchases.input.ts");
const { PurchasesWriteService } = require("../src/modules/purchases/purchases-write.service.ts");

beforeEach(() => { line = null; catalog = []; updates = []; });

test("return terms: yes needs a 0-100% refund, no or not stated carries none, nothing sent keeps what is there", () => {
  assert.equal(parseReturnTerms({}), undefined);
  const yes = parseReturnTerms({ nearExpiryReturnable: true, nearExpiryRefundPct: "45.5" });
  assert.equal(yes.nearExpiryReturnable, true);
  assert.equal(yes.nearExpiryRefundPct.toFixed(2), "45.50");
  assert.deepEqual(returnTermsJson(yes), { nearExpiryReturnable: true, nearExpiryRefundPct: 45.5 });
  assert.deepEqual(parseReturnTerms({ nearExpiryReturnable: true, nearExpiryRefundPct: 0 }).nearExpiryRefundPct.toNumber(), 0);
  assert.deepEqual(parseReturnTerms({ nearExpiryReturnable: false }), { nearExpiryReturnable: false, nearExpiryRefundPct: null });
  assert.deepEqual(parseReturnTerms({ nearExpiryReturnable: null, nearExpiryRefundPct: null }), { nearExpiryReturnable: null, nearExpiryRefundPct: null });
  for (const bad of [
    { nearExpiryReturnable: true },
    { nearExpiryReturnable: true, nearExpiryRefundPct: 101 },
    { nearExpiryReturnable: true, nearExpiryRefundPct: "-1" },
    { nearExpiryReturnable: true, nearExpiryRefundPct: "12.345" },
    { nearExpiryReturnable: false, nearExpiryRefundPct: 30 },
    { nearExpiryReturnable: "yes" },
  ]) assert.throws(() => parseReturnTerms(bad), (err) => err.statusCode === 400, JSON.stringify(bad));
});

test("a line's own terms win over the catalog, and nothing known means not stated", () => {
  const own = { nearExpiryReturnable: false, nearExpiryRefundPct: null };
  const fromCatalog = { nearExpiryReturnable: true, nearExpiryRefundPct: new Prisma.Decimal(50) };
  assert.equal(termsOrCatalog(own, fromCatalog), own);
  assert.equal(termsOrCatalog(undefined, fromCatalog), fromCatalog);
  assert.deepEqual(termsOrCatalog(undefined, undefined), { nearExpiryReturnable: null, nearExpiryRefundPct: null });
});

test("receipt lines read optional return terms; leaving them out defers to the catalog", () => {
  const base = { poItemId, receivedQty: 2, actualCost: "10", lotNumber: "L1", expirationDate: "2099-01-01" };
  const input = receiptInput({ receiptCode: "PN-1", items: [base, { ...base, nearExpiryReturnable: true, nearExpiryRefundPct: 60 }] });
  assert.equal(input.items[0].returnTerms, undefined);
  assert.equal(input.items[1].returnTerms.nearExpiryRefundPct.toNumber(), 60);
  assert.throws(() => receiptInput({ receiptCode: "PN-1", items: [{ ...base, nearExpiryReturnable: true }] }), (err) => err.statusCode === 400);
});

const receiptLine = (terms) => ({
  id: itemId, variantId: "v-1", nearExpiryReturnable: null, nearExpiryRefundPct: null, ...terms,
  receipt: { id: receiptId, receiptCode: "PN-1", receivedAt: new Date("2026-11-01T03:00:00Z"), supplier: { id: supplierId, name: "NCC A", isActive: true } },
});

test("a lot's terms come from its latest receipt line, else the supplier's current catalog, else nothing", async () => {
  assert.deepEqual(await lotReturnTerms(businessId, "lot-1"), { supplier: null, receipt: null, returnable: null, refundPct: null, source: "NONE" });

  line = receiptLine({ nearExpiryReturnable: true, nearExpiryRefundPct: new Prisma.Decimal("35") });
  catalog = [{ variantId: "v-1", nearExpiryReturnable: false, nearExpiryRefundPct: null }];
  const recorded = await lotReturnTerms(businessId, "lot-1");
  assert.equal(recorded.source, "RECEIPT");
  assert.equal(recorded.returnable, true);
  assert.equal(recorded.refundPct, 35);
  assert.equal(recorded.supplier.name, "NCC A");
  assert.equal(recorded.receipt.code, "PN-1");

  line = receiptLine({ nearExpiryReturnable: false });
  assert.deepEqual([(await lotReturnTerms(businessId, "lot-1")).source, (await lotReturnTerms(businessId, "lot-1")).returnable], ["RECEIPT", false]);

  // Received before terms were kept: the supplier's catalog answers for it.
  line = receiptLine({});
  catalog = [{ variantId: "v-1", nearExpiryReturnable: true, nearExpiryRefundPct: new Prisma.Decimal("50") }];
  const fallback = await lotReturnTerms(businessId, "lot-1");
  assert.deepEqual([fallback.source, fallback.returnable, fallback.refundPct], ["CATALOG", true, 50]);

  catalog = [];
  const unknown = await lotReturnTerms(businessId, "lot-1");
  assert.deepEqual([unknown.source, unknown.returnable, unknown.refundPct], ["NONE", null, null]);
  assert.equal(unknown.supplier.id, supplierId);
});

test("the terms of a received lot line can be changed later, and only those of a received lot line", async () => {
  const service = new PurchasesWriteService();
  line = { id: itemId, lotItemId: "lot-1", receipt: { status: "RECEIVED" } };
  const saved = await service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: true, nearExpiryRefundPct: 70 });
  assert.equal(saved.nearExpiryReturnable, true);
  assert.equal(updates[0].nearExpiryRefundPct.toNumber(), 70);

  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, {}), (err) => err.statusCode === 400);
  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: false, receivedQty: 3 }), (err) => err.statusCode === 400);
  line = { id: itemId, lotItemId: null, receipt: { status: "RECEIVED" } };
  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: false }), (err) => err.statusCode === 400);
  line = { id: itemId, lotItemId: "lot-1", receipt: { status: "CANCELLED" } };
  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: false }), (err) => err.statusCode === 409);
  line = null;
  await assert.rejects(service.updateReturnTerms(businessId, receiptId, itemId, { nearExpiryReturnable: false }), (err) => err.statusCode === 404);
  assert.equal(updates.length, 1);
});

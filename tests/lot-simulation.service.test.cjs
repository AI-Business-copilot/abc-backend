const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");

const businessId = "11111111-1111-4111-8111-111111111111";
const lotItemId = "22222222-2222-4222-8222-222222222222";
const supplier = { id: "33333333-3333-4333-8333-333333333333", name: "NCC A", isActive: true };

let receiptLine;
let lotTracking;
// Today is 2026-12-04; the lot expires in 20 days, so with the default 30-day handling mark it is already past it.
const item = () => ({
  variantId: "v-1", expirationDate: new Date("2026-12-24T00:00:00Z"), status: "HEALTHY", lot: { lotNumber: "L1" },
  variant: { sku: "KEM-1", basePrice: new Prisma.Decimal(100), costPrice: new Prisma.Decimal(60), template: { name: "Kem dưỡng", hasLotTracking: lotTracking } },
});
const db = {
  $queryRaw: async () => [{ today: "2026-12-04" }],
  productLotItem: {
    findFirst: async () => item(),
    findMany: async () => [{ id: lotItemId, expirationDate: new Date("2026-12-24T00:00:00Z"), lot: { lotNumber: "L1" }, inventoryBalances: [{ quantityOnHand: 32, damagedQuantity: 2 }] }],
  },
  aiInsightSettings: { findUnique: async () => null },
  skuExpiryThreshold: { findMany: async () => [] },
  purchaseReceiptItem: { findFirst: async () => receiptLine },
  supplierProduct: { findMany: async () => [] },
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };

const { getLotSimulation } = require("../src/modules/business-data/profit-simulation.service.ts");

const line = (terms) => ({
  id: "item-1", variantId: "v-1", nearExpiryReturnable: null, nearExpiryRefundPct: null, ...terms,
  receipt: { id: "receipt-1", receiptCode: "PN-1", receivedAt: new Date("2026-06-01T03:00:00Z"), supplier },
});

beforeEach(() => { receiptLine = null; lotTracking = true; });

test("a lot past its handling mark gets only what returning it now comes to, on the terms it was bought on", async () => {
  receiptLine = line({ nearExpiryReturnable: true, nearExpiryRefundPct: new Prisma.Decimal(50) });
  const sim = await getLotSimulation(businessId, { lotItemId });
  assert.equal(sim.status, "AT_MARK");
  assert.equal(sim.handling, "RETURN");
  assert.deepEqual(sim.returnTerms, { returnable: true, refundPct: 50, source: "RECEIPT", supplierName: "NCC A", receiptId: "receipt-1", receiptCode: "PN-1" });
  assert.equal(sim.lot.quantity, 30, "damaged units are not counted");
  assert.deepEqual(sim.now, { revenue: 0, discountGiven: 0, refund: 900, writeOff: 900, result: -900 });
  assert.equal(sim.markDate, "2026-11-24");
});

test("a lot with no stated terms is quarantined and loses all of its cost", async () => {
  receiptLine = line({});
  const sim = await getLotSimulation(businessId, { lotItemId });
  assert.equal(sim.status, "AT_MARK");
  assert.equal(sim.handling, "QUARANTINE");
  assert.deepEqual([sim.returnTerms.source, sim.returnTerms.returnable, sim.returnTerms.refundPct], ["NONE", null, null]);
  assert.deepEqual([sim.now.refund, sim.now.writeOff, sim.now.result], [0, 1800, -1800]);
});

test("a lot that cannot be simulated still says how it is handled at the mark", async () => {
  lotTracking = false;
  receiptLine = line({ nearExpiryReturnable: false });
  const sim = await getLotSimulation(businessId, { lotItemId });
  assert.equal(sim.status, "UNAVAILABLE");
  assert.equal(sim.handling, "QUARANTINE");
  assert.equal(sim.returnTerms.returnable, false);
});

test("a lot whose product row is gone answers 404 instead of failing", async () => {
  const original = db.productLotItem.findFirst;
  db.productLotItem.findFirst = async () => ({ ...item(), variant: { ...item().variant, template: null } });
  try {
    await assert.rejects(getLotSimulation(businessId, { lotItemId }), (err) => err.statusCode === 404);
  } finally {
    db.productLotItem.findFirst = original;
  }
});

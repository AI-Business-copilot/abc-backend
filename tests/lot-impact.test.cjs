const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");

const d = (value) => new Prisma.Decimal(value);
const at = (day, hour = 10) => new Date(`${day}T${String(hour - 7).padStart(2, "0")}:00:00.000Z`);
// One database for the transaction and for the shared reads of the lots' handling.
const db = {
  $queryRaw: async () => [{ today: "2026-12-06" }],
  aiInsightSettings: { findUnique: async () => null },
  skuExpiryThreshold: { findMany: async () => [] },
  // The receipt cost of lot-b stands in for the slip that has none.
  purchaseReceiptItem: { findMany: async ({ select }) => (select.actualCost && !select.receipt ? [{ lotItemId: "lot-b", actualCost: d(40000) }] : []) },
  supplierReturnPolicy: { findMany: async () => [] },
  supplierProduct: { findMany: async () => [] },
  scrapOrder: { findMany: async () => [
    // Current period: 6 units at 20.000, 20.000 compensated.
    { id: "s1", variantId: "v1", lotItemId: "lot-a", scrapQty: 6, unitCost: d(20000), totalLossValue: d(120000), compensatedAmount: d(20000), approvedAt: at("2026-12-03") },
    // Previous period, with no stored total: quantity × unit cost.
    { id: "s2", variantId: "v2", lotItemId: null, scrapQty: 2, unitCost: d(15000), totalLossValue: null, compensatedAmount: null, approvedAt: at("2026-11-28") },
    // Approved before the window: left out.
    { id: "s3", variantId: "v1", lotItemId: null, scrapQty: 9, unitCost: d(1000), totalLossValue: null, compensatedAmount: null, approvedAt: at("2026-11-20") },
  ] },
  vendorReturnItem: { findMany: async ({ where }) => (where.return?.createdAt ? [
    // Current period: one slip with its cost stored, one older slip whose cost comes from the lot's receipt.
    { lotItemId: "lot-b", returnId: "vr1", variantId: "v1", returnQty: 30, returnUnitPrice: d(20000), unitCost: d(40000), return: { createdAt: at("2026-12-02") } },
    { lotItemId: "lot-b", returnId: "vr2", variantId: "v1", returnQty: 20, returnUnitPrice: d(20000), unitCost: null, return: { createdAt: at("2026-12-04") } },
    // Previous period, no lot and no stored cost: the SKU's cost.
    { lotItemId: null, returnId: "vr0", variantId: "v2", returnQty: 4, returnUnitPrice: d(15000), unitCost: null, return: { createdAt: at("2026-11-26") } },
  ] : []) },
  lotQuarantineEvent: { findMany: async () => [
    { lotItemId: "lot-b", quantity: 5, reason: "DEFECTIVE" },
    { lotItemId: "lot-b", quantity: 3, reason: "NEAR_EXPIRY" },
  ] },
  productLotItem: { findMany: async ({ select }) => {
    if (select.inventoryBalances) return [
      { id: "lot-a", variantId: "v1", expirationDate: new Date("2026-12-01T00:00:00Z"), status: "QUARANTINED", quarantineQty: 0, quarantineDefectiveQty: null, inventoryBalances: [{ quantityOnHand: 0, damagedQuantity: 0 }] },
      { id: "lot-b", variantId: "v1", expirationDate: new Date("2026-12-31T00:00:00Z"), status: "WARNING", quarantineQty: 8, quarantineDefectiveQty: 5, inventoryBalances: [{ quantityOnHand: 20, damagedQuantity: 0 }] },
      { id: "lot-c", variantId: "v2", expirationDate: new Date("2027-12-31T00:00:00Z"), status: "HEALTHY", quarantineQty: null, quarantineDefectiveQty: null, inventoryBalances: [{ quantityOnHand: 40, damagedQuantity: 0 }] },
    ];
    if (select.lot) return [
      { id: "lot-a", variantId: "v1", expirationDate: new Date("2026-12-01T00:00:00Z"), lot: { lotNumber: "L-A" } },
      { id: "lot-b", variantId: "v1", expirationDate: new Date("2026-12-31T00:00:00Z"), lot: { lotNumber: "L-B" } },
      { id: "lot-c", variantId: "v2", expirationDate: new Date("2027-12-31T00:00:00Z"), lot: { lotNumber: "L-C" } },
    ];
    // The lots that still hold goods and may have stopped selling.
    return [{ id: "lot-b" }, { id: "lot-c" }];
  } },
  productVariant: { findMany: async () => [
    { id: "v1", sku: "KEM-1", costPrice: d(42000), templateId: "p1", template: { name: "Kem dưỡng" } },
    { id: "v2", sku: "SRM-1", costPrice: d(30000), templateId: "p2", template: { name: "Sữa rửa mặt" } },
  ] },
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };

const { loadLotImpact, scrapLoss, shopDay } = require("../src/modules/business-data/lot-impact.ts");
const ranges = { current: { from: "2026-12-01", to: "2026-12-06" }, previous: { from: "2026-11-25", to: "2026-11-30" } };

test("only approved scrap orders are a loss, at their cost less what was compensated, on the shop's day", async () => {
  assert.equal(scrapLoss({ scrapQty: 3, unitCost: d(1000), totalLossValue: null, compensatedAmount: d(5000) }).toFixed(2), "0.00", "never below zero");
  assert.equal(shopDay(new Date("2026-11-30T18:00:00Z")), "2026-12-01", "01:00 in Vietnam is the next day");
  const impact = await loadLotImpact(db, "biz-1", ranges);
  assert.deepEqual(impact.loss, { current: { units: 6, value: "100000.00", orders: 1 }, previous: { units: 2, value: "30000.00", orders: 1 } });
  const byId = Object.fromEntries(impact.products.map((product) => [product.productId, product]));
  assert.deepEqual(byId.p1.loss.current, { units: 6, value: "100000.00", orders: 1 });
  assert.deepEqual(byId.p2.loss.previous, { units: 2, value: "30000.00", orders: 1 });
});

test("returns to the supplier count both what the goods cost and what is refunded, on the day of the slip", async () => {
  const impact = await loadLotImpact(db, "biz-1", ranges);
  assert.deepEqual(impact.vendorReturn.current, { units: 50, cost: "2000000.00", refund: "1000000.00", loss: "1000000.00", slips: 2, estimatedLines: 1 });
  assert.deepEqual(impact.vendorReturn.previous, { units: 4, cost: "120000.00", refund: "60000.00", loss: "60000.00", slips: 1, estimatedLines: 1 });
  const byId = Object.fromEntries(impact.products.map((product) => [product.productId, product]));
  assert.equal(byId.p1.vendorReturn.current.loss, "1000000.00");
  assert.equal(byId.p2.vendorReturn.previous.loss, "60000.00");
  assert.equal(impact.products[0].productId, "p1", "the product that lost most comes first");
});

test("each product lists the lots that stopped selling or were returned, quarantined or destroyed in the period", async () => {
  const impact = await loadLotImpact(db, "biz-1", ranges);
  const kem = impact.products.find((product) => product.productId === "p1");
  assert.equal(kem.productName, "Kem dưỡng");
  const [a, b] = kem.lots;
  // Destroyed in the period; its mark (01/11) fell before the window, so it is not said to have stopped selling in it.
  assert.deepEqual([a.lotNumber, a.stoppedOn, a.expired, a.scrapped], ["L-A", null, true, { quantity: 6, value: "100000.00" }]);
  assert.deepEqual([b.lotNumber, b.stoppedOn, b.expired, b.returned, b.quarantined], ["L-B", "2026-12-01", false, { quantity: 50, slips: 2, cost: "2000000.00", refund: "1000000.00" }, { quantity: 8, defective: 5 }]);
  // What can still go back today: none, since the lot's terms are not stated in this mock.
  assert.deepEqual(b.now, { stock: 20, returnable: 0, deadline: null });
  // A lot far from its mark, with nothing done to it, is not mentioned.
  assert.deepEqual(impact.products.find((product) => product.productId === "p2").lots, []);
});

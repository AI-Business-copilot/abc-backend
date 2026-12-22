const { test } = require("node:test");
const assert = require("node:assert/strict");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const { calculateInventoryCost, postInventoryCost, lockCostVariants, assertOpeningStockAllowed } = require("../src/modules/inventory/inventory-cost.ts");
const D = value => new Prisma.Decimal(value);
const businessId = "11111111-1111-4111-8111-111111111111";
const variantId = "22222222-2222-4222-8222-222222222222";
const documentId = "33333333-3333-4333-8333-333333333333";

function fixture(buckets = {}, costPrice = 0) {
  const variant = { id: variantId, costPrice: D(costPrice) };
  const sums = { quantityOnHand: 0, damagedQuantity: 0, heldQuantity: 0, ...buckets };
  const events = [], locks = [];
  const tx = {
    $queryRaw: async (parts, business, id) => { assert.equal(business, businessId); locks.push(id); return [{ id }]; },
    productVariant: { findFirst: async ({ where }) => where.id === variantId && where.businessId === businessId ? variant : null, update: async ({ data }) => Object.assign(variant, data) },
    inventoryBalance: { aggregate: async ({ where }) => { assert.deepEqual(where, { businessId, variantId }); return { _sum: { ...sums } }; } },
    inventoryCostEvent: { create: async ({ data }) => { events.push(data); return data; } },
    inventoryLedger: { findFirst: async () => null },
  };
  const post = async (quantityChanged, valueChanged, referenceDocType = "PURCHASE_RECEIPT") => {
    const result = await postInventoryCost(tx, { businessId, variantId, quantityChanged, valueChanged, referenceDocType, referenceDocId: documentId });
    sums.quantityOnHand += quantityChanged;
    return result;
  };
  return { tx, variant, sums, events, locks, post };
}

test("two different receipts then a sale reconcile inventory, COGS and supplier credit independently", async () => {
  const f = fixture();
  await f.post(10, 100000);
  await f.post(10, 200000);
  assert.equal(f.variant.costPrice.toFixed(2), "15000.00");
  const sale = await f.post(-4, undefined, "ORDER");
  assert.equal(sale.valueChanged.toFixed(2), "-60000.00");
  assert.equal(D(100000).plus(sale.valueChanged).toFixed(2), "40000.00");
  assert.equal(sale.valueAfter.toFixed(2), "240000.00");
  const returned = await f.post(-2, undefined, "VENDOR_RETURN");
  assert.equal(returned.valueChanged.toFixed(2), "-30000.00");
  assert.equal(returned.valueAfter.toFixed(2), "210000.00");
  assert.equal(returned.valueChanged.negated().minus(24000).toFixed(2), "6000.00");
  assert.equal(f.events.length, 4);
  assert.ok(f.events.every(event => event.valueBefore.plus(event.valueChanged).eq(event.valueAfter)));
});

test("restoring the original sale snapshot after a newer receipt recalculates current AVCO", async () => {
  const f = fixture();
  await f.post(10, 100000);
  const sale = await f.post(-4, undefined, "ORDER");
  await f.post(4, 80000);
  const restored = await f.post(4, sale.valueChanged.negated(), "ORDER_CANCEL");
  assert.equal(restored.quantityAfter, 14);
  assert.equal(restored.valueAfter.toFixed(2), "180000.00");
  assert.equal(restored.costAfter.toFixed(12), "12857.142857142857");
  assert.equal(sale.unitCost.toFixed(2), "10000.00", "old COGS snapshot remains unchanged");
});

test("owned stock includes damaged and held buckets until actual disposal", async () => {
  const f = fixture({ quantityOnHand: 5, damagedQuantity: 3, heldQuantity: 2 }, 10000);
  const receipt = await f.post(10, 200000);
  assert.equal(receipt.quantityBefore, 10);
  assert.equal(receipt.costAfter.toFixed(2), "15000.00");
  const disposal = calculateInventoryCost(20, receipt.costAfter, -2);
  assert.equal(disposal.valueChanged.toFixed(2), "-30000.00");
  assert.equal(disposal.valueAfter.toFixed(2), "270000.00");
});

test("indivisible package amounts retain every cent through partial and final issues", async () => {
  const f = fixture();
  await f.post(3, 100);
  const a = await f.post(-1), b = await f.post(-1), c = await f.post(-1);
  assert.equal(a.valueChanged.plus(b.valueChanged).plus(c.valueChanged).toFixed(2), "-100.00");
  assert.equal(c.quantityAfter, 0);
  assert.equal(c.valueAfter.toFixed(2), "0.00");
  assert.equal(f.variant.costPrice.toFixed(2), "0.00");
});

test("large allowed quantities retain the rounded total with twelve cost decimals", () => {
  const row = calculateInventoryCost(0, 0, 2147483647, "999999999999.99");
  assert.equal(row.costAfter.mul(row.quantityAfter).toFixed(2), "999999999999.99");
  assert.equal(calculateInventoryCost(row.quantityAfter, row.costAfter, -row.quantityAfter).valueAfter.toFixed(2), "0.00");
});

test("negative, overflowing and orphaned inventory values are rejected before posting", () => {
  for (const args of [[1, 10, -2], [2147483647, 1, 1], [1, 10, -1, -9], [1, 10, 0, -11]]) {
    assert.throws(() => calculateInventoryCost(...args), error => error.statusCode === 409);
  }
});

test("SKU locking is tenant scoped, sorted, and opening stock is blocked after operational movements", async () => {
  const f = fixture();
  await lockCostVariants(f.tx, businessId, [variantId, documentId, variantId]);
  assert.deepEqual(f.locks, [variantId, documentId].sort());
  f.tx.inventoryLedger.findFirst = async ({ where }) => { assert.equal(where.transactionType.not, "OPENING_STOCK"); return { id: documentId }; };
  await assert.rejects(assertOpeningStockAllowed(f.tx, businessId, variantId), error => error.statusCode === 409);
});

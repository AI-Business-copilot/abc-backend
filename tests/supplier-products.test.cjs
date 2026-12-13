const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const businessId = "11111111-1111-4111-8111-111111111111";
const supplierId = "22222222-2222-4222-8222-222222222222";
const variantId = "33333333-3333-4333-8333-333333333333";
let supplier; let variant; let rows; let calls; let databaseError; let catalog;
const db = {
  $queryRaw: async () => [
    { table_name: "suppliers", column_name: "payment_policy" }, { table_name: "suppliers", column_name: "max_payments" },
    { table_name: "purchase_orders", column_name: "payment_policy" }, { table_name: "purchase_orders", column_name: "max_payments" },
    { table_name: "purchase_receipts", column_name: "payment_count" },
  ],
  supplier: { findFirst: async (args) => { calls.push(["supplier", args]); return supplier; } },
  productVariant: {
    findFirst: async (args) => { calls.push(["variant", args]); return variant; },
    findMany: async (args) => { calls.push(["products", args]); if (databaseError) throw databaseError; return rows; },
    count: async (args) => { calls.push(["count", args]); return rows.length; },
  },
  supplierProduct: {
    findUnique: async (args) => { calls.push(["catalog", args]); return catalog; },
    upsert: async (args) => { calls.push(["save", args]); if (databaseError) throw databaseError; return args.create; },
    updateMany: async (args) => { calls.push(["retire", args]); if (databaseError) throw databaseError; return { count: 1 }; },
  },
  $transaction: async (operation) => operation(db),
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };
const { SupplierProductsService } = require("../src/modules/purchases/supplier-products.service.ts");
const service = new SupplierProductsService();
beforeEach(() => { supplier = { id: supplierId, isActive: true }; variant = { id: variantId }; rows = []; calls = []; databaseError = undefined; catalog = null; });

test("missing supplier product schema reports unavailability for reads and writes", async () => {
  databaseError = new Prisma.PrismaClientKnownRequestError('The table public.supplier_products does not exist.', { code: "P2021", clientVersion: Prisma.prismaVersion.client });
  const unavailable = (err) => err.statusCode === 503 && err.message.includes("chưa được kích hoạt");
  await assert.rejects(service.list(businessId, supplierId, {}), unavailable);
  await assert.rejects(service.list(businessId, supplierId, { kind: "history" }), unavailable);
  await assert.rejects(service.save(businessId, supplierId, { variantId, supplyPrice: "10" }), unavailable);
  await assert.rejects(service.remove(businessId, supplierId, variantId), unavailable);
});

test("other database failures are preserved instead of being hidden as missing setup", async () => {
  for (const [code, message] of [["P2021", "The table public.product_variants does not exist."], ["P2002", "supplier_products unique constraint failed"]]) {
    databaseError = new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: Prisma.prismaVersion.client });
    await assert.rejects(service.list(businessId, supplierId, {}), (err) => err === databaseError);
  }
});

test("foreign or missing suppliers and SKUs cannot be linked or read", async () => {
  supplier = null;
  await assert.rejects(service.list(businessId, supplierId, {}), (err) => err.statusCode === 404);
  await assert.rejects(service.save(businessId, supplierId, { variantId, supplyPrice: "10" }), (err) => err.statusCode === 404);
  assert.deepEqual(calls[0][1].where, { id: supplierId, businessId });
  assert.equal(calls.some(([name]) => name === "products" || name === "save"), false);
  supplier = { id: supplierId, isActive: true }; variant = null;
  await assert.rejects(service.save(businessId, supplierId, { variantId, supplyPrice: "10" }), (err) => err.statusCode === 404);
  assert.deepEqual(calls.at(-1)[1].where, { id: variantId, businessId, isActive: true, template: { businessId, isActive: true } });
});

test("catalog queries page only this supplier's SKU links and preserve exact prices", async () => {
  rows = [{ id: variantId, sku: "SKU", isActive: true, costPrice: new Prisma.Decimal("0.10"),
    template: { name: "Product", hasLotTracking: false }, inventoryBalances: [{ quantityOnHand: 3 }],
    supplierProducts: [{ supplyPrice: new Prisma.Decimal("0.20") }], purchaseReceiptItems: [],
  }];
  const result = await service.list(businessId, supplierId, { page: "2", pageSize: "5", search: "SKU" });
  const args = calls.find(([name]) => name === "products")[1];
  assert.equal(args.where.businessId, businessId);
  assert.deepEqual(args.where.supplierProducts.some, { businessId, supplierId, isActive: true });
  assert.equal(args.skip, 5); assert.equal(args.take, 5);
  assert.deepEqual(calls.find(([name]) => name === "count")[1].where, args.where);
  assert.equal(result.items[0].supplyPrice, "0.20");
  assert.equal(result.items[0].onHand, 3); assert.equal(result.items[0].lastPurchase, null);
});

test("history excludes cancelled receipts and does not invent a catalog entry", async () => {
  rows = [{ id: variantId, sku: "OLD", isActive: false, costPrice: null,
    template: { name: "Old product", hasLotTracking: false }, inventoryBalances: [], supplierProducts: [],
    purchaseReceiptItems: [{ actualCost: new Prisma.Decimal("123.45"), receivedQty: 8,
      receipt: { id: "receipt", receiptCode: "PR", receivedAt: new Date("2026-11-03") } }],
  }];
  const result = await service.list(businessId, supplierId, { kind: "history" });
  const args = calls.find(([name]) => name === "products")[1];
  const scopedReceipts = { businessId, supplierId, status: "RECEIVED" };
  assert.deepEqual(args.where.purchaseReceiptItems.some.receipt, scopedReceipts);
  assert.deepEqual(args.include.purchaseReceiptItems.where.receipt, scopedReceipts);
  assert.equal(args.include.purchaseReceiptItems.take, 1);
  assert.equal(result.items[0].supplyPrice, null);
  assert.equal(result.items[0].lastPurchase.actualCost, "123.45");
  assert.equal(result.items[0].isActive, false);
});

test("updating quoted price and removal are tenant scoped without modifying receipt history", async () => {
  await service.save(businessId, supplierId, { variantId, supplyPrice: "123.45" });
  const saved = calls.find(([name]) => name === "save")[1];
  assert.deepEqual(saved.where.businessId_supplierId_variantId, { businessId, supplierId, variantId });
  assert.equal(saved.update.supplyPrice.toFixed(2), "123.45");
  await service.remove(businessId, supplierId, variantId);
  assert.deepEqual(calls.at(-1), ["retire", { where: { businessId, supplierId, variantId }, data: { isActive: false, isPreferred: false } }]);
});

test("invalid prices, list kinds, pagination and UUIDs fail before database access", async () => {
  for (const supplyPrice of ["-1", "0.001", "10000000000", "NaN", {}]) {
    await assert.rejects(service.save(businessId, supplierId, { variantId, supplyPrice }), (err) => err.statusCode === 400);
  }
  for (const query of [{ kind: "anything" }, { pageSize: "101" }, { page: "0" }]) {
    await assert.rejects(service.list(businessId, supplierId, query), (err) => err.statusCode === 400);
  }
  await assert.rejects(service.remove(businessId, supplierId, "invalid"), (err) => err.statusCode === 400);
  assert.equal(calls.length, 0);
});

 test("retired supplier cannot change or activate catalog", async () => {
  supplier.isActive = false;
  await assert.rejects(service.save(businessId, supplierId, { variantId, supplyPrice: "10" }), err => err.statusCode === 409);
  assert.equal(calls.some(([key]) => key === "save"), false);
});
test("preferred supplier switches in one transaction and retired entries reactivate", async () => {
  await service.save(businessId, supplierId, { variantId, supplyPrice: "10", supplierSku: "  NCC-1  ", minOrderQty: 5, orderMultiple: 3, leadTimeDays: 0, isPreferred: true });
  const demotion = calls.find(([key]) => key === "retire")[1];
  assert.deepEqual(demotion.where, { businessId, variantId, isPreferred: true });
  const saved = calls.find(([key]) => key === "save")[1];
  assert.equal(saved.update.isActive, true);
  assert.equal(saved.update.isPreferred, true);
  assert.equal(saved.update.supplierSku, "NCC-1");
  assert.equal(saved.update.minOrderQty, 5);
  assert.equal(saved.update.orderMultiple, 3);
  assert.equal(saved.update.leadTimeDays, 0);
  assert.ok(saved.update.priceUpdatedAt instanceof Date);
});
test("invalid supply conditions and status filters fail before database writes", async () => {
  for (const patch of [{ minOrderQty: 0 }, { orderMultiple: 1.5 }, { leadTimeDays: -1 }, { isPreferred: "true" }, { debtAmount: "100" }]) {
    await assert.rejects(service.save(businessId, supplierId, { variantId, supplyPrice: "10", ...patch }), err => err.statusCode === 400);
  }
  await assert.rejects(service.list(businessId, supplierId, { isActive: "invalid" }), err => err.statusCode === 400);
  assert.equal(calls.length, 0);
});

test("supplier packaging saves an exact purchase price and rounded base price", async () => {
  await service.save(businessId, supplierId, { variantId, purchaseUnit: " Thùng ", unitsPerPurchase: 7, purchasePrice: "100" });
  const saved = calls.find(([key]) => key === "save")[1];
  assert.equal(saved.create.purchaseUnit, "Thùng");
  assert.equal(saved.create.unitsPerPurchase, 7);
  assert.equal(saved.create.purchasePrice.toFixed(2), "100.00");
  assert.equal(saved.create.supplyPrice.toFixed(2), "14.29");
  assert.deepEqual(calls.find(([key]) => key === "catalog")[1].where.businessId_supplierId_variantId, { businessId, supplierId, variantId });
});

test("partial or inconsistent packaging is rejected before accessing the database", async () => {
  for (const patch of [
    { purchaseUnit: "Thùng" }, { purchaseUnit: "", unitsPerPurchase: 12, purchasePrice: "100" },
    { purchaseUnit: "Thùng", unitsPerPurchase: 0, purchasePrice: "100" },
    { purchaseUnit: "Thùng", unitsPerPurchase: 1.5, purchasePrice: "100" },
    { purchaseUnit: "Thùng", unitsPerPurchase: 12, purchasePrice: "-1" },
    { purchaseUnit: "Thùng", unitsPerPurchase: 12, purchasePrice: "100" },
  ]) await assert.rejects(service.save(businessId, supplierId, { variantId, supplyPrice: "10", ...patch }), error => error.statusCode === 400);
  assert.equal(calls.length, 0);
});

test("legacy price updates preserve packaging and explicit nulls remove it", async () => {
  catalog = { purchaseUnit: "Thùng", unitsPerPurchase: 12 };
  await service.save(businessId, supplierId, { variantId, supplyPrice: "125000" });
  let saved = calls.find(([key]) => key === "save")[1];
  assert.equal(saved.update.purchasePrice.toFixed(2), "1500000.00");
  assert.equal(saved.update.unitsPerPurchase, 12);
  calls = [];
  await service.save(businessId, supplierId, { variantId, supplyPrice: "125000", purchaseUnit: null, unitsPerPurchase: null, purchasePrice: null });
  saved = calls.find(([key]) => key === "save")[1];
  assert.equal(saved.update.purchasePrice, null);
  assert.equal(saved.update.purchaseUnit, null);
  assert.equal(saved.update.unitsPerPurchase, null);
});

test("an unchanged rounded base quote cannot drift the exact original package price", async () => {
  catalog = { purchaseUnit: "Thùng", unitsPerPurchase: 7, supplyPrice: new Prisma.Decimal("14.29"), purchasePrice: new Prisma.Decimal("100") };
  await service.save(businessId, supplierId, { variantId, supplyPrice: "14.29", note: "Updated note" });
  const saved = calls.find(([key]) => key === "save")[1];
  assert.equal(saved.update.purchasePrice.toFixed(2), "100.00");
});

test("legacy catalog links missing a product template stay readable but cannot be ordered", async () => {
  rows = [{ id: variantId, sku: "OLD", isActive: true, template: null, inventoryBalances: [], supplierProducts: [{ supplyPrice: new Prisma.Decimal("10") }], purchaseReceiptItems: [] }];
  const result = await service.list(businessId, supplierId, {});
  assert.equal(result.items[0].productName, "OLD");
  assert.equal(result.items[0].unitOfMeasure, null);
  assert.equal(result.items[0].isActive, false);
});

const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const businessId = "11111111-1111-4111-8111-111111111111";
const variantId = "22222222-2222-4222-8222-222222222222";
const calls = [];
const tx = {
  productVariant: { findFirst: async ({ where }) => { calls.push(where); return where.id === variantId ? { id: variantId, sku: "SKU", costPrice: new Prisma.Decimal(15), basePrice: new Prisma.Decimal(25) } : null; } },
  inventoryBalance: { aggregate: async () => ({ _sum: { quantityOnHand: 10, damagedQuantity: 2, heldQuantity: 3 } }) },
  inventoryCostEvent: { findMany: async ({ where, orderBy, skip, take }) => {
    assert.deepEqual(where, { businessId, variantId }); assert.deepEqual(orderBy, { sequence: "desc" }); assert.equal(skip, 30); assert.equal(take, 30);
    return [{ id: variantId, sequence: 9007199254740993n, valueAfter: new Prisma.Decimal(225) }];
  }, count: async () => 31 },
};
const path = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[path] = { id: path, filename: path, loaded: true, exports: { prisma: { $transaction: async (work, options) => { assert.equal(options.isolationLevel, "RepeatableRead"); return work(tx); } } } };
const { inventoryCostRouter } = require("../src/modules/inventory/inventory-cost.routes.ts");

test("cost history requires finance permission, scopes the SKU and serializes the stable event sequence", async () => {
  const app = express();
  app.use((req, res, next) => { res.locals.businessId = businessId; res.locals.permissionCodes = req.headers["x-test-finance"] ? ["finance.read"] : []; next(); });
  app.use(inventoryCostRouter);
  app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ message: error.message }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/costs/${variantId}`)).status, 403);
    assert.equal(calls.length, 0);
    const response = await fetch(`${base}/costs/${variantId}?businessId=another-business&offset=30`, { headers: { "x-test-finance": "yes" } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(calls[0], { id: variantId, businessId });
    assert.equal(body.quantity, 15);
    assert.equal(body.value, "225.00");
    assert.equal(body.events[0].sequence, "9007199254740993");
    assert.equal((await fetch(`${base}/costs/${businessId}`, { headers: { "x-test-finance": "yes" } })).status, 404);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

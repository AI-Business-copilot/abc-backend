const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");
const updates = [];
const prisma = {
  productVariant: { findMany: async () => [{ id: "sku" }], update: async ({ data }) => { updates.push(data); return data; } },
  $transaction: async work => Promise.all(work),
};
const path = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[path] = { id: path, filename: path, loaded: true, exports: { prisma } };
const { ProductVariantsController } = require("../src/modules/products/controllers/product-variants.controller.ts");
const controller = new ProductVariantsController();
const response = () => ({ locals: { businessId: "business", permissionCodes: ["finance.read"] }, statusCode: 200,
  status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });

test("even an owner cannot set AVCO through generation or bulk product editing", async () => {
  for (const method of ["generate", "bulkUpdate"]) {
    const res = response();
    const req = { params: { templateId: "template" }, body: { defaults: { costPrice: 100 }, variants: [{ id: "sku", costPrice: 100, basePrice: 200 }] } };
    await controller[method](req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /chứng từ kho/);
  }
  assert.equal(updates.length, 0);
});

test("catalogue edits still save selling price independently, without any cost field", async () => {
  updates.length = 0;
  const res = response();
  await controller.bulkUpdate({ params: { templateId: "template" }, body: { variants: [{ id: "sku", basePrice: 120, safetyStockQty: 3 }] } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(updates[0].basePrice, 120);
  assert.equal("costPrice" in updates[0], false);
  assert.equal(res.body.costPriceApplied, false);
});

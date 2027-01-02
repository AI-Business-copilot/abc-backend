const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");
const { requirePurchaseAccess } = require("../src/modules/purchases/purchases-access.middleware.ts");

const id = "11111111-1111-4111-8111-111111111111";
function access(method, path, permissionCodes = ["inventory.read", "inventory.receive"]) {
  let called = false, error;
  const response = {
    locals: { permissionCodes },
    json(body) { this.body = body; return this; },
  };
  requirePurchaseAccess({ method, path }, response, value => { called = true; error = value; });
  assert.equal(called, true);
  return { response, error };
}

test("receiving staff can read purchase documents and submit operational drafts", () => {
  for (const [method, path] of [
    ["GET", "/orders"], ["GET", `/orders/${id}`], ["HEAD", `/orders/${id}`],
    ["GET", "/receipts/"], ["GET", `/receipts/${id}`], ["GET", `/receipts/${id}/photos`],
    ["GET", "/suppliers"], ["GET", `/suppliers/${id}/products`], ["GET", `/suppliers/${id}/return-policies`],
    ["POST", "/orders"], ["PATCH", `/orders/${id}`], ["POST", `/orders/${id}/cancel`],
    ["POST", `/orders/${id}/receipts`], ["POST", `/orders/${id}/receipt-drafts`],
    ["POST", `/orders/${id}/receipt-drafts/confirm`],
  ]) assert.equal(access(method, path).error, undefined, `${method} ${path}`);
});

test("staff cannot approve purchases, manage finances or use newly added routes", () => {
  for (const [method, path] of [
    ["POST", `/orders/${id}/confirm`], ["POST", `/orders/${id}/close`],
    ["POST", `/orders/${id}/extend-receiving-limit`], ["GET", `/receipts/${id}/payments`],
    ["POST", `/receipts/${id}/payments`], ["PATCH", `/receipts/${id}`],
    ["POST", "/suppliers"], ["GET", `/suppliers/${id}/statement`],
    ["GET", "/new-finance-endpoint"], ["DELETE", `/orders/${id}`],
  ]) assert.equal(access(method, path).error?.statusCode, 403, `${method} ${path}`);
  assert.equal(access("GET", "/orders", ["inventory.read"]).error?.statusCode, 403);
});

test("staff responses omit nested finances and retain operational values and dates", () => {
  const { response } = access("GET", `/receipts/${id}`);
  const body = {
    receivedAt: new Date("2026-12-31T01:00:00Z"), totalAmount: "40.00", paidAmount: "10.00",
    inventoryLedger: [{ totalCostValue: "40.00" }], sellingPriceSnapshot: [{ policy: "private" }],
    supplier: { name: "Supplier", debtAmount: "30.00", maxPayments: 3 },
    items: [{ receivedQty: 4, actualCost: "10.00", variant: { sku: "SKU-1", costPrice: "8.00" } }],
  };
  response.json(body);
  assert.deepEqual(response.body, {
    receivedAt: "2026-12-31T01:00:00.000Z", totalAmount: "40.00", supplier: { name: "Supplier" },
    items: [{ receivedQty: 4, actualCost: "10.00", variant: { sku: "SKU-1" } }],
  });
  assert.equal(body.supplier.debtAmount, "30.00");
});

test("finance readers retain access to financial routes and the full response", () => {
  const { response, error } = access("GET", `/receipts/${id}/payments`, ["inventory.read", "finance.read"]);
  assert.equal(error, undefined);
  const body = { paidAmount: "10.00", supplier: { debtAmount: "30.00" } };
  response.json(body);
  assert.equal(response.body, body);
});

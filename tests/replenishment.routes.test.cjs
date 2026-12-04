const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
require("ts-node/register/transpile-only");

function mock(path, exports) {
  const resolved = require.resolve(path);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}
const calls = [];
mock("../src/shared/auth/supabase-auth.middleware", { requireSupabaseIdentity: (_req, _res, next) => next() });
mock("../src/shared/auth/business-scope.middleware", { requireBusinessScope: (req, res, next) => {
  res.locals.businessId = "scoped-business";
  res.locals.permissionCodes = String(req.headers["x-test-permissions"] || "").split(",");
  next();
} });
mock("../src/modules/ai-insights/ai-insights.service", { aiInsightsService: {} });
mock("../src/modules/ai-forecast/forecast-history.service", { forecastHistory: () => {} });
mock("../src/modules/ai-insights/inventory-outlook.service", { inventoryOutlook: () => {} });
mock("../src/modules/ai-insights/alert-hides", { alertHides: {
  hide: async (businessId, userId, body) => { calls.push(["hide", businessId, userId, body]); return { id: "h", hiddenUntil: "2026-12-10" }; },
  unhide: async (businessId, id) => { calls.push(["unhide", businessId, id]); },
} });
mock("../src/modules/ai-forecast/replenishment.service", { replenishmentService: {
  previewOrders: async (businessId, body) => { calls.push(["preview", businessId, body]); return { canCreate: true }; },
  suppliers: async (businessId, id) => { calls.push(["suppliers", businessId, id]); return { items: [] }; },
} });
const router = require("../src/modules/ai-insights/ai-insights.routes").default;

async function withServer(run) {
  const app = express();
  app.use(express.json());
  app.use(router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test("previewing orders needs the same permissions as creating them and is scoped to the business", async () => {
  calls.length = 0;
  await withServer(async (base) => {
    const send = (permissions) => fetch(`${base}/replenishment/orders/preview`, {
      method: "POST", headers: { "content-type": "application/json", "x-test-permissions": permissions }, body: JSON.stringify({ items: [{ id: "a" }] }),
    });
    assert.equal((await send("analytics.read")).status, 403);
    assert.equal((await send("ai_insights.manage")).status, 403);
    assert.equal(calls.length, 0);
    assert.equal((await send("ai_insights.manage,inventory.receive")).status, 200);
    assert.deepEqual(calls, [["preview", "scoped-business", { items: [{ id: "a" }] }]]);
  });
});

test("hiding an alert needs ai_insights.manage and is scoped to the business", async () => {
  calls.length = 0;
  await withServer(async (base) => {
    const hide = (permissions) => fetch(`${base}/hides`, {
      method: "POST", headers: { "content-type": "application/json", "x-test-permissions": permissions },
      body: JSON.stringify({ variantId: "v", group: "out_of_stock", days: 7 }),
    });
    assert.equal((await hide("analytics.read")).status, 403);
    assert.equal(calls.length, 0);
    assert.equal((await hide("ai_insights.manage")).status, 201);
    assert.deepEqual(calls, [["hide", "scoped-business", "undefined", { variantId: "v", group: "out_of_stock", days: 7 }]]);

    calls.length = 0;
    const show = (permissions) => fetch(`${base}/hides/abc`, { method: "DELETE", headers: { "x-test-permissions": permissions } });
    assert.equal((await show("analytics.read")).status, 403);
    assert.equal((await show("ai_insights.manage")).status, 204);
    assert.deepEqual(calls, [["unhide", "scoped-business", "abc"]]);
  });
});

test("the manual status endpoints are gone", async () => {
  await withServer(async (base) => {
    for (const path of ["/some-id", "/replenishment/some-id"]) {
      const response = await fetch(`${base}${path}`, {
        method: "PATCH", headers: { "content-type": "application/json", "x-test-permissions": "ai_insights.manage,analytics.read" }, body: JSON.stringify({ status: "DISMISSED" }),
      });
      assert.equal(response.status, 404, path);
    }
  });
});

test("supplier options of a suggestion only need analytics.read", async () => {
  calls.length = 0;
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/replenishment/abc/suppliers`)).status, 403);
    assert.equal((await fetch(`${base}/replenishment/abc/suppliers`, { headers: { "x-test-permissions": "analytics.read" } })).status, 200);
    assert.deepEqual(calls, [["suppliers", "scoped-business", "abc"]]);
  });
});


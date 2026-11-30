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
mock("../src/modules/ai-forecast/replenishment.service", { replenishmentService: {
  previewDraftOrders: async (businessId, body) => { calls.push(["preview", businessId, body]); return { canCreate: true }; },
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

test("previewing draft orders needs the same permissions as creating them and is scoped to the business", async () => {
  calls.length = 0;
  await withServer(async (base) => {
    const send = (permissions) => fetch(`${base}/replenishment/draft-orders/preview`, {
      method: "POST", headers: { "content-type": "application/json", "x-test-permissions": permissions }, body: JSON.stringify({ items: [{ id: "a" }] }),
    });
    assert.equal((await send("analytics.read")).status, 403);
    assert.equal((await send("ai_insights.manage")).status, 403);
    assert.equal(calls.length, 0);
    assert.equal((await send("ai_insights.manage,inventory.receive")).status, 200);
    assert.deepEqual(calls, [["preview", "scoped-business", { items: [{ id: "a" }] }]]);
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

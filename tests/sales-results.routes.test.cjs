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
mock("../src/modules/business-data/business-data.service", { businessDataService: {} });
mock("../src/modules/business-data/product-performance.service", { getProductPerformance: async () => ({}) });
mock("../src/modules/business-data/business-movement.service", { getBusinessMovement: async () => ({}) });
mock("../src/modules/business-data/profit-simulation.service", {});
mock("../src/modules/business-data/sales-results.service", {
  getSalesResults: async (businessId, query) => { calls.push(["results", businessId, query.from]); return { items: [] }; },
  getSalesTrend: async (businessId, query) => { calls.push(["trend", businessId, query.productId]); return { trend: {} }; },
});
const router = require("../src/modules/business-data/business-data.routes").default;

test("sales results and product trend need analytics and finance permissions and use the scoped business", async () => {
  const app = express();
  app.use(router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const path of ["/sales-results?from=2026-04-20&to=2026-04-23&businessId=other", "/sales-trend?from=2026-04-20&to=2026-04-23&productId=p1"]) {
      for (const permissions of ["", "analytics.read", "finance.read"]) {
        assert.equal((await fetch(`${base}${path}`, { headers: { "x-test-permissions": permissions } })).status, 403);
      }
    }
    assert.equal(calls.length, 0);
    const allowed = { "x-test-permissions": "analytics.read,finance.read" };
    assert.equal((await fetch(`${base}/sales-results?from=2026-04-20&to=2026-04-23&businessId=other`, { headers: allowed })).status, 200);
    assert.equal((await fetch(`${base}/sales-trend?from=2026-04-20&to=2026-04-23&productId=p1`, { headers: allowed })).status, 200);
    assert.deepEqual(calls, [["results", "scoped-business", "2026-04-20"], ["trend", "scoped-business", "p1"]]);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

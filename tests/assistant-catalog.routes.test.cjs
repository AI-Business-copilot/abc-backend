const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
require("ts-node/register/transpile-only");

function mock(path, exports) {
  const resolved = require.resolve(path);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

const conversation = "77777777-7777-4777-8777-777777777777";
let saved = [];
let consent = false;
let variants = [];
mock("../src/shared/auth/supabase-auth.middleware", { requireSupabaseIdentity: (_req, _res, next) => next() });
mock("../src/shared/auth/business-scope.middleware", { requireBusinessScope: (req, res, next) => {
  res.locals.businessId = "business-a";
  res.locals.userId = "user-a";
  res.locals.permissionCodes = String(req.headers["x-permissions"] || "").split(",").filter(Boolean);
  next();
} });
const tx = {
  assistantConversation: { updateMany: async (args) => ({ count: args.where.id === conversation && args.where.businessId === "business-a" ? 1 : 0 }) },
  assistantMessage: {
    findMany: async () => [], findFirst: async () => null,
    create: async ({ data }) => { saved.push(data); return { id: `m${saved.length}`, ...data }; },
  },
};
mock("../src/shared/infrastructure/database/prisma.client", { prisma: {
  $transaction: async (callback) => callback(tx),
  $queryRaw: async () => [],
  assistantConversation: { create: async () => ({ id: conversation }) },
  business: { findUniqueOrThrow: async () => ({ assistantOpenaiEnabled: consent }) },
  productVariant: {
    findMany: async (query) => { variants.push(query); return [{ id: "v1", sku: "AT-1", isActive: true, template: { name: "Áo thun" } }]; },
    findFirst: async () => ({ id: "v1", sku: "AT-1", templateId: "p1", template: { id: "p1", name: "Áo thun" } }),
  },
} });
const router = require("../src/modules/assistant/assistant.routes").default;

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
const json = (permissions, body) => ({ method: "POST", headers: { "content-type": "application/json", "x-permissions": permissions }, body: JSON.stringify(body) });

test("the catalog only lists what the caller may ask", async () => {
  await withServer(async (root) => {
    const stock = await (await fetch(`${root}/catalog`, { headers: { "x-permissions": "inventory.read" } })).json();
    assert.ok(stock.intents.some((intent) => intent.id === "product.overview"));
    assert.ok(!stock.intents.some((intent) => intent.id === "sales.overview"));
    assert.ok(stock.groups.every((group) => stock.intents.some((intent) => intent.group === group.id)));
    const none = await (await fetch(`${root}/catalog`)).json();
    assert.deepEqual([none.groups, none.intents], [[], []], "every question needs a permission");
  });
});

test("asking stores the question and the answer with the permissions the answer needed", async () => {
  saved = [];
  await withServer(async (root) => {
    const url = `${root}/conversations/${conversation}/ask`;
    const forbidden = await fetch(url, json("inventory.read", { intent: "sales.overview", slots: {} }));
    assert.equal(forbidden.status, 403);
    assert.equal(saved.length, 0);
    assert.equal((await fetch(url, json("inventory.read", { intent: "nope", slots: {} }))).status, 400);
    assert.equal((await fetch(url, json("inventory.read", { intent: "product.overview", slots: [] }))).status, 400);
    assert.equal((await fetch(url, json("inventory.read", { intent: "product.overview", slots: {} }))).status, 400, "an item must be chosen");
    assert.equal((await fetch(url, json("", { intent: "help.promotion", slots: {} }))).status, 400, "dropped questions are refused");
    const item = "11111111-1111-4111-8111-111111111111";
    const ok = await fetch(url, json("inventory.read", { intent: "product.overview", slots: { item }, question: "Áo thun thế nào?" }));
    assert.equal(ok.status, 201);
    assert.equal(saved.length, 2);
    assert.deepEqual([saved[0].role, saved[0].content], ["user", "Áo thun thế nào?"]);
    assert.equal(saved[1].role, "assistant");
    assert.equal(saved[1].evidence.version, 2);
    assert.equal(saved[1].evidence.intent, "product.overview");
    assert.deepEqual(saved[1].requiredPermissions, ["inventory.read"]);
    // A follow-up saved under an old question still runs, as the question that replaced it.
    saved = [];
    const renamed = await fetch(url, json("inventory.read", { intent: "inventory.item", slots: { item } }));
    assert.equal(renamed.status, 201);
    assert.equal(saved[1].evidence.intent, "product.overview");
    const other = await fetch(`${root}/conversations/88888888-8888-4888-8888-888888888888/ask`, json("inventory.read", { intent: "product.overview", slots: { item } }));
    assert.equal(other.status, 404);
  });
});

test("free text is understood by rules without OpenAI, and asks for permission-free handling when unclear", async () => {
  consent = false;
  await withServer(async (root) => {
    const matched = await (await fetch(`${root}/match`, json("analytics.read,finance.read", { question: "hôm nay bán được bao nhiêu tiền" }))).json();
    assert.deepEqual([matched.status, matched.source, matched.intent, matched.slots], ["matched", "rules", "sales.overview", { period: "today" }]);
    const today = await (await fetch(`${root}/match`, json("analytics.read,finance.read", { question: "hôm nay cửa hàng thế nào?" }))).json();
    assert.deepEqual([today.status, today.intent], ["matched", "today.overview"]);
    const none = await (await fetch(`${root}/match`, json("analytics.read,finance.read", { question: "thời tiết ngày mai" }))).json();
    assert.deepEqual(none, { status: "none", aiAvailable: false });
    const hidden = await (await fetch(`${root}/match`, json("inventory.read", { question: "hôm nay bán được bao nhiêu tiền" }))).json();
    assert.notEqual(hidden.intent, "sales.overview", "a question the caller cannot ask is never matched");
    assert.equal((await fetch(`${root}/match`, json("inventory.read", { question: "" }))).status, 400);
  });
});

test("product lookup needs a relevant permission and is scoped and paged", async () => {
  variants = [];
  await withServer(async (root) => {
    assert.equal((await fetch(`${root}/lookup/items?search=ao`)).status, 403);
    const response = await fetch(`${root}/lookup/items?search=%20ao%20&page=2`, { headers: { "x-permissions": "inventory.read" } });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).items, [{ id: "v1", sku: "AT-1", name: "Áo thun", isActive: true }]);
    assert.equal(variants[0].where.businessId, "business-a");
    assert.equal(variants[0].skip, 8);
    assert.equal(variants[0].take, 9);
  });
});

require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { Prisma } = require("@prisma/client");
// Mock the database boundary so unit tests do not depend on generated delegates or credentials.
const prisma = { aiInsightRun: {}, aiForecast: {}, aiReplenishmentItem: {}, $transaction: undefined };
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma } };
const snapshot = require("../src/modules/ai-insights/snapshot/build-snapshot");
const liveSupply = require("../src/modules/ai-insights/live-supply.service");
const { purchasesWriteService } = require("../src/modules/purchases/purchases-write.service");
const { replenishmentService } = require("../src/modules/ai-forecast/replenishment.service");

const inStatuses = (where, row) => where.status.in.includes(row.status);

/** What the live view reports for a product that still needs `qty` more, or (qty 0) is already covered. */
const liveView = (qty, extra = {}) => ({
  state: qty > 0 ? "NEEDS_ORDER" : "COVERED", coveredBy: qty > 0 ? null : "ORDER", severity: qty > 0 ? "HIGH" : null,
  finding: null, suggestion: qty > 0 ? { suggestedQty: qty, details: {} } : null,
  stockAvailable: 0, sellableStock: 0, incoming: [], onOrder: qty > 0 ? 0 : 6, hasOverdueOrder: false, ...extra,
});

function setup(t, options = {}) {
  const run = { id: "run", status: "SUCCEEDED", dataAsOf: new Date("2025-01-28"), summary: { forecastStatus: "READY" } };
  const state = {
    items: ["a", "b"].map((id) => ({
      id, variantId: id, runId: "run", status: "PENDING", supplierId: id,
      suggestedQty: 6, unitCost: new Prisma.Decimal(10), details: { leadTimeDays: 3 }, variant: { sku: id },
    })),
    orders: [],
    bodies: [],
    statusesCreated: [],
    clearedVariants: [],
  };
  t.mock.method(snapshot, "businessToday", async () => "2025-01-29");
  // Once an order exists the product is covered, like the real stock-and-orders view would report.
  t.mock.method(liveSupply, "loadLiveSupply", async (_business, targets) => new Map(targets.flatMap(({ variantId }) => {
    if (options.unreadable?.includes(variantId)) return [];
    const configured = options.needed?.[variantId];
    const covered = state.orders.length > 0;
    return [[variantId, covered ? liveView(0) : liveView(configured ?? 6, options.live?.[variantId])]];
  })));
  const runs = prisma.aiInsightRun;
  const forecasts = prisma.aiForecast;
  const previous = [runs.findFirst, forecasts.findFirst, prisma.$transaction];
  runs.findFirst = async () => run;
  forecasts.findFirst = async () => ({ asOf: run.dataAsOf });
  t.after(() => { [runs.findFirst, forecasts.findFirst, prisma.$transaction] = previous; });
  let queue = Promise.resolve();
  prisma.$transaction = (fn) => {
    const result = queue.then(async () => {
      const local = { items: state.items.map((row) => ({ ...row })), orders: [...state.orders], created: [...state.statusesCreated], cleared: [...state.clearedVariants], bodies: [...state.bodies] };
      const tx = {
        $queryRaw: async () => [],
        aiAlertHide: { deleteMany: async ({ where }) => { local.cleared.push(where.variantId.in); return { count: where.variantId.in.length }; } },
        aiInsightRun: { findFirst: async () => options.stale ? { ...run, id: "new" } : run },
        aiReplenishmentItem: {
          findMany: async ({ where }) => local.items.filter((row) => where.id.in.includes(row.id) && inStatuses(where, row)),
          updateMany: async ({ where, data }) => {
            const matches = local.items.filter((row) => where.id.in.includes(row.id) && inStatuses(where, row) && row.runId === where.runId);
            matches.forEach((row) => Object.assign(row, data));
            return { count: matches.length };
          },
        },
        supplierProduct: { findFirst: async ({ where }) => ({
          supplyPrice: new Prisma.Decimal(options.changedPrice && where.supplierId === "b" ? 11 : 10),
          leadTimeDays: 3,
          supplier: { name: `NCC ${where.supplierId}` },
          ...(options.offers?.[where.supplierId] ?? {}),
        }) },
        local,
      };
      const value = await fn(tx);
      state.items = local.items;
      state.orders = local.orders;
      state.statusesCreated = local.created;
      state.clearedVariants = local.cleared;
      state.bodies = local.bodies;
      return value;
    });
    queue = result.then(() => undefined, () => undefined);
    return result;
  };
  t.mock.method(purchasesWriteService, "createOrderInTransaction", async (tx, business, user, body, status) => {
    if (options.failSecond && body.supplierId === "b") throw new Error("supplier failure");
    const order = { id: `po-${body.supplierId}`, poCode: body.poCode };
    tx.local.orders.push(order);
    tx.local.bodies.push(body);
    tx.local.created.push(status);
    return order;
  });
  return state;
}

/** Preview reads outside a transaction, so give it the same rows and supplier terms. */
function stubPreview(t, state, offers = {}) {
  const previous = [prisma.aiReplenishmentItem.findMany, prisma.supplierProduct];
  prisma.aiReplenishmentItem.findMany = async ({ where }) => state.items.filter((row) => where.id.in.includes(row.id) && inStatuses(where, row));
  prisma.supplierProduct = { findFirst: async ({ where }) => ({
    supplyPrice: new Prisma.Decimal(10), leadTimeDays: 3, supplier: { name: `NCC ${where.supplierId}` }, ...(offers[where.supplierId] ?? {}),
  }) };
  t.after(() => { [prisma.aiReplenishmentItem.findMany, prisma.supplierProduct] = previous; });
}

const request = { items: [{ id: "a" }, { id: "b" }] };
const create = (body = request) => replenishmentService.createOrders("business", "auth", "user", body);

test("multiple supplier orders commit together and a repeated request cannot duplicate them", async (t) => {
  const state = setup(t);
  const [first, second] = await Promise.allSettled([create(), create()]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected", "the second request finds the first order already covers the need");
  assert.equal(second.reason.statusCode, 409);
  assert.match(second.reason.message, /đã đủ/);
  assert.equal(state.orders.length, 2);
  assert.deepEqual(state.items.map((item) => item.status), ["ORDERED", "ORDERED"]);
  assert.deepEqual(state.statusesCreated, ["ORDERED", "ORDERED"], "orders are created already placed, not as drafts");
  assert.equal(state.clearedVariants.flat().sort().join(), "a,b", "ordering clears the hide of the products");
});

test("failure in the second supplier group rolls back the first order", async (t) => {
  const state = setup(t, { failSecond: true });
  await assert.rejects(create(), /supplier failure/);
  assert.equal(state.orders.length, 0);
  assert.deepEqual(state.items.map((item) => item.status), ["PENDING", "PENDING"]);
});

test("changed forecast or supplier price rejects the whole request", async (t) => {
  const state = setup(t, { changedPrice: true });
  await assert.rejects(create(), /Giá nhập/);
  assert.equal(state.orders.length, 0);
});

test("changed forecast rejects before creating orders", async (t) => {
  const state = setup(t, { stale: true });
  await assert.rejects(create(), /Dự báo đã thay đổi/);
  assert.equal(state.orders.length, 0);
});

test("another supplier must be ordered from within its own minimum and multiple", async (t) => {
  const state = setup(t, { offers: { z: { minOrderQty: 10, orderMultiple: 5 } } });
  const order = (qty) => create({ items: [{ id: "a", qty, supplierId: "z" }] });
  await assert.rejects(order(6), (error) => error.statusCode === 400 && /tối thiểu 10/.test(error.message));
  await assert.rejects(order(12), (error) => error.statusCode === 400 && /bội số của 5/.test(error.message));
  assert.equal(state.orders.length, 0);
  assert.deepEqual(state.items.map((item) => item.status), ["PENDING", "PENDING"]);
  await order(15);
  assert.equal(state.orders.length, 1);
  assert.deepEqual(state.items.map((item) => item.status), ["ORDERED", "PENDING"]);
});

test("the suggested supplier only warns when a quantity is fine-tuned", async (t) => {
  const state = setup(t, { offers: { a: { minOrderQty: 10, orderMultiple: 5 } } });
  await create({ items: [{ id: "a", qty: 7 }] });
  assert.equal(state.orders.length, 1);
});

test("a partly ordered product is ordered for what is still missing, not for the stored suggestion", async (t) => {
  const state = setup(t, { needed: { a: 4 } });
  await create({ items: [{ id: "a" }] });
  assert.equal(state.bodies[0].items[0].orderedQty, 4);
});

test("a product already covered by stock and orders needs the owner's confirmation", async (t) => {
  const state = setup(t, { needed: { a: 0 } });
  await assert.rejects(
    create({ items: [{ id: "a", qty: 6 }] }),
    (error) => error.statusCode === 409 && /đã đủ cho nhu cầu hiện tại/.test(error.message),
  );
  assert.equal(state.orders.length, 0);
  assert.deepEqual(state.items.map((item) => item.status), ["PENDING", "PENDING"]);

  await create({ items: [{ id: "a", qty: 6 }], confirmed: true });
  assert.equal(state.orders.length, 1);
});

test("with nothing left to order and no quantity given, creating is refused", async (t) => {
  setup(t, { needed: { a: 0 } });
  await assert.rejects(create({ items: [{ id: "a" }], confirmed: true }), /không còn số lượng gợi ý/);
});

test("a product whose stock and orders cannot be checked stops the order instead of skipping the duplicate guard", async (t) => {
  const state = setup(t, { unreadable: ["a"] });
  await assert.rejects(create({ items: [{ id: "a" }] }), (error) => error.statusCode === 409 && /Chưa kiểm tra được tồn kho/.test(error.message));
  assert.equal(state.orders.length, 0);
});

test("an item that was ordered before can be ordered again when more is needed", async (t) => {
  const state = setup(t, { needed: { a: 3 } });
  state.items[0].status = "ORDERED";
  await create({ items: [{ id: "a" }] });
  assert.equal(state.orders.length, 1);
  assert.equal(state.bodies[0].items[0].orderedQty, 3);
});

test("preview groups lines by supplier, shows issues, and writes nothing", async (t) => {
  const state = setup(t, { needed: { b: 0 }, offers: { a: { minOrderQty: 10, orderMultiple: 5 }, z: { minOrderQty: 10, orderMultiple: 5, leadTimeDays: 6 } } });
  stubPreview(t, state, { a: { minOrderQty: 10, orderMultiple: 5 }, z: { minOrderQty: 10, orderMultiple: 5, leadTimeDays: 6 } });

  const result = await replenishmentService.previewOrders("business", { items: [{ id: "a", qty: 7 }, { id: "b", qty: 6, supplierId: "z" }] });
  assert.equal(result.canCreate, false);
  assert.deepEqual(result.groups.map((group) => group.supplierId), ["a", "z"]);
  assert.deepEqual(result.groups.map((group) => group.expectedDeliveryDate), ["2025-02-01", "2025-02-04"]);
  assert.equal(result.groups[0].total, 70);
  assert.deepEqual(result.issues.map((issue) => [issue.sku, issue.level]), [["a", "warning"], ["b", "error"], ["b", "warning"]]);
  assert.equal(result.issues.at(-1).code, "ALREADY_COVERED");
  assert.equal(result.needsConfirmation, true);
  assert.equal(result.orderDate, "2025-01-29");
  assert.equal(state.orders.length, 0);
  assert.deepEqual(state.items.map((item) => item.status), ["PENDING", "PENDING"]);
});

test("ordering far above what is still needed only warns", async (t) => {
  const state = setup(t, { needed: { a: 4 } });
  stubPreview(t, state);

  const near = await replenishmentService.previewOrders("business", { items: [{ id: "a", qty: 5 }] });
  assert.equal(near.issues.some((issue) => issue.code === "OVER_SUGGESTION"), false, "5 is under 1.5 times 4");
  const far = await replenishmentService.previewOrders("business", { items: [{ id: "a", qty: 6 }] });
  assert.equal(far.canCreate, true);
  assert.equal(far.needsConfirmation, false);
  assert.deepEqual(far.issues.map((issue) => [issue.level, issue.code]), [["warning", "OVER_SUGGESTION"]]);
  assert.match(far.issues[0].message, /gấp 1,5 lần mức còn cần \(4\)/);
});

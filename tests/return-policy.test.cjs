const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");

const businessId = "11111111-1111-4111-8111-111111111111";
const supplierId = "44444444-4444-4444-8444-444444444444";
const v1 = "66666666-6666-4666-8666-666666666666";
const v2 = "77777777-7777-4777-8777-777777777777";

let variants; let stored; let created; let usage;
const db = {
  productVariant: { findMany: async () => variants },
  supplierReturnPolicy: {
    deleteMany: async () => { stored = []; return { count: 0 }; },
    createMany: async ({ data }) => { created.push(...data); stored = data.map((row, i) => ({ id: `p${i}`, createdAt: new Date(), updatedAt: new Date(), variant: null, ...row })); return { count: data.length }; },
    findMany: async () => stored,
  },
  vendorReturnItem: { groupBy: async (args) => { usage.push(args); return [{ variantId: v1, _sum: { returnQty: 7 } }]; } },
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };

const { parsePolicyRow, parsePolicyList, replacePolicies, cycleStart, returnedInCycle } = require("../src/modules/purchases/return-policy.ts");

beforeEach(() => { variants = []; stored = []; created = []; usage = []; });

const yes = (over = {}) => ({ variantId: v1, returnable: true, refundPct: 50, minDaysLeft: 14, maxDaysLeft: 30, ...over });
const fails = (row, pattern) => assert.throws(() => parsePolicyRow(row, "Dòng 1"), (err) => err.statusCode === 400 && pattern.test(err.message), JSON.stringify(row));

test("a returnable policy needs a refund and a days-left window", () => {
  const row = parsePolicyRow(yes({ refundPct: "45,5", packSize: 12, minOrderQty: 24, maxReturnQty: 100, returnCycle: "MONTH", documentRef: " CS-2026 " }), "Dòng 1");
  assert.equal(row.refundPct.toNumber(), 45.5);
  assert.deepEqual([row.minDaysLeft, row.maxDaysLeft, row.packSize, row.minOrderQty, row.maxReturnQty, row.returnCycle, row.documentRef], [14, 30, 12, 24, 100, "MONTH", "CS-2026"]);
  fails(yes({ refundPct: undefined }), /tỷ lệ hoàn/);
  fails(yes({ refundPct: 120 }), /tỷ lệ hoàn/);
  fails(yes({ minDaysLeft: undefined }), /từ bao nhiêu đến bao nhiêu ngày/);
  fails(yes({ minDaysLeft: 31 }), /không được lớn hơn tối đa/);
  fails(yes({ maxDaysLeft: 0, minDaysLeft: 0 }), /tối đa phải là số nguyên/);
  fails(yes({ maxDaysLeft: 4000 }), /tối đa/);
  fails(yes({ minDaysLeft: 1.5 }), /số nguyên/);
});

test("the minimum order is a whole number of packs, stated with the pack size, per SKU only", () => {
  for (const ok of [12, 24, 36]) assert.equal(parsePolicyRow(yes({ packSize: 12, minOrderQty: ok }), "Dòng 1").minOrderQty, ok);
  fails(yes({ packSize: 12, minOrderQty: 18 }), /bội số của quy cách 12 \(12, 24, 36/);
  fails(yes({ packSize: 12, minOrderQty: 6 }), /bội số/);
  fails(yes({ minOrderQty: 24 }), /quy cách đóng gói/);
  fails(yes({ variantId: null, packSize: 12, minOrderQty: 24 }), /từng sản phẩm/);
});

test("a return cap comes with its cycle", () => {
  fails(yes({ maxReturnQty: 10 }), /cùng nhau/);
  fails(yes({ returnCycle: "QUARTER", maxReturnQty: 10 }), /7 ngày, 14 ngày, tháng hoặc năm/);
  assert.equal(parsePolicyRow(yes({ returnCycle: "DAYS_14", maxReturnQty: 10 }), "Dòng 1").returnCycle, "DAYS_14");
  fails(yes({ maxReturnQty: 0, returnCycle: "MONTH" }), /số lượng trả tối đa/);
});

test("a supplier that takes nothing back carries no refund, window, order condition or cap", () => {
  const no = parsePolicyRow({ variantId: null, returnable: false, note: "Theo hợp đồng 2026" }, "Dòng 1");
  assert.deepEqual([no.returnable, no.refundPct, no.minDaysLeft, no.maxReturnQty], [false, null, null, null]);
  fails({ variantId: v1, returnable: false, refundPct: 10 }, /không nhập tỷ lệ hoàn/);
  fails({ variantId: v1, returnable: false, maxReturnQty: 5, returnCycle: "MONTH" }, /không nhập số lượng trả tối đa/);
  fails({ variantId: v1, returnable: "yes" }, /có nhận trả/);
  fails({ variantId: v1, returnable: false, extra: 1 }, /không được hỗ trợ/);
});

test("a list has at most one default row and one row per SKU", () => {
  assert.equal(parsePolicyList([{ variantId: null, returnable: false }, yes(), yes({ variantId: v2 })]).length, 3);
  assert.throws(() => parsePolicyList([yes(), yes()]), /đã có một dòng chính sách khác/);
  assert.throws(() => parsePolicyList([{ variantId: null, returnable: false }, { variantId: "", returnable: false }]), /chỉ có một dòng/);
  assert.throws(() => parsePolicyList("nope"), (err) => err.statusCode === 400);
});

test("saving replaces the list and refuses SKUs that are not the shop's or do not track lots", async () => {
  variants = [{ id: v1, sku: "KEM-1", template: { hasLotTracking: true } }];
  await replacePolicies(db, businessId, supplierId, "user-1", parsePolicyList([{ variantId: null, returnable: false }, yes()]));
  assert.equal(created.length, 2);
  assert.deepEqual([created[1].businessId, created[1].supplierId, created[1].updatedBy], [businessId, supplierId, "user-1"]);

  variants = [{ id: v1, sku: "AO-1", template: { hasLotTracking: false } }];
  await assert.rejects(replacePolicies(db, businessId, supplierId, null, parsePolicyList([yes()])), /không theo dõi lô/);
  variants = [];
  await assert.rejects(replacePolicies(db, businessId, supplierId, null, parsePolicyList([yes()])), (err) => err.statusCode === 404);
});

test("a cycle is the last 7 or 14 days, or the calendar month or year, and returns are counted from there", async () => {
  assert.equal(cycleStart("2026-12-06", "MONTH"), "2026-12-01");
  assert.equal(cycleStart("2026-12-06", "DAYS_7"), "2026-11-30", "7 days including today");
  assert.equal(cycleStart("2026-12-06", "DAYS_14"), "2026-11-23");
  assert.equal(cycleStart("2026-03-02", "DAYS_7"), "2026-02-24");
  assert.equal(cycleStart("2026-12-06", "YEAR"), "2026-01-01");

  const used = await returnedInCycle(db, businessId, "2026-12-06", [
    { supplierId, variantId: v1, cycle: "MONTH" }, { supplierId, variantId: v2, cycle: "MONTH" },
  ]);
  assert.equal(used.get(`${supplierId}:${v1}:MONTH`), 7);
  assert.equal(used.get(`${supplierId}:${v2}:MONTH`), 0);
  assert.equal(usage[0].where.return.status.not, "CANCELLED");
  assert.equal(usage[0].where.return.createdAt.gte.toISOString(), "2026-11-30T17:00:00.000Z");
});

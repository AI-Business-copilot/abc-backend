require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");

const BUSINESS = "11111111-1111-4111-8111-111111111111";
const PLAN_ID = "22222222-2222-4222-8222-222222222222";
const TODAY = "2026-12-03";

let settingsRow;
let plans;
let upserts;
let user;
const tx = {
  $queryRaw: async () => [{ today: TODAY, locked: false }],
  aiInsightSettings: {
    findUnique: async () => settingsRow,
    upsert: async ({ create, update }) => { upserts.push(settingsRow ? update : create); settingsRow = { ...(settingsRow ?? {}), ...(settingsRow ? update : create) }; },
  },
  aiSettingPlan: {
    count: async () => plans.length,
    create: async ({ data }) => {
      if (plans.some((plan) => plan.name.toLowerCase() === data.name.toLowerCase())) { const { Prisma } = require("@prisma/client"); throw new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "x" }); }
      const row = { id: `plan-${plans.length + 1}`, createdAt: new Date(), updatedAt: new Date(), ...data };
      plans.push(row);
      return row;
    },
  },
};
const db = {
  ...tx,
  $transaction: async (fn) => fn(tx),
  aiSettingPlan: {
    ...tx.aiSettingPlan,
    findMany: async () => plans,
    findFirst: async ({ where }) => plans.find((plan) => plan.id === where.id) ?? null,
    updateMany: async ({ where, data }) => { const plan = plans.find((row) => row.id === where.id); if (plan) Object.assign(plan, data); return { count: plan ? 1 : 0 }; },
    deleteMany: async ({ where }) => { const before = plans.length; plans = plans.filter((plan) => plan.id !== where.id); return { count: before - plans.length }; },
  },
  user: { findUnique: async () => user },
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };

const settings = require("../src/modules/ai-insights/settings");
const snapshot = require("../src/modules/ai-insights/snapshot/build-snapshot");
const store = require("../src/modules/ai-insights/settings-store");

const { DEFAULT_SETTINGS, SETTING_LIMITS, resolveSettings, settingConflicts, normalizeSettings, limitClosedRanges, SYSTEM_PLANS } = settings;
const thresholds = (settings) => ({ ...settings, forecast: { minSeriesDays: settings.forecast.minSeriesDays, serviceLevelPct: settings.forecast.serviceLevelPct } });

test.beforeEach((t) => {
  settingsRow = undefined; plans = []; upserts = []; user = { fullName: "Chủ cửa hàng" };
  t.mock.method(snapshot, "businessToday", async () => TODAY);
});

const deep = (path, value) => path.split(".").reverse().reduce((acc, key) => ({ [key]: acc }), value);

test("every threshold accepts its limits and rejects values just outside, fractions, text and blanks", () => {
  for (const [path, limit] of Object.entries(SETTING_LIMITS)) {
    // Each boundary is tried alone on top of the defaults, so cross rules are not what fails here.
    const at = (value) => { try { resolveSettings(deep(path, value)); return true; } catch (error) { return error.message; } };
    for (const value of [limit.min - 1, limit.max + 1, 1.5, "7", null, Number.NaN]) {
      assert.match(String(at(value)), new RegExp(`${limit.min} đến ${limit.max}`), `${path} = ${String(value)} must be refused with its range`);
    }
    assert.equal(resolveSettings(deep(path, limit.default))[path.split(".")[0]] !== undefined, true);
  }
  assert.throws(() => resolveSettings({ minHistoryDays: 0 }), /từ 7 đến 60/);
  assert.equal(resolveSettings({ slowMoving: { maxUnitsInWindow: 0 } }).slowMoving.maxUnitsInWindow, 0, "0 is meaningful for this one");
  assert.throws(() => resolveSettings({ declining: { minBaseUnits: 0 } }), /từ 1 đến 1000/);
  assert.throws(() => resolveSettings({ stockout: { highSlackDays: 99999 } }), /từ 1 đến 14/);
});

test("every default sits inside its own limits and does not contradict another default", () => {
  for (const [path, limit] of Object.entries(SETTING_LIMITS)) {
    assert.ok(limit.default >= limit.min && limit.default <= limit.max, path);
  }
  assert.deepEqual(settingConflicts(DEFAULT_SETTINGS), []);
});

test("levels that are equal or reversed are refused, and the message names both numbers", () => {
  assert.throws(() => resolveSettings({ declining: { mediumPct: 50, highPct: 50 } }), /“Cao” \(50%\) phải lớn hơn mức “Trung bình” \(50%\)/);
  assert.throws(() => resolveSettings({ stockout: { highSlackDays: 7, mediumSlackDays: 7 } }), /“Trung bình” \(7\) phải lớn hơn số ngày báo “Cao” \(7\)/);
  assert.throws(() => resolveSettings({ overstock: { thresholdDays: 60, targetDays: 60 } }), /nhỏ hơn ngưỡng báo tồn nhiều/);
  assert.throws(() => resolveSettings({ minHistoryDays: 40, slowMoving: { noSaleDays: 30 } }), /không được ít hơn số ngày bán tối thiểu/);
  assert.throws(() => resolveSettings({ expiry: { planDays: 90, discountDays: 90 } }), /Số ngày nên giảm giá \(90\) phải nhỏ hơn số ngày bắt đầu lên kế hoạch \(90\)/);
  assert.throws(() => resolveSettings({ expiry: { discountDays: 30, clearanceDays: 30 } }), /Mốc xử lý \(30 ngày\) phải nhỏ hơn số ngày nên giảm giá \(30\)/);
  assert.deepEqual(resolveSettings({ expiry: { planDays: 365, discountDays: 120, clearanceDays: 45 } }).expiry, { planDays: 365, discountDays: 120, clearanceDays: 45 });
  const conflicts = settingConflicts({ ...DEFAULT_SETTINGS, declining: { ...DEFAULT_SETTINGS.declining, mediumPct: 60, highPct: 60 } });
  assert.deepEqual(conflicts[0].fields, ["declining.mediumPct", "declining.highPct"]);
});

test("the service level accepts only the six listed values", () => {
  for (const level of [80, 85, 90, 95, 97, 99]) assert.equal(resolveSettings({ forecast: { serviceLevelPct: level } }).forecast.serviceLevelPct, level);
  for (const level of [0, 50, 91, 100, "90", null]) assert.throws(() => resolveSettings({ forecast: { serviceLevelPct: level } }), /80, 85, 90, 95, 97, 99/);
});

test("closed ranges: overlap names both ranges, and today's date drops the ones that no longer matter", () => {
  assert.throws(() => resolveSettings({ forecast: { closedRanges: [{ from: "2026-12-10", to: "2026-12-15" }, { from: "2026-12-15", to: "2026-12-18" }] } }), /15\/12\/2026 – 18\/12\/2026 chồng lên đợt nghỉ 10\/12\/2026 – 15\/12\/2026/);
  assert.throws(() => resolveSettings({ forecast: { closedRanges: [{ from: "2026-12-10", to: "" }] } }), /Đợt nghỉ 1 cần có đủ ngày/);
  const ranges = [
    { from: "2025-10-21", to: "2025-10-28" },
    { from: "2025-10-29", to: "2025-10-31" },
    { from: "2026-12-20", to: "2026-12-25" },
  ];
  const result = limitClosedRanges(ranges, TODAY);
  assert.equal(result.dropped, 1, "ended before the last 400 days of sales the forecast reads");
  assert.deepEqual(result.ranges.map((range) => range.from), ["2025-10-29", "2026-12-20"]);
  assert.equal(limitClosedRanges([{ from: "2025-10-29", to: "2025-10-29" }, { from: "2025-10-28", to: "2025-10-28" }], TODAY).dropped, 1, "the 400th day back still counts");
  assert.throws(() => limitClosedRanges([{ from: "2028-01-01", to: "2028-01-03" }], TODAY), /trong vòng 1 năm tới/);
  assert.equal(limitClosedRanges([{ from: "2027-12-03", to: "2027-12-03" }], TODAY).dropped, 0);
});

test("stored settings that break the rules are brought back one threshold at a time", () => {
  const { settings: fixed, adjusted } = normalizeSettings({
    minHistoryDays: 1, slowMoving: { noSaleDays: 500, maxUnitsInWindow: -3 }, declining: { mediumPct: 80, highPct: 80, periodDays: "x" },
    overstock: { thresholdDays: 40, targetDays: 100 }, forecast: { serviceLevelPct: 77 }, stockout: { highSlackDays: 12, mediumSlackDays: 3 },
  });
  assert.equal(fixed.minHistoryDays, 7);
  assert.equal(fixed.slowMoving.noSaleDays, 90);
  assert.equal(fixed.slowMoving.maxUnitsInWindow, 0);
  assert.equal(fixed.declining.periodDays, 14, "text falls back to the default");
  assert.ok(fixed.declining.highPct > fixed.declining.mediumPct);
  assert.ok(fixed.overstock.targetDays < fixed.overstock.thresholdDays);
  assert.ok(fixed.stockout.mediumSlackDays > fixed.stockout.highSlackDays);
  assert.equal(fixed.forecast.serviceLevelPct, 90);
  assert.deepEqual(settingConflicts(fixed), []);
  assert.deepEqual(normalizeSettings({ expiry: { planDays: 40, discountDays: 300, clearanceDays: 200 } }).settings.expiry, { planDays: 40, discountDays: 39, clearanceDays: 38 });
  assert.deepEqual(normalizeSettings({}).settings.expiry, { planDays: 180, discountDays: 90, clearanceDays: 30 }, "settings saved before the stages existed get the defaults");
  assert.ok(adjusted.includes("minHistoryDays") && adjusted.includes("overstock.targetDays"));
  assert.deepEqual(normalizeSettings(DEFAULT_SETTINGS).adjusted, []);
  assert.deepEqual(normalizeSettings(undefined).settings, DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings({ forecast: { closedRanges: "broken" } }).settings.forecast.closedRanges, []);
});

test("the built-in plans are valid, different from each other and hold no closed days", () => {
  assert.deepEqual(SYSTEM_PLANS.map((plan) => plan.id), ["default", "sensitive", "quiet"]);
  for (const plan of SYSTEM_PLANS) {
    assert.equal("closedRanges" in plan.settings.forecast, false);
    assert.deepEqual(settingConflicts({ ...plan.settings, forecast: { ...plan.settings.forecast, closedRanges: [] } }), []);
  }
  assert.deepEqual(SYSTEM_PLANS[0].settings, thresholds(DEFAULT_SETTINGS));
  assert.ok(SYSTEM_PLANS[1].settings.declining.mediumPct < SYSTEM_PLANS[0].settings.declining.mediumPct);
  assert.ok(SYSTEM_PLANS[2].settings.declining.mediumPct > SYSTEM_PLANS[0].settings.declining.mediumPct);
});

test("saving drops old closed days, reports it, and stores who and when", async () => {
  const saved = await store.saveInsightSettings(BUSINESS, "user-1", { forecast: { closedRanges: [{ from: "2025-06-01", to: "2025-06-03" }, { from: "2026-12-20", to: "2026-12-22" }] } });
  assert.equal(saved.droppedClosedRanges, 1);
  assert.deepEqual(saved.settings.forecast.closedRanges.map((range) => range.from), ["2026-12-20"]);
  assert.equal(upserts[0].updatedBy, "user-1");
  assert.equal(typeof saved.updatedAt, "string");
});

test("saving is refused when someone else saved in between, and allowed when the screen is up to date", async () => {
  const first = await store.saveInsightSettings(BUSINESS, "user-1", {}, { expectedUpdatedAt: null });
  await assert.rejects(store.saveInsightSettings(BUSINESS, "user-2", {}, { expectedUpdatedAt: null }), (error) => error.statusCode === 409 && /người khác thay đổi/.test(error.message));
  await assert.rejects(store.saveInsightSettings(BUSINESS, "user-2", {}, { expectedUpdatedAt: "2020-01-01T00:00:00.000Z" }), (error) => error.statusCode === 409);
  await store.saveInsightSettings(BUSINESS, "user-2", {}, { expectedUpdatedAt: first.updatedAt });
  await assert.rejects(store.saveInsightSettings(BUSINESS, "user-2", {}, { expectedUpdatedAt: "not a date" }), (error) => error.statusCode === 400);
  await store.saveInsightSettings(BUSINESS, "user-2", {});
});

test("the settings screen gets values, limits and the plans in one read, with the person who saved", async () => {
  settingsRow = { settings: { ...DEFAULT_SETTINGS, minHistoryDays: 1 }, updatedBy: "u", updatedAt: new Date("2026-12-02T10:00:00.000Z") };
  const screen = await store.settingsScreen(BUSINESS);
  assert.equal(screen.settings.minHistoryDays, 7);
  assert.deepEqual(screen.adjusted, ["minHistoryDays"]);
  assert.equal(screen.updatedByName, "Chủ cửa hàng");
  assert.equal(screen.updatedAt, "2026-12-02T10:00:00.000Z");
  assert.equal(screen.limits.minHistoryDays.min, 7);
  assert.equal("default" in screen.limits.minHistoryDays, false);
  assert.equal("defaults" in screen, false);
  assert.deepEqual(screen.serviceLevels, [80, 85, 90, 95, 97, 99]);
  assert.equal(screen.plans.filter((plan) => plan.system).length, 3);
  assert.equal(screen.closedRangeKeepDays, 400);
});

test("saved plans: names are trimmed and unique, limited to ten, and cannot copy a built-in name", async () => {
  const plan = await store.createPlan(BUSINESS, "u", { name: "  Mùa   Tết ", settings: thresholds(DEFAULT_SETTINGS) });
  assert.equal(plan.name, "Mùa Tết");
  assert.equal("closedRanges" in plan.settings.forecast, false);
  await assert.rejects(store.createPlan(BUSINESS, "u", { name: "mùa tết", settings: thresholds(DEFAULT_SETTINGS) }), (error) => error.statusCode === 409 && /Đã có một phương án/.test(error.message));
  await assert.rejects(store.createPlan(BUSINESS, "u", { name: "mặc định", settings: thresholds(DEFAULT_SETTINGS) }), /trùng với một phương án có sẵn/);
  for (const name of ["", "   ", "x".repeat(51), null]) await assert.rejects(store.createPlan(BUSINESS, "u", { name, settings: thresholds(DEFAULT_SETTINGS) }), /từ 1 đến 50 ký tự/);
  await assert.rejects(store.createPlan(BUSINESS, "u", { name: "Sai", settings: { minHistoryDays: 0 } }), /bán tối thiểu để đánh giá/);
  for (let index = 2; index <= 10; index++) await store.createPlan(BUSINESS, "u", { name: `Phương án ${index}`, settings: thresholds(DEFAULT_SETTINGS) });
  await assert.rejects(store.createPlan(BUSINESS, "u", { name: "Thứ mười một", settings: thresholds(DEFAULT_SETTINGS) }), (error) => error.statusCode === 409 && /tối đa 10 phương án/.test(error.message));
});

test("saved plans can be renamed, replaced and deleted, and the list shows built-in ones first", async () => {
  const plan = await store.createPlan(BUSINESS, "u", { name: "Cũ", settings: thresholds(DEFAULT_SETTINGS) });
  const renamed = await store.updatePlan(BUSINESS, plan.id, { name: "Mới" });
  assert.equal(renamed.name, "Mới");
  const replaced = await store.updatePlan(BUSINESS, plan.id, { settings: { declining: { mediumPct: 20, highPct: 40 } } });
  assert.equal(replaced.settings.declining.mediumPct, 20);
  await assert.rejects(store.updatePlan(BUSINESS, plan.id, {}), /Không có gì để cập nhật/);
  await assert.rejects(store.updatePlan(BUSINESS, PLAN_ID, { name: "Khác" }), (error) => error.statusCode === 404);
  const list = await store.listPlans(BUSINESS);
  assert.deepEqual(list.map((entry) => entry.system), [true, true, true, false]);
  await store.deletePlan(BUSINESS, plan.id);
  await assert.rejects(store.deletePlan(BUSINESS, plan.id), (error) => error.statusCode === 404);
});

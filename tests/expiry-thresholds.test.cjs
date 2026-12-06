const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");
const { mergeExpiry, parseOverride, hasOverride } = require("../src/modules/ai-insights/expiry-thresholds.ts");

const DEFAULTS = { planDays: 180, discountDays: 90, clearanceDays: 30 };

test("a SKU's own thresholds replace the shop's one by one, and a missing one falls back", () => {
  assert.deepEqual(mergeExpiry(DEFAULTS, undefined), DEFAULTS);
  assert.deepEqual(mergeExpiry(DEFAULTS, { clearanceDays: 14 }), { planDays: 180, discountDays: 90, clearanceDays: 14 });
  assert.deepEqual(mergeExpiry(DEFAULTS, { planDays: 60, discountDays: 40, clearanceDays: 20 }), { planDays: 60, discountDays: 40, clearanceDays: 20 });
  assert.equal(hasOverride({}), false);
  assert.equal(hasOverride({ planDays: 60 }), true);
});

test("thresholds that fall out of order after the shop's settings change are pulled back, never below their minimum", () => {
  assert.deepEqual(mergeExpiry({ planDays: 40, discountDays: 20, clearanceDays: 10 }, { clearanceDays: 100 }), { planDays: 40, discountDays: 20, clearanceDays: 19 });
  assert.deepEqual(mergeExpiry({ planDays: 30, discountDays: 20, clearanceDays: 10 }, { discountDays: 300 }), { planDays: 30, discountDays: 29, clearanceDays: 10 });
});

test("a SKU's thresholds are accepted when they are whole numbers in range and keep their order with the defaults", () => {
  assert.deepEqual(parseOverride({ planDays: 120, discountDays: 60, clearanceDays: null }, DEFAULTS), { planDays: 120, discountDays: 60 });
  assert.deepEqual(parseOverride({ clearanceDays: 45 }, DEFAULTS), { clearanceDays: 45 });
  assert.deepEqual(parseOverride({ planDays: "", clearanceDays: 14 }, DEFAULTS), { clearanceDays: 14 });
});

test("bad thresholds are refused with a message that names the threshold and the range", () => {
  assert.throws(() => parseOverride({ planDays: 10 }, DEFAULTS), /Mốc lên kế hoạch phải là số nguyên từ 30 đến 365 ngày/);
  assert.throws(() => parseOverride({ discountDays: 12.5 }, DEFAULTS), /Mốc giảm giá phải là số nguyên từ 15 đến 364/);
  assert.throws(() => parseOverride({ clearanceDays: "30" }, DEFAULTS), /Mốc xử lý phải là số nguyên từ 8 đến 120/);
  assert.throws(() => parseOverride({}, DEFAULTS), /ít nhất một mốc/);
  assert.throws(() => parseOverride(null, DEFAULTS), /không hợp lệ/);
});

test("the order of the three thresholds is checked together with the shop's defaults, and the message says which one is a default", () => {
  assert.throws(() => parseOverride({ discountDays: 200 }, DEFAULTS), /Mốc giảm giá 200 ngày phải ít hơn mốc lên kế hoạch \(mặc định của cửa hàng\) 180 ngày/);
  assert.throws(() => parseOverride({ clearanceDays: 100 }, DEFAULTS), /Mốc xử lý 100 ngày phải ít hơn mốc giảm giá \(mặc định của cửa hàng\) 90 ngày/);
  assert.throws(() => parseOverride({ planDays: 60, discountDays: 60 }, DEFAULTS), /Mốc giảm giá 60 ngày phải ít hơn mốc lên kế hoạch 60 ngày/);
});

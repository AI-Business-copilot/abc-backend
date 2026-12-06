const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const { applyLotPromotions, bestLotPromotion } = require("../src/modules/promotions/lot-promotion.ts");

const D = (value) => new Prisma.Decimal(value);
const now = new Date("2026-12-04T03:00:00.000Z");
const promo = (overrides = {}) => ({
  id: "p1", name: "Giảm lô", discountType: "PERCENTAGE", discountValue: D("30"), priority: 0, lotItemId: "A",
  startsAt: new Date("2026-12-01T00:00:00.000Z"), endsAt: new Date("2026-12-20T00:00:00.000Z"), ...overrides,
});
const line = (quantity, segments, unitPrice = "100", variantId = "v1") => ({ variantId, unitPrice: D(unitPrice), quantity, segments });
const orderLevel = (amount, variantId = "v1") => new Map([[variantId, D(amount)]]);
const money = (value) => value.toFixed(2);

test("a lot promotion discounts only the units taken from that lot", () => {
  const plan = applyLotPromotions([line(10, [{ lotItemId: "A", quantity: 4 }, { lotItemId: "B", quantity: 6 }])], new Map(), [promo()], now);
  assert.deepEqual(plan.segments.map((s) => [s.lotItemId, money(s.amount), s.lotPromotionId]), [["A", "120.00", "p1"], ["B", "0.00", null]]);
  assert.equal(money(plan.total), "120.00");
  assert.equal(money(plan.lineDiscounts.get("v1")), "120.00");
  assert.equal(money(plan.lotAmount), "120.00");
  assert.equal(money(plan.orderLevelAmount), "0.00");
});

test("every unit gets the bigger of the lot and the order-level discount, never both", () => {
  // 10 units at 100 with a 10% order-level promotion: 100 for the line, 40 for the 4 units of lot A and 60 for lot B.
  const plan = applyLotPromotions([line(10, [{ lotItemId: "A", quantity: 4 }, { lotItemId: "B", quantity: 6 }])], orderLevel("100"), [promo()], now);
  assert.deepEqual(plan.segments.map((s) => [money(s.orderAmount), money(s.lotAmount), money(s.amount)]), [["40.00", "120.00", "120.00"], ["60.00", "0.00", "60.00"]]);
  assert.equal(money(plan.total), "180.00");
  assert.equal(money(plan.lotAmount), "120.00");
  assert.equal(money(plan.orderLevelAmount), "60.00", "the 40 the lot promotion replaced is not credited to the order-level one");
});

test("a lot promotion that gives less than the order-level one, or the same, is not credited", () => {
  const smaller = applyLotPromotions([line(10, [{ lotItemId: "A", quantity: 4 }, { lotItemId: "B", quantity: 6 }])], orderLevel("100"), [promo({ discountValue: D("5") })], now);
  assert.equal(money(smaller.total), "100.00");
  assert.equal(smaller.segments.every((s) => s.lotPromotionId === null), true);
  const tie = applyLotPromotions([line(10, [{ lotItemId: "A", quantity: 4 }, { lotItemId: "B", quantity: 6 }])], orderLevel("100"), [promo({ discountValue: D("10") })], now);
  assert.equal(tie.segments[0].lotPromotionId, null, "a tie stays with the order-level promotion");
  assert.equal(money(tie.orderLevelAmount), "100.00");
});

test("a fixed amount is per unit and never more than the unit price", () => {
  const plan = applyLotPromotions([line(3, [{ lotItemId: "A", quantity: 3 }])], new Map(), [promo({ discountType: "FIXED_AMOUNT", discountValue: D("150") })], now);
  assert.equal(money(plan.total), "300.00");
  const small = applyLotPromotions([line(3, [{ lotItemId: "A", quantity: 3 }])], new Map(), [promo({ discountType: "FIXED_AMOUNT", discountValue: D("15") })], now);
  assert.equal(money(small.total), "45.00");
});

test("a promotion only counts inside its dates", () => {
  const unit = (when) => applyLotPromotions([line(1, [{ lotItemId: "A", quantity: 1 }])], new Map(), [promo()], when).total.toFixed(2);
  assert.equal(unit(new Date("2026-11-30T23:59:59.000Z")), "0.00");
  assert.equal(unit(new Date("2026-12-01T00:00:00.000Z")), "30.00", "the start is included");
  assert.equal(unit(new Date("2026-12-20T00:00:00.000Z")), "0.00", "the end is not");
});

test("with two promotions on one lot the bigger discount wins, then priority, then a stable id order", () => {
  const price = D("100");
  assert.equal(bestLotPromotion([promo({ id: "small", discountValue: D("10") }), promo({ id: "big", discountValue: D("40") })], "A", price, 1, now).promotion.id, "big");
  assert.equal(bestLotPromotion([promo({ id: "low", priority: 1 }), promo({ id: "high", priority: 5 })], "A", price, 1, now).promotion.id, "high");
  assert.equal(bestLotPromotion([promo({ id: "b" }), promo({ id: "a" })], "A", price, 1, now).promotion.id, "a");
  assert.equal(bestLotPromotion([promo()], "B", price, 1, now), null, "another lot is not affected");
});

test("the order-level discount of a line is shared over its parts without losing a cent", () => {
  const plan = applyLotPromotions([line(3, [{ lotItemId: "A", quantity: 1 }, { lotItemId: "B", quantity: 1 }, { lotItemId: "C", quantity: 1 }], "100")], orderLevel("10.00"), [], now);
  assert.deepEqual(plan.segments.map((s) => money(s.amount)), ["3.33", "3.33", "3.34"]);
  assert.equal(money(plan.total), "10.00");
  assert.equal(money(plan.orderLevelAmount), "10.00");
});

test("a product without lots keeps its order-level discount whole", () => {
  const plan = applyLotPromotions([line(2, [{ lotItemId: null, quantity: 2 }])], orderLevel("20"), [promo()], now);
  assert.equal(plan.segments.length, 1);
  assert.equal(money(plan.total), "20.00");
  assert.equal(plan.segments[0].lotPromotionId, null);
});

test("lines add up on their own and a line with nothing off has no entry", () => {
  const plan = applyLotPromotions([
    line(2, [{ lotItemId: "A", quantity: 2 }], "100", "v1"),
    line(1, [{ lotItemId: "Z", quantity: 1 }], "50", "v2"),
  ], new Map(), [promo()], now);
  assert.equal(money(plan.total), "60.00");
  assert.deepEqual([...plan.lineDiscounts.keys()], ["v1"]);
});

test("lot parts that do not add up to the line are refused", () => {
  assert.throws(() => applyLotPromotions([line(5, [{ lotItemId: "A", quantity: 4 }])], new Map(), [], now), /do not add up/);
  assert.throws(() => applyLotPromotions([line(5, [{ lotItemId: "A", quantity: 5 }, { lotItemId: "B", quantity: 0 }])], new Map(), [], now), /do not add up/);
});

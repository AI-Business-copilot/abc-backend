require('ts-node/register/transpile-only');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../scripts/demo-shop/catalog');
const scenario = require('../scripts/demo-shop/scenario');

const product = (code) => catalog.productByCode.get(code);

test('both branches keep a 35-45% margin, so neither looks wrong next to the other', () => {
  for (const item of catalog.PRODUCTS) {
    const margin = (item.price - item.cost) / item.price;
    assert.ok(margin >= 0.35 && margin <= 0.45, `${item.code} margin ${margin.toFixed(2)}`);
  }
});

test('only cosmetics suppliers carry return terms, and each product buys from a supplier of its own branch', () => {
  const cosmetics = new Set(catalog.PRODUCTS.filter((item) => item.branch === 'COSMETICS').map((item) => item.supplier));
  const fashion = new Set(catalog.PRODUCTS.filter((item) => item.branch === 'FASHION').map((item) => item.supplier));
  assert.deepEqual([...cosmetics].filter((key) => fashion.has(key)), []);
  for (const key of cosmetics) assert.ok(catalog.supplierByKey.get(key).returnPolicy);
  for (const key of fashion) assert.equal(catalog.supplierByKey.get(key).returnPolicy, undefined);
});

test('variant shares add up to the product demand', () => {
  for (const item of catalog.PRODUCTS) {
    const total = catalog.variantsOf(item).reduce((sum, variant) => sum + variant.share, 0);
    assert.ok(Math.abs(total - 1) < 1e-9, item.code);
  }
  assert.equal(catalog.variantsOf(product('TT-AOTHUN')).length, 6);
  assert.equal(catalog.variantsOf(product('MP-SERUM'))[0].key, 'MP-SERUM');
});

test('the handling mark follows the lot rules: the supplier window when it opens before the 30-day clearance', () => {
  assert.equal(catalog.markDays(product('MP-SERUM')), 45);
  assert.equal(catalog.markDays(product('MP-SRM')), 30);
  assert.equal(catalog.markDays(product('MP-TONER')), 30);
});

test('every special lot leaves the shelf on its mark day', () => {
  for (const lot of scenario.SPECIAL_LOTS) {
    if (lot.tag === 'MN2') continue; // still selling today, its mark is in three days
    assert.equal(lot.leftDay, lot.expiryDay - catalog.markDays(product(lot.product)), lot.tag);
  }
});

test('lot events happen when the lot rules allow them', () => {
  const lots = new Map(scenario.SPECIAL_LOTS.map((lot) => [lot.tag, lot]));
  for (const event of scenario.LOT_EVENTS) {
    const lot = lots.get(event.lot);
    const item = product(lot.product);
    const daysLeft = lot.expiryDay - event.day;
    if (event.kind === 'QUARANTINE') assert.ok(daysLeft <= catalog.markDays(item) && daysLeft > 0, `${event.lot} quarantined before its mark`);
    if (event.kind === 'VENDOR_RETURN') {
      const policy = catalog.supplierByKey.get(item.supplier).returnPolicy;
      assert.ok(daysLeft >= policy.minDaysLeft && daysLeft <= policy.maxDaysLeft, `${event.lot} returned outside the window`);
      assert.ok(!catalog.NOT_RETURNABLE.some((row) => row.product === item.code));
    }
    if (event.kind === 'SCRAP' || event.kind === 'APPROVE_SCRAP') assert.ok(daysLeft < 0, `${event.lot} scrapped before expiry`);
  }
  // The quarantine of SRMQ waits for a window that opens after today.
  const srmq = lots.get('SRMQ');
  assert.ok(srmq.expiryDay - catalog.supplierByKey.get('TH').returnPolicy.maxDaysLeft > 0);
  // The cleanser lot can go back today.
  const ttr = lots.get('TTR');
  const hb = catalog.supplierByKey.get('HB').returnPolicy;
  assert.ok(ttr.expiryDay >= hb.minDaysLeft && ttr.expiryDay <= hb.maxDaysLeft);
});

test('special lots are sized to sell down to their leftover by the mark, in order multiples', () => {
  const lot = scenario.SPECIAL_LOTS.find((item) => item.tag === 'SRM1');
  const qty = scenario.specialLotQty(lot, -100);
  assert.equal(qty % product('MP-SRM').orderMultiple, 0);
  assert.ok(qty >= 2.4 * 42 + 20 && qty <= 2.4 * 42 * 1.02 + 20 + 6, String(qty));
  const opening = scenario.SPECIAL_LOTS.find((item) => item.tag === 'TN1');
  assert.ok(scenario.specialLotQty(opening, -100) > scenario.specialLotQty(opening, -80));
});

test('the same seed plays the same day; another seed plays another', () => {
  const live = () => true;
  const one = scenario.planDay(-10, '2026-11-27', 7, null, live);
  assert.deepEqual(scenario.planDay(-10, '2026-11-27', 7, null, live), one);
  assert.notDeepEqual(scenario.planDay(-10, '2026-11-27', 8, null, live), one);
});

test('a day of orders: baskets of 1-3 different SKUs, in opening hours, in time order', () => {
  const orders = scenario.planDay(-10, '2026-11-27', 2026, null, () => true);
  assert.ok(orders.length > 10 && orders.length < 60, String(orders.length));
  let last = 0;
  for (const order of orders) {
    assert.ok(order.lines.length >= 1 && order.lines.length <= 3);
    assert.equal(new Set(order.lines.map((line) => line.key)).size, order.lines.length);
    assert.ok(order.minute >= scenario.hm(8) && order.minute < scenario.hm(21));
    assert.ok(order.minute >= last);
    last = order.minute;
  }
});

test('demand follows the story: launch, trends, promotions and weekends', () => {
  const weekday = '2026-11-25'; // Wednesday
  assert.equal(scenario.demandOn(product('MP-DAUGOI'), -19, weekday, null), 0);
  assert.ok(scenario.demandOn(product('MP-DAUGOI'), -10, weekday, null) > 0);
  assert.ok(scenario.demandOn(product('TT-HOODIE'), 0, weekday, null) > 3 * scenario.demandOn(product('TT-HOODIE'), -50, weekday, null));
  assert.equal(scenario.demandOn(product('TT-SNEAKER'), -10, weekday, null), product('TT-SNEAKER').demand / 2);
  assert.ok(scenario.demandOn(product('TT-NON'), -5, weekday, null) > product('TT-NON').demand);
  assert.ok(scenario.demandOn(product('MP-SERUM'), -10, '2026-11-28', null) > scenario.demandOn(product('MP-SERUM'), -10, weekday, null));
  assert.equal(scenario.demandOn(product('TT-KHOACGIO'), -10, weekday, null), 0);
});

test('the store-wide sale lands on the last double day of the history', () => {
  assert.equal(scenario.doubleDay(-100, '2026-12-07'), -26); // 11/11
  assert.equal(scenario.doubleDay(-20, '2026-12-07'), null);
  assert.equal(scenario.doubleDay(-100, '2026-12-15'), -3); // 12/12
});

test('the calendar: rent on the 1st, utilities and payroll on the 5th, a shift expense on Mondays', () => {
  assert.deepEqual(scenario.expensesOn('2026-12-01', 1).map((row) => row.category), ['DEMO-RENT']);
  assert.deepEqual(scenario.expensesOn('2026-12-05', 1).map((row) => row.category), ['DEMO-UTILITIES', 'DEMO-INTERNET']);
  assert.deepEqual(scenario.expensesOn('2026-12-03', 1), []);
  assert.ok(scenario.payrollDue('2026-12-05'));
  assert.ok(scenario.shiftExpenseOn('2026-11-30', 1)); // Monday
  assert.equal(scenario.shiftExpenseOn('2026-12-01', 1), null);
});

test('shop time: a day and minute in Vietnam map to the right moment', () => {
  assert.equal(scenario.atShop('2026-12-07', scenario.hm(8)).toISOString(), '2026-12-07T01:00:00.000Z');
  assert.equal(scenario.isoDay(new Date('2026-12-06T17:30:00Z')), '2026-12-07');
  assert.equal(scenario.addDays('2026-12-30', 3), '2027-01-02');
});

test('cost changes apply from their day on', () => {
  assert.equal(scenario.costOn(product('MP-KDD'), -80), 205000);
  assert.equal(scenario.costOn(product('MP-KDD'), -40), 215000);
  assert.equal(scenario.costOn(product('MP-KDD'), -3), 232000);
  assert.equal(scenario.costOn(product('MP-SERUM'), -3), 195000);
});

test('days added later keep a weekly analysis and a Thursday return', () => {
  assert.ok(scenario.analysisOn(-7) && scenario.analysisOn(0) && scenario.analysisOn(7));
  assert.ok(!scenario.analysisOn(-8) && !scenario.analysisOn(3));
  assert.ok(scenario.customerReturnOn(true, '2026-12-07'));
  assert.ok(scenario.customerReturnOn(false, '2026-12-10')); // Thursday
  assert.ok(!scenario.customerReturnOn(false, '2026-12-08'));
  assert.equal(scenario.daysBetween('2026-12-07', '2026-12-09'), 2);
  assert.equal(scenario.daysBetween('2026-12-30', '2027-01-02'), 3);
});

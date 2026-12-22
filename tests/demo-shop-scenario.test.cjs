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
  // A story told on 1 September: the lot sells from June to mid-July, with no event or promotion to lift it, only the
  // busier weekends: what customers are drawn from, two standard deviations more, and what should be left.
  const qty = scenario.specialLotQty(lot, -100, '2026-09-01');
  const sold = scenario.expectedUnits(product('MP-SRM'), -90, -48, '2026-09-01', scenario.doubleDay(-100, '2026-09-01'));
  assert.ok(Math.abs(sold - 2.4 * 42 * (2 * 1.3 + 0.85 + 4) / 7) < 1, String(sold));
  assert.equal(qty % product('MP-SRM').orderMultiple, 0);
  assert.ok(qty >= sold + 2 * Math.sqrt(sold) + 20 && qty < sold + 2 * Math.sqrt(sold) + 20 + 6, String(qty));
  const opening = scenario.SPECIAL_LOTS.find((item) => item.tag === 'TN1');
  assert.ok(scenario.specialLotQty(opening, -100, '2026-09-01') > scenario.specialLotQty(opening, -80, '2026-09-01'));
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
  const weekday = '2026-11-04'; // Wednesday, no event near
  assert.equal(scenario.demandOn(product('MP-DAUGOI'), -19, weekday, null), 0);
  assert.ok(scenario.demandOn(product('MP-DAUGOI'), -10, weekday, null) > 0);
  assert.ok(scenario.demandOn(product('TT-HOODIE'), 0, weekday, null) > 3 * scenario.demandOn(product('TT-HOODIE'), -50, weekday, null));
  assert.equal(scenario.demandOn(product('TT-SNEAKER'), -10, weekday, null), product('TT-SNEAKER').demand / 2);
  assert.ok(scenario.demandOn(product('TT-NON'), -5, weekday, null) > product('TT-NON').demand);
  assert.ok(scenario.demandOn(product('MP-SERUM'), -10, '2026-11-07', null) > scenario.demandOn(product('MP-SERUM'), -10, weekday, null));
  // Earlier promotions lift by their own amount.
  assert.equal(scenario.demandOn(product('TT-JEAN'), -45, weekday, null), product('TT-JEAN').demand * 1.6);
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

test('list price changes apply from their day on, keep the margin and move demand by the elasticity', () => {
  assert.equal(scenario.priceOn(product('MP-KDD'), -25), 350000);
  assert.equal(scenario.priceOn(product('MP-KDD'), -24), 380000);
  assert.equal(scenario.priceOn(product('MP-MASCARA'), -11), 225000);
  assert.equal(scenario.priceOn(product('MP-MASCARA'), 0), 209000);
  assert.equal(scenario.priceOn(product('MP-SERUM'), 0), 320000);
  for (const [code, changes] of Object.entries(scenario.PRICE_CHANGES)) {
    for (const change of changes) {
      const margin = (change.price - scenario.costOn(product(code), change.from)) / change.price;
      assert.ok(margin >= 0.35 && margin <= 0.45, `${code} margin ${margin.toFixed(2)} after the change`);
    }
  }
  const weekday = '2026-11-04'; // same calendar day, so only the price differs
  const ratio = scenario.demandOn(product('MP-KDD'), -20, weekday, null) / scenario.demandOn(product('MP-KDD'), -30, weekday, null);
  assert.ok(Math.abs(ratio - (380000 / 350000) ** -scenario.PRICE_ELASTICITY) < 1e-9);
  assert.ok(scenario.demandOn(product('MP-MASCARA'), -5, weekday, null) > scenario.demandOn(product('MP-MASCARA'), -15, weekday, null));
});

test('a product whose list price changes runs no promotion, so the change alone moves its sales', () => {
  for (const today of ['2026-12-22', '2027-03-10', '2027-06-01']) {
    for (const promotion of scenario.promotionsFor(today)) {
      for (const code of Object.keys(scenario.PRICE_CHANGES)) assert.ok(!promotion.products.includes(code), `${promotion.key} on ${code}`);
    }
  }
});

test('days added later keep a weekly analysis and a Thursday return', () => {
  assert.ok(scenario.analysisOn(-7, -200) && scenario.analysisOn(0, -200) && scenario.analysisOn(7, -200));
  assert.ok(!scenario.analysisOn(-8, -200) && !scenario.analysisOn(3, -200));
  // Weekly from the day there are five weeks of history.
  assert.ok(scenario.analysisOn(-161, -200) && !scenario.analysisOn(-168, -200));
  assert.ok(scenario.customerReturnOn(true, '2026-12-07'));
  assert.ok(scenario.customerReturnOn(false, '2026-12-10')); // Thursday
  assert.ok(!scenario.customerReturnOn(false, '2026-12-08'));
  assert.equal(scenario.daysBetween('2026-12-07', '2026-12-09'), 2);
  assert.equal(scenario.daysBetween('2026-12-30', '2027-01-02'), 3);
});

test('events lift each group on the calendar windows the forecast model and the factors use', () => {
  const lipstick = product('MP-SONKEM'), cream = product('MP-KDA'), cleanser = product('MP-SRM'), shirt = product('TT-AOTHUN'), socks = product('TT-VO');
  // Build-up of 20/10 (five days before): make-up more than doubles, skin care rises, cleansers and clothes do not move.
  assert.equal(scenario.eventLift(lipstick, '2026-10-17'), 2.3);
  assert.equal(scenario.eventLift(cream, '2026-10-17'), 1.4);
  assert.equal(scenario.eventLift(cleanser, '2026-10-17'), 1);
  assert.equal(scenario.eventLift(shirt, '2026-10-17'), 1);
  // After it every group slows down, make-up most.
  assert.equal(scenario.eventLift(cleanser, '2026-10-21'), 0.85);
  assert.equal(scenario.eventLift(lipstick, '2026-10-21'), 0.75);
  // Around 11/11 and through the Black Friday days clothes jump and fall back after; accessories do not move.
  assert.equal(scenario.eventLift(shirt, '2026-11-10'), 1.8);
  assert.equal(scenario.eventLift(shirt, '2026-11-29'), 1.8);
  assert.equal(scenario.eventLift(shirt, '2026-11-12'), 0.7);
  assert.equal(scenario.eventLift(socks, '2026-11-10'), 1);
  // 7/7 is not a shopping day the model knows; an ordinary day lifts nothing.
  assert.equal(scenario.eventLift(shirt, '2026-07-06'), 1);
  assert.equal(scenario.eventLift(lipstick, '2026-11-04'), 1);
});

test('occasion promotions run over the build-up of the last two gift and shopping days, and sell more than both alone', () => {
  const today = '2026-12-17';
  const all = scenario.promotionsFor(today);
  const occasions = all.filter((promotion) => promotion.key.startsWith('OCCASION'));
  const groups = occasions.map((promotion) => {
    const phases = Array.from({ length: promotion.to - promotion.from + 1 }, (_, offset) => scenario.phasesOn(scenario.addDays(today, promotion.from + offset)));
    // Every day of it is in the build-up of one gift or shopping day.
    for (const day of phases) assert.ok(day.some(({ phase }) => phase === 0), promotion.key);
    return phases[0].find(({ phase }) => phase === 0).group;
  });
  assert.equal(groups.filter((group) => group === 'gift').length, 2);
  assert.equal(groups.filter((group) => group === 'shopping_day').length, 2);
  for (let index = 1; index < occasions.length; index++) assert.ok(occasions[index].from > occasions[index - 1].to);
  // The waves keep two days clear of them.
  for (const wave of all.filter((promotion) => promotion.key.startsWith('WAVE'))) {
    for (const occasion of occasions) assert.ok(wave.to < occasion.from - 2 || wave.from > occasion.to + 2, `${wave.key} ${occasion.key}`);
  }
  // On such a day a product sells its promotion lift x its event lift x the occasion's own lift.
  const occasion = occasions[0];
  const code = occasion.products[0];
  const day = occasion.from, iso = scenario.addDays(today, day);
  const spec = product(code);
  const withoutPromotion = scenario.demandOn({ ...spec, code: 'NONE' }, day, iso, null);
  const expected = withoutPromotion * scenario.reactionOf(spec).promotion * scenario.OCCASION_PROMOTION_LIFT;
  assert.ok(Math.abs(scenario.demandOn(spec, day, iso, null) / expected - 1) < 1e-9);
});

test('promotions run one after another on rotating products, never on an event day, and lift by the group', () => {
  const today = '2026-12-10';
  const waves = scenario.promotionsFor(today).filter((promotion) => promotion.key.startsWith('WAVE'));
  assert.ok(waves.length >= 6, String(waves.length));
  for (const wave of waves) {
    for (let day = wave.from; day <= wave.to; day++) assert.deepEqual(scenario.phasesOn(scenario.addDays(today, day)), [], `${wave.key} ${day}`);
    assert.ok(wave.to <= -7);
  }
  for (let index = 1; index < waves.length; index++) assert.ok(waves[index].from > waves[index - 1].to);
  // Each product of the rotation runs at least two promotions in the history.
  for (const code of ['MP-SONKEM', 'TT-AOTHUN', 'MP-SERUM', 'TT-VO']) assert.ok(waves.filter((wave) => wave.products.includes(code)).length >= 2, code);
  const day = waves[0].from, iso = scenario.addDays(today, day);
  // The same weekday a week earlier, an ordinary day.
  const plain = (code) => scenario.demandOn(product(code), day - 7, scenario.addDays(today, day - 7), null);
  assert.ok(Math.abs(scenario.demandOn(product('MP-SONKEM'), day, iso, null) / plain('MP-SONKEM') - 2) < 1e-9);
  assert.ok(Math.abs(scenario.demandOn(product('MP-SRM'), day, iso, null) / plain('MP-SRM') - 1) < 1e-9);
});

require('ts-node/register/transpile-only');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const clock = require('../src/shared/dates/demo-clock');

test('raw SQL asks the database clock unless the demo script set the time', () => {
  clock.useProcessClock(false);
  assert.equal(clock.demoNow(), null);
  assert.equal(clock.sqlNow().sql, 'NOW()');
});

test('the demo script moves Date, Date.now and the SQL clock together, and keeps Date behaving like Date', () => {
  const RealDate = Date;
  const time = require('../scripts/demo-shop/fake-time');
  try {
    time.setNow(new RealDate('2026-08-01T03:00:00Z'));
    assert.ok(Math.abs(Date.now() - RealDate.UTC(2026, 7, 1, 3)) < 1000);
    assert.equal(new Date().toISOString().slice(0, 10), '2026-08-01');
    assert.equal(new Date('2025-01-02').toISOString(), '2025-01-02T00:00:00.000Z');
    assert.equal(Date.UTC(2026, 0, 1), RealDate.UTC(2026, 0, 1));
    assert.equal(typeof Date(), 'string');
    assert.ok(new Date() instanceof RealDate && new RealDate() instanceof Date);
    assert.equal(clock.demoNow().toISOString().slice(0, 10), '2026-08-01');
    const sql = clock.sqlNow();
    assert.match(sql.sql, /::timestamptz/);
    assert.equal(sql.values[0].toISOString().slice(0, 10), '2026-08-01');
  } finally {
    time.resetNow();
    globalThis.Date = RealDate;
    clock.useProcessClock(false);
  }
});

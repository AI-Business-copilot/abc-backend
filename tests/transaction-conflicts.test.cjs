require('ts-node/register/transpile-only');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
let attempts, workCalls, failures, failure, committed;
const db = require.resolve('../src/shared/infrastructure/database/prisma.client');
require.cache[db] = { id: db, filename: db, loaded: true, exports: { prisma: {
  $transaction: async (work, options) => {
    attempts++;
    assert.equal(options.isolationLevel, 'Serializable');
    const staged = { ...committed };
    const result = await work(staged);
    if (failures-- > 0) throw failure;
    committed = staged;
    return result;
  },
} } };
const { atomic } = require('../src/modules/purchases/purchases-transaction');
const { isTransactionConflict } = require('../src/shared/infrastructure/database/transaction-conflict');
const { errorHandler } = require('../src/shared/http/error-handler');
const adapterConflict = () => Object.assign(new Error('TransactionWriteConflict'), { name: 'DriverAdapterError', cause: { originalCode: '40001', originalMessage: 'could not serialize access due to read/write dependencies among transactions', kind: 'TransactionWriteConflict' } });
const write = async tx => { workCalls++; tx.stock--; tx.payments++; return 'paid'; };
beforeEach(() => { attempts = 0; workCalls = 0; failures = 0; failure = adapterConflict(); committed = { stock: 10, payments: 0 }; });

test('the exact adapter commit error from the sales log retries the whole rolled-back transaction', async () => {
  failures = 1;
  assert.equal(await atomic(write), 'paid');
  assert.equal(attempts, 2); assert.equal(workCalls, 2);
  assert.deepEqual(committed, { stock: 9, payments: 1 });
});

test('persistent adapter conflicts stop after three attempts and produce 409 without any writes', async () => {
  failures = 10;
  await assert.rejects(atomic(write), { statusCode: 409 });
  assert.equal(attempts, 3); assert.deepEqual(committed, { stock: 10, payments: 0 });
});

test('recognizes Prisma, raw PostgreSQL, nested adapter and wrapped commit conflicts', () => {
  for (const error of [
    { code: 'P2034' }, { code: '40001' }, { sqlState: '40P01' },
    { cause: { originalCode: '40001' } }, { cause: { kind: 'TransactionWriteConflict' } },
    { meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } },
    { code: 'RUNTIME.TRANSACTION_COMMIT_FAILED', cause: { sqlState: '40001' } },
  ]) assert.equal(isTransactionConflict(error), true);
  const cycle = {}; cycle.cause = cycle;
  assert.equal(isTransactionConflict(cycle), false);
});

test('does not repeat ambiguous network/commit timeouts, unique constraints or business errors', async () => {
  for (const error of [{ code: 'P2002' }, { code: 'P2028' }, { code: 'ETIMEDOUT' }, { cause: { originalCode: '23505' } }, new Error('TransactionWriteConflict mentioned only in text')]) {
    attempts = 0; failures = 1; failure = error;
    await assert.rejects(atomic(write), value => value === error);
    assert.equal(attempts, 1); assert.deepEqual(committed, { stock: 10, payments: 0 });
  }
});

test('HTTP fallback reports adapter conflicts as 409 rather than an unhandled 500', () => {
  let status, body;
  const response = { status(value) { status = value; return this; }, json(value) { body = value; } };
  errorHandler(adapterConflict(), { method: 'POST', path: '/api/sales/orders' }, response, () => {});
  assert.equal(status, 409); assert.ok(body.error);
});

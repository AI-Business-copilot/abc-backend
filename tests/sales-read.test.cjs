const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
require('ts-node/register/transpile-only');
const { Prisma } = require('@prisma/client');
const D = value => new Prisma.Decimal(value);
const businessId = '11111111-1111-4111-8111-111111111111';
const orderId = '22222222-2222-4222-8222-222222222222';
let calls, rows, groups, detail;
const db = {
  order: {
    findMany: async args => { calls.push(['rows', args]); return rows; },
    groupBy: async args => { calls.push(['stats', args]); return groups.filter(row => !args.where.status || row.status === args.where.status); },
    count: () => { throw new Error('Duplicate order count'); },
    aggregate: () => { throw new Error('Duplicate order aggregate'); },
    findFirst: async args => { calls.push(['detail', args]); return args.where.businessId === businessId ? detail : null; },
  },
  inventoryLedger: { findMany: async args => { calls.push(['ledger', args]); return [{ id: 'ledger', quantityChanged: -2 }]; } },
  customerReturn: {
    groupBy: async args => { calls.push(['pageReturns', args]); return [{ originalOrderId: orderId, _count: { id: 1 }, _sum: { totalRefundAmount: D('12.34') } }]; },
    aggregate: async args => { calls.push(['returnTotal', args]); return { _sum: { totalRefundAmount: D('12.34') } }; },
    findMany: () => { throw new Error('Returns must be joined with the receipt'); },
    findFirst: () => { throw new Error('Exchange must be joined with the receipt'); },
  },
};
const dbPath = require.resolve('../src/shared/infrastructure/database/prisma.client.ts');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { prisma: {
  ...db, $transaction: async read => { calls.push(['transaction']); return read(db); },
} } };
const { salesService } = require('../src/modules/sales/sales.service.ts');
beforeEach(() => {
  calls = [];
  groups = [
    { status: 'DRAFT', _count: { id: 2 }, _sum: { totalNetAmount: D('200.02'), discountAmount: D('10.03') } },
    { status: 'COMPLETED', _count: { id: 5 }, _sum: { totalNetAmount: D('500.05'), discountAmount: D('25.02') } },
    { status: 'CANCELLED', _count: { id: 3 }, _sum: { totalNetAmount: D('300'), discountAmount: D(0) } },
  ];
  rows = [{ id: orderId, status: 'COMPLETED', orderItems: [{ quantity: 2, variant: { template: { name: 'Sản phẩm' } } }], orderPayments: [{ paymentMethod: 'CASH' }], customer: { name: 'Khách hàng' } }];
  detail = { ...rows[0], customerReturns: [{ id: 'return', customerReturnItems: [] }], exchangeFromReturn: { id: 'exchange' } };
});

test('one grouped scan returns exact revenue, full pagination totals and cards even on an empty page', async () => {
  rows = [];
  const result = await salesService.list(businessId, { page: '99', compact: 'true' });
  assert.equal(result.items.length, 0);
  assert.equal(result.pagination.total, 10);
  assert.equal(result.summary.revenueOrderCount, 7);
  assert.equal(result.summary.totalNetAmount, '700.07');
  assert.equal(result.summary.totalDiscountAmount, '35.05');
  assert.equal(result.summary.draftCount, 2);
  assert.equal(result.summary.completedCount, 5);
  assert.equal(calls.filter(([name]) => name === 'stats').length, 1);
  assert.equal(calls.some(([name]) => name === 'pageReturns'), false);
  const where = calls.find(([name]) => name === 'stats')[1].where;
  assert.equal(where.businessId, businessId);
});

test('compact lists retain products summary, customer and payment methods without full order lines', async () => {
  const result = await salesService.list(businessId, { compact: 'true' });
  assert.equal(result.items[0].itemsSummary, 'Sản phẩm (2 SP)');
  assert.equal(result.items[0].customer.name, 'Khách hàng');
  assert.equal(result.items[0].orderPayments[0].paymentMethod, 'CASH');
  assert.equal(result.items[0].returnCount, 1);
  assert.equal(result.items[0].returnedAmount, 12);
  assert.equal(result.items[0].orderItems, undefined);
  const args = calls.find(([name]) => name === 'rows')[1];
  assert.deepEqual(args.include.orderPayments, { select: { paymentMethod: true } });
  assert.ok(args.include.orderItems.select.quantity);
  const full = await salesService.list(businessId, {});
  assert.equal(full.items[0].orderItems.length, 1);
});

test('explicit cancelled filtering retains its original revenue semantics', async () => {
  const result = await salesService.list(businessId, { status: 'CANCELLED' });
  assert.equal(result.pagination.total, 3);
  assert.equal(result.summary.revenueOrderCount, 3);
  assert.equal(result.summary.totalNetAmount, '300.00');
});

test('receipt loads joined returns and exchange without an extra transaction or stock ledger query', async () => {
  const result = await salesService.get(businessId, orderId, false);
  assert.deepEqual(result.customerReturns, detail.customerReturns);
  assert.deepEqual(result.exchangeFromReturn, detail.exchangeFromReturn);
  assert.deepEqual(result.inventoryLedger, []);
  assert.deepEqual(calls.map(([name]) => name), ['detail']);
  const args = calls[0][1];
  assert.equal(args.where.businessId, businessId);
  assert.equal(args.include.customerReturns.where.businessId, businessId);
  assert.equal(args.include.exchangeFromReturn.where.businessId, businessId);
});

test('explicit ledger requests retain the transaction and tenant-filtered ledger', async () => {
  const result = await salesService.get(businessId, orderId);
  assert.equal(result.inventoryLedger.length, 1);
  assert.deepEqual(calls.map(([name]) => name), ['transaction', 'detail', 'ledger']);
  assert.deepEqual(calls[2][1].where, { businessId, referenceDocType: 'ORDER', referenceDocId: orderId });
  calls = [];
  await assert.rejects(salesService.get('33333333-3333-4333-8333-333333333333', orderId, false), e => e.statusCode === 404);
  assert.deepEqual(calls.map(([name]) => name), ['detail']);
});

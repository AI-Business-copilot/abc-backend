const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
const { Prisma } = require('@prisma/client');
const D = n => new Prisma.Decimal(n);
const bid = '11111111-1111-4111-8111-111111111111', oid = '22222222-2222-4222-8222-222222222222';
const uid = '33333333-3333-4333-8333-333333333333', vid = '44444444-4444-4444-8444-444444444444';
let order, balance, entries, provider, creates, remoteExists, timeoutAfterCreate, shiftOpen, commitAfterCreate;
const variant = { id: vid, sku: 'SKU', isActive: true, basePrice: D(100), costPrice: D(50), template: { id: vid, hasLotTracking: false } };
const tx = {
  businessPaymentSettings: { findUnique: async () => null },
  orderAttention: null,
  user: { findUnique: async () => ({ id: uid, status: 'ACTIVE' }) },
  cashShift: { findFirst: async () => shiftOpen ? { id: 'shift' } : null },
  $queryRaw: async () => [{ id: 'shift' }],
  order: {
    findFirst: async ({ where }) => where.id === oid && where.businessId === bid ? { ...order, orderItems: [...order.orderItems], orderPayments: [...order.orderPayments] } : null,
    update: async ({ data }) => Object.assign(order, data),
    updateMany: async ({ data }) => Object.assign(order, data),
  },
  inventoryCostEvent: { create: async ({ data }) => data },
  productVariant: { update: async ({ data }) => Object.assign(variant, data), findFirst: async () => variant },
  variantQuarantine: { findFirst: async () => null },
  inventoryBalance: { aggregate: async () => ({ _sum: { quantityOnHand: balance.quantityOnHand, damagedQuantity: balance.damagedQuantity ?? 0, heldQuantity: balance.heldQuantity ?? 0 } }), findMany: async () => [balance], update: async ({ data }) => Object.assign(balance, data) },
  orderItem: { deleteMany: async () => { order.orderItems = []; }, create: async ({ data }) => order.orderItems.push(data) },
  orderPayment: { create: async ({ data }) => order.orderPayments.push(data) },
  inventoryLedger: { create: async ({ data }) => entries.push(data) },
};
function stub(path, exports) { const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports }; }
stub('../src/shared/infrastructure/database/prisma.client.ts', { prisma: { ...tx, $transaction: async fn => {
  const previous = { ...order };
  const result = await fn(tx);
  if (commitAfterCreate > 0 && !previous.payosPayment && order.payosPayment) { commitAfterCreate--; order = previous; throw Object.assign(new Error('TransactionWriteConflict'), { cause: { originalCode: '40001', kind: 'TransactionWriteConflict' } }); }
  return result;
} } });
stub('../src/modules/promotions/promotions.service.ts', { promotionsService: {
  priceCart: async () => ({ total: D(0), orderLevel: null, plan: { orderLevelAmount: D(0) }, segmentsByVariant: new Map() }),
  assertPricingStillValid: async () => {},
} });
const { payosClient } = require('../src/modules/sales/payos.client.ts');
const { SalesService } = require('../src/modules/sales/sales.service.ts');
const service = new SalesService();
const keys = ['PAYOS_CLIENT_ID', 'PAYOS_API_KEY', 'PAYOS_CHECKSUM_KEY', 'PAYOS_RETURN_URL', 'PAYOS_CANCEL_URL'];
const original = Object.fromEntries(keys.map(k => [k, process.env[k]]));
beforeEach(() => {
  keys.forEach(k => { process.env[k] = k.includes('URL') ? 'http://localhost:5173' : 'test'; });
  entries = []; creates = 0; remoteExists = false; timeoutAfterCreate = false; shiftOpen = true; commitAfterCreate = 0;
  order = { id: oid, businessId: bid, cashierId: uid, shiftId: 'shift', status: 'DRAFT', totalNetAmount: D(100), discountAmount: D(0), payosOrderCode: '12345678901', payosPayment: null,
    orderPayments: [], orderItems: [{ variantId: vid, quantity: 1, unitPrice: D(100), variant }] };
  balance = { id: 'stock', quantityOnHand: 10, lotItemId: null };
  provider = { id: 'link', amount: 100, amountPaid: 0, amountRemaining: 100, status: 'PENDING' };
  payosClient.create = async code => {
    creates++; remoteExists = true; provider.orderCode = Number(code);
    if (timeoutAfterCreate) throw new Error('ambiguous timeout');
    return { ...provider, checkoutUrl: 'https://pay.payos.vn/web/link', qrCode: 'QR' };
  };
  payosClient.get = async code => { if (!remoteExists) throw new Error('not found'); return { ...provider, orderCode: provider.orderCode ?? Number(code) }; };
  payosClient.cancel = async () => { provider.status = 'CANCELLED'; return provider; };
});
afterEach(() => { keys.forEach(k => { if (original[k] === undefined) delete process.env[k]; else process.env[k] = original[k]; }); });
const status = n => e => e.statusCode === n;

test('creating/reloading payment reuses one durable code and never collects or decrements stock', async () => {
  const first = await service.createPayos(bid, 'auth', oid);
  const code = order.payosOrderCode;
  const second = await service.createPayos(bid, 'auth', oid);
  assert.equal(creates, 1); assert.equal(order.payosOrderCode, code);
  assert.equal(first.payment.qrCode, 'QR'); assert.equal(second.status, 'PENDING');
  assert.equal(order.status, 'DRAFT'); assert.equal(balance.quantityOnHand, 10); assert.equal(entries.length, 0);
});

test('an ambiguous create timeout recovers the existing remote request', async () => {
  timeoutAfterCreate = true;
  const result = await service.createPayos(bid, 'auth', oid);
  assert.equal(creates, 1); assert.ok(order.payosOrderCode);
  assert.equal(result.payment.checkoutUrl, 'https://pay.payos.vn/web/link');
});

test('scope, cashier, shift, positive integer VND and configuration are checked before creating', async () => {
  await assert.rejects(service.createPayos(uid, 'auth', oid), status(404));
  order.cashierId = vid;
  await assert.rejects(service.createPayos(bid, 'auth', oid), status(403));
  order.cashierId = uid; shiftOpen = false;
  await assert.rejects(service.createPayos(bid, 'auth', oid), status(409));
  shiftOpen = true;
  for (const amount of [0, '100.50']) {
    order.totalNetAmount = D(amount);
    await assert.rejects(service.createPayos(bid, 'auth', oid), status(400));
  }
  delete process.env.PAYOS_API_KEY;
  await assert.rejects(service.createPayos(bid, 'auth', oid), status(503));
  assert.equal(creates, 0);
});

test('pending, partial, wrong amount/order and malformed paid data cannot complete or change stock', async () => {
  await service.createPayos(bid, 'auth', oid);
  for (const override of [
    {}, { status: 'PAID', amountPaid: 99 }, { status: 'PAID', amountPaid: undefined, amountRemaining: 0 },
    { status: 'PAID', amountPaid: 100, amountRemaining: 0, amount: 101 },
    { status: 'PAID', amountPaid: 100, amountRemaining: 0, orderCode: 123 },
  ]) {
    const saved = { ...provider }; Object.assign(provider, override);
    await assert.rejects(service.confirmPayos(bid, 'auth', oid), status(409));
    provider = saved;
  }
  assert.equal(order.status, 'DRAFT'); assert.equal(balance.quantityOnHand, 10); assert.equal(order.orderPayments.length, 0);
});

test('verified payment completes and writes stock/payment exactly once; retry is safe', async () => {
  await service.createPayos(bid, 'auth', oid);
  Object.assign(provider, { status: 'PAID', amountPaid: 100, amountRemaining: 0 });
  await service.confirmPayos(bid, 'auth', oid);
  await service.confirmPayos(bid, 'auth', oid);
  assert.equal(order.status, 'COMPLETED'); assert.equal(balance.quantityOnHand, 9);
  assert.equal(entries.length, 1); assert.equal(order.orderPayments.length, 1);
  assert.equal(order.orderPayments[0].paymentReference, `PAYOS:${order.payosOrderCode}`);
});

test('an active or partially paid request blocks cash/cancel, even after configuration is removed', async () => {
  await service.createPayos(bid, 'auth', oid);
  delete process.env.PAYOS_API_KEY;
  await assert.rejects(service.complete(bid, 'auth', oid, { confirmed: true, paymentMethod: 'CASH', amount: '100' }), status(409));
  provider.amountPaid = 1;
  await assert.rejects(service.cancel(bid, 'auth', oid, { finance: false }), status(409));
  assert.equal(order.status, 'DRAFT'); assert.equal(balance.quantityOnHand, 10);
});

test('cancelling an unpaid request cancels the provider link before the draft', async () => {
  await service.createPayos(bid, 'auth', oid);
  await service.cancel(bid, 'auth', oid, { finance: false });
  assert.equal(provider.status, 'CANCELLED'); assert.equal(order.status, 'CANCELLED'); assert.equal(balance.quantityOnHand, 10);
});

// Shared PayOS credentials cannot create a recipient for new store orders.
test('new orders cannot use the platform-wide PayOS recipient', async () => {
  order.payosOrderCode = null;
  await assert.rejects(service.createPayos(bid, 'auth', oid), status(503));
  assert.equal(creates, 0);
});

test('automatic check completes a paid order once and writes stock/payment once', async () => {
  await service.createPayos(bid, 'auth', oid);
  assert.equal((await service.checkAutomaticTransfer(bid, 'auth', oid)).completed, false);
  Object.assign(provider, { status: 'PAID', amountPaid: 100, amountRemaining: 0 });
  assert.equal((await service.checkAutomaticTransfer(bid, 'auth', oid)).completed, true);
  assert.equal((await service.checkAutomaticTransfer(bid, 'auth', oid)).completed, true);
  assert.equal(balance.quantityOnHand, 9); assert.equal(order.orderPayments.length, 1); assert.equal(entries.length, 1);
});

test('verified money with a closed shift is flagged for reconciliation without more stock/payment changes', async () => {
  await service.createPayos(bid, 'auth', oid);
  Object.assign(provider, { status: 'PAID', amountPaid: 100, amountRemaining: 0 }); shiftOpen = false;
  const state = await service.checkAutomaticTransfer(bid, 'auth', oid);
  assert.equal(state.reconciliationRequired, true); assert.equal(state.completed, false);
  assert.ok(order.paymentAttentionAt); assert.equal(order.status, 'DRAFT'); assert.equal(balance.quantityOnHand, 10);
});

test('a commit conflict after provider creation reuses its verified QR response instead of creating another link', async () => {
  commitAfterCreate = 1;
  const result = await service.createPayos(bid, 'auth', oid);
  assert.equal(creates, 1); assert.equal(result.payment.qrCode, 'QR'); assert.ok(order.payosPayment.qrCode);
  assert.equal(order.status, 'DRAFT'); assert.equal(balance.quantityOnHand, 10);
});

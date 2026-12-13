require('ts-node/register/transpile-only');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const bid = '11111111-1111-4111-8111-111111111111';
const oid = '22222222-2222-4222-8222-222222222222';
const cid = '33333333-3333-4333-8333-333333333333';
let owner, settings, order, audits, requests, connection, connections, provider;
const tx = {
  user: { findUnique: async () => ({ id: 'user', status: 'ACTIVE' }) },
  businessMembership: { findFirst: async ({ where }) => owner && where.businessId === bid && where.userId === 'user' && where.role.code === 'OWNER' ? { id: 'membership' } : null },
  businessPaymentSettings: {
    findUnique: async ({ where }) => where.businessId === bid ? settings : null,
    upsert: async ({ where, create, update }) => { assert.equal(where.businessId, bid); if (settings) Object.assign(settings, update); else settings = { ...create }; return settings; },
    createMany: async ({ data, skipDuplicates }) => { assert.equal(skipDuplicates, true); if (!settings) { settings = { ...data[0] }; requests++; } },
    updateMany: async ({ where, data }) => { if (settings && !settings.setupRequestedAt) Object.assign(settings, data); },
  },
  businessPaymentConnection: {
    create: async ({ data }) => { connection = { id: connections.length ? '44444444-4444-4444-8444-444444444444' : cid, ...data }; connections.push(connection); return connection; },
    findFirst: async ({ where }) => connections.find(item => item.id === where.id && item.businessId === where.businessId) || null,
  },
  platformAuditLog: { create: async ({ data }) => { audits.push(data); } },
  order: {
    findFirst: async ({ where }) => where.businessId === bid && (!where.id || where.id === oid) && (!where.payosOrderCode || where.payosOrderCode === order.payosOrderCode) && (!where.payosConnectionId || where.payosConnectionId === order.payosConnectionId) ? { ...order, orderPayments: [], cashier: { authUserId: 'auth' } } : null,
    update: async ({ data }) => Object.assign(order, data),
    updateMany: async ({ data }) => { Object.assign(order, data); },
    findMany: async () => order.paymentAttentionAt ? [order] : [],
  },
  cashShift: { findFirst: async () => ({ id: 'shift' }) },
  $queryRaw: async () => [{ id: 'shift' }],
};
const prisma = { ...tx, $transaction: async fn => fn(tx) };
const database = require.resolve('../src/shared/infrastructure/database/prisma.client');
require.cache[database] = { id: database, filename: database, loaded: true, exports: { prisma } };
const { bankSettingsService } = require('../src/modules/businesses/bank-settings.service');
const { encryptPaymentCredentials, decryptPaymentCredentials } = require('../src/modules/businesses/payment-credentials');
const { payosClient, payosSignature } = require('../src/modules/sales/payos.client');
const { SalesService } = require('../src/modules/sales/sales.service');
const { activeNotifications } = require('../src/modules/notifications/notifications.service');
const service = new SalesService();
const input = { bankBin: '970436', accountNumber: '0011001234567', accountName: 'NGUYEN VAN A', payos: { clientId: 'store-client', apiKey: 'store-api', checksumKey: 'store-checksum' } };
beforeEach(() => {
  owner = true; settings = null; audits = []; requests = 0; connection = null; connections = [];
  process.env.PAYMENT_CREDENTIALS_KEY = Buffer.alloc(32, 7).toString('base64');
  process.env.PAYOS_RETURN_URL = process.env.PAYOS_CANCEL_URL = 'http://localhost:5173';
  order = { id: oid, orderCode: 'POS-1', businessId: bid, cashierId: 'user', shiftId: 'shift', status: 'DRAFT', totalNetAmount: new Prisma.Decimal(176000), bankTransferQr: null, bankTransferReference: null, payosOrderCode: null, payosConnectionId: null };
  provider = { amount: 176000, amountPaid: 0, amountRemaining: 176000, status: 'PENDING', qrCode: 'STORE-QR', description: 'DH123', checkoutUrl: 'https://pay.payos.vn/web/link' };
  payosClient.create = async (code, amount, id, flow, credentials) => { assert.deepEqual(credentials, input.payos); return { ...provider, orderCode: Number(code) }; };
  payosClient.get = async (code, credentials) => { assert.deepEqual(credentials, input.payos); return { ...provider, orderCode: Number(code) }; };
});

test('staff and foreign-store owners cannot read or save credentials', async () => {
  owner = false;
  await assert.rejects(bankSettingsService.get(bid, 'auth'), { statusCode: 403 });
  await assert.rejects(bankSettingsService.save(bid, 'auth', input), { statusCode: 403 });
  owner = true;
  await assert.rejects(bankSettingsService.get(oid, 'auth'), { statusCode: 403 });
  assert.equal(connection, null);
});

test('owner saves encrypted credentials; GET and audits never expose keys', async () => {
  settings = { businessId: bid, setupRequestedAt: new Date() };
  await bankSettingsService.save(bid, 'auth', input);
  assert.equal(settings.setupRequestedAt, null);
  assert.equal(settings.payosConnectionId, cid);
  assert.deepEqual(decryptPaymentCredentials(bid, connection.encryptedCredentials), input.payos);
  const view = await bankSettingsService.get(bid, 'auth');
  assert.equal(view.automaticConfigured, true);
  for (const secret of Object.values(input.payos)) {
    assert.ok(!JSON.stringify(view).includes(secret));
    assert.ok(!JSON.stringify(audits).includes(secret));
    assert.ok(!connection.encryptedCredentials.includes(secret));
  }
});

test('encrypted credentials cannot be moved to another store or tampered with', () => {
  const blob = encryptPaymentCredentials(bid, input.payos);
  assert.throws(() => decryptPaymentCredentials(oid, blob), { statusCode: 503 });
  assert.throws(() => decryptPaymentCredentials(bid, blob.slice(0, -4) + 'AAAA'), { statusCode: 503 });
});

test('bank-only settings cannot enable automatic payment; repeated attempts notify the owner once', async () => {
  await bankSettingsService.save(bid, 'auth', { bankBin: input.bankBin, accountNumber: input.accountNumber, accountName: input.accountName });
  const first = await service.bankTransferStatus(bid, 'auth', oid, true);
  const date = settings.setupRequestedAt;
  const second = await service.bankTransferStatus(bid, 'auth', oid, true);
  assert.equal(first.reason, 'CONNECTION_REQUIRED'); assert.equal(first.configured, false);
  assert.equal(first.ownerNotified, true); assert.equal(settings.setupRequestedAt, date);
  assert.equal(second.payment, null); assert.equal(order.payosOrderCode, null);
});

function configureServerKeys(t) {
  const values = { PAYOS_CLIENT_ID: input.payos.clientId, PAYOS_API_KEY: input.payos.apiKey, PAYOS_CHECKSUM_KEY: input.payos.checksumKey };
  const original = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}

test('server environment credentials create a QR only for the store account verified by PayOS', async t => {
  configureServerKeys(t);
  await bankSettingsService.save(bid, 'auth', { bankBin: input.bankBin, accountNumber: input.accountNumber, accountName: input.accountName });
  assert.equal(settings.payosConnectionId, null);
  t.mock.method(payosClient, 'create', async (code, amount, id, flow, credentials) => {
    assert.deepEqual(credentials.expectedRecipient, { bankBin: input.bankBin, accountNumber: input.accountNumber });
    return { ...provider, orderCode: Number(code), bin: input.bankBin, accountNumber: input.accountNumber };
  });
  // The GET response contains no account fields; the verified create snapshot is retained.
  t.mock.method(payosClient, 'get', async code => ({ ...provider, orderCode: Number(code) }));
  owner = false;
  const state = await service.bankTransferStatus(bid, 'auth', oid, true);
  assert.equal(state.payment.qrCode, 'STORE-QR'); assert.equal(settings.payosConnectionId, cid);
  assert.equal(order.status, 'DRAFT'); assert.ok(!JSON.stringify(state).includes(input.payos.apiKey));
});

test('server keys for a different recipient never expose a QR or become the store active connection', async t => {
  configureServerKeys(t);
  await bankSettingsService.save(bid, 'auth', { bankBin: input.bankBin, accountNumber: input.accountNumber, accountName: input.accountName });
  t.mock.method(payosClient, 'create', async code => ({ ...provider, orderCode: Number(code), bin: input.bankBin, accountNumber: 'DIFFERENT-ACCOUNT' }));
  await assert.rejects(service.bankTransferStatus(bid, 'auth', oid, true), { statusCode: 503 });
  assert.equal(settings.payosConnectionId, null); assert.equal(order.payosPayment, undefined);
  assert.equal(order.status, 'DRAFT');
});

test('missing configuration notifications are owner-only and resolve after a connection is saved', async () => {
  await service.bankTransferStatus(bid, 'auth', oid, true);
  const scope = { businessId: bid, userId: 'user', permissions: [], checkBankSetup: true };
  owner = false; assert.deepEqual(await activeNotifications(scope), []);
  owner = true; assert.equal((await activeNotifications(scope))[0].type, 'BANK_SETUP_REQUIRED');
  await bankSettingsService.save(bid, 'auth', input);
  assert.deepEqual(await activeNotifications(scope), []);
});

test('new QR uses private store credentials and cashiers receive instructions only', async () => {
  await bankSettingsService.save(bid, 'auth', input); owner = false;
  const result = await service.bankTransferStatus(bid, 'auth', oid, true);
  assert.equal(result.payment.qrCode, 'STORE-QR'); assert.equal(result.status, 'PENDING');
  assert.ok(!('apiKey' in result.payment)); assert.ok(!('accountNumber' in result.payment));
  assert.equal(order.payosConnectionId, cid); assert.equal(order.status, 'DRAFT');
  await assert.rejects(service.bankTransferStatus(oid, 'auth', oid, true), { statusCode: 404 });
});

test('legacy displayed manual QR is never replaced or silently treated as paid', async () => {
  await bankSettingsService.save(bid, 'auth', input);
  order.bankTransferQr = 'OLD-QR'; order.bankTransferReference = 'OLD';
  const result = await service.bankTransferStatus(bid, 'auth', oid, true);
  assert.equal(result.reason, 'LEGACY_QR'); assert.equal(result.payment, null);
  assert.equal(order.payosOrderCode, null); assert.equal(order.status, 'DRAFT');
});

test('pending/partial provider states cannot invoke completion; PAID checks are automatic', async t => {
  await bankSettingsService.save(bid, 'auth', input);
  await service.bankTransferStatus(bid, 'auth', oid, true);
  const finish = t.mock.method(service, 'confirmPayos', async () => ({ completed: true }));
  const pending = await service.checkAutomaticTransfer(bid, 'auth', oid);
  assert.equal(pending.completed, false); assert.equal(finish.mock.callCount(), 0);
  provider.status = 'PAID'; provider.amountPaid = 175999; provider.amountRemaining = 1;
  await assert.rejects(service.checkAutomaticTransfer(bid, 'auth', oid), { statusCode: 409 });
  assert.equal(finish.mock.callCount(), 0);
  provider.amountPaid = 176000; provider.amountRemaining = 0;
  assert.equal((await service.checkAutomaticTransfer(bid, 'auth', oid)).completed, true);
  assert.equal(finish.mock.callCount(), 1);
});

test('webhook must have the exact merchant signature and scopes its order before completing', async t => {
  await bankSettingsService.save(bid, 'auth', input);
  await service.bankTransferStatus(bid, 'auth', oid, true);
  const check = t.mock.method(service, 'checkAutomaticTransfer', async () => ({ completed: true }));
  const data = { orderCode: Number(order.payosOrderCode), amount: 176000, currency: 'VND', code: '00' };
  await assert.rejects(service.payosWebhook(bid, cid, { data, signature: payosSignature(data, 'wrong-key') }), { statusCode: 401 });
  assert.equal(check.mock.callCount(), 0);
  await service.payosWebhook(bid, cid, { data, signature: payosSignature(data, input.payos.checksumKey) });
  assert.deepEqual(check.mock.calls[0].arguments, [bid, 'auth', oid]);
  await assert.rejects(service.payosWebhook(oid, cid, { data, signature: payosSignature(data, input.payos.checksumKey) }), { statusCode: 404 });
});

test('rotating a store connection preserves the credential version of an in-flight payment', async () => {
  await bankSettingsService.save(bid, 'auth', input);
  await service.bankTransferStatus(bid, 'auth', oid, true);
  await bankSettingsService.save(bid, 'auth', { ...input, payos: { clientId: 'new-client', apiKey: 'new-api', checksumKey: 'new-checksum' } });
  assert.notEqual(settings.payosConnectionId, cid); assert.equal(order.payosConnectionId, cid);
  // The provider stub rejects new credentials for the old request.
  assert.equal((await service.bankTransferStatus(bid, 'auth', oid)).status, 'PENDING');
});

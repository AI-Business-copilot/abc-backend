const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
require('ts-node/register/transpile-only');
const { payosClient, payosConfigured, payosSignature, assertPayosUnpaid, assertPayosRecipient } = require('../src/modules/sales/payos.client.ts');
const keys = ['PAYOS_CLIENT_ID', 'PAYOS_API_KEY', 'PAYOS_CHECKSUM_KEY', 'PAYOS_RETURN_URL', 'PAYOS_CANCEL_URL', 'PAYOS_SESSION_RETURN_URL', 'PAYOS_SESSION_CANCEL_URL', 'PAYOS_MONTHLY_RETURN_URL', 'PAYOS_MONTHLY_CANCEL_URL'];
const original = Object.fromEntries(keys.map(k => [k, process.env[k]]));
const realFetch = global.fetch;
let calls;
const signed = data => ({ ok: true, json: async () => ({ code: '00', data, signature: payosSignature(data, 'checksum') }) });
beforeEach(() => {
  keys.forEach((key, i) => { process.env[key] = ['client', 'api', 'checksum', 'http://localhost:5173', 'http://localhost:5173', 'http://localhost:5173/vehicle-exit', 'http://localhost:5173/vehicle-exit', 'http://localhost:5173/user/my-monthly-subscriptions', 'http://localhost:5173/user/my-monthly-subscriptions'][i]; });
  calls = [];
});
afterEach(() => {
  global.fetch = realFetch;
  keys.forEach(k => { if (original[k] === undefined) delete process.env[k]; else process.env[k] = original[k]; });
});

test('missing credentials disable PayOS without issuing requests', async () => {
  delete process.env.PAYOS_API_KEY;
  global.fetch = () => { throw new Error('must not fetch'); };
  assert.equal(payosConfigured(), false);
  await assert.rejects(payosClient.get('1'), e => e.statusCode === 503);
});

test('store requests use only their own credentials and reject signatures made with another merchant key', async () => {
  const credentials = { clientId: 'private-client', apiKey: 'private-api', checksumKey: 'private-checksum' };
  delete process.env.PAYOS_API_KEY;
  const data = { orderCode: 123, amount: 10000, amountPaid: 0, amountRemaining: 10000, status: 'PENDING' };
  global.fetch = async (url, options) => {
    assert.equal(options.headers['x-client-id'], credentials.clientId);
    assert.equal(options.headers['x-api-key'], credentials.apiKey);
    return { ok: true, json: async () => ({ code: '00', data, signature: payosSignature(data, credentials.checksumKey) }) };
  };
  assert.equal((await payosClient.get('123', credentials)).status, 'PENDING');
  global.fetch = async () => signed(data); // signed using the platform key, not this store's key
  await assert.rejects(payosClient.get('123', credentials), e => e.statusCode === 502);
});

test('server-backed store payments require an exact bank BIN and account match before showing instructions', () => {
  const credentials = { clientId: 'client', apiKey: 'api', checksumKey: 'checksum', expectedRecipient: { bankBin: '970436', accountNumber: '0011234567' } };
  assert.doesNotThrow(() => assertPayosRecipient({ bin: '970436', accountNumber: '0011234567' }, credentials));
  for (const data of [{}, { bin: '970422', accountNumber: '0011234567' }, { bin: '970436', accountNumber: '11234567' }]) {
    assert.throws(() => assertPayosRecipient(data, credentials), { statusCode: 503 });
  }
});

test('create signs the official five fields and binds redirects to the internal order', async () => {
  global.fetch = async (url, options) => { calls.push([url, options]); return signed({ orderCode: 123, amount: 10000 }); };
  await payosClient.create('123', 10000, 'internal-id');
  const [url, options] = calls[0];
  const body = JSON.parse(options.body);
  assert.equal(url, 'https://api-merchant.payos.vn/v2/payment-requests');
  assert.equal(options.headers['x-api-key'], 'api');
  assert.equal(body.returnUrl, 'http://localhost:5173/?payosSaleId=internal-id');
  assert.equal(body.cancelUrl, body.returnUrl);
  const message = `amount=10000&cancelUrl=${body.cancelUrl}&description=DH123&orderCode=123&returnUrl=${body.returnUrl}`;
  assert.equal(body.signature, createHmac('sha256', 'checksum').update(message).digest('hex'));
  assert.ok(body.expiredAt > Date.now() / 1000);
});

test('session and monthly requests use their own configured redirect pages', async () => {
  global.fetch = async (url, options) => { calls.push([url, options]); return signed({ orderCode: 123, amount: 10000 }); };
  for (const [flow, returnUrl, cancelUrl] of [
    ['session', 'http://localhost:5173/vehicle-exit', 'http://localhost:5173/vehicle-exit?cancelled=1'],
    ['monthly', 'http://localhost:5173/user/my-monthly-subscriptions', 'http://localhost:5173/user/my-monthly-subscriptions?cancelled=1'],
  ]) {
    process.env[`PAYOS_${flow.toUpperCase()}_CANCEL_URL`] = cancelUrl;
    await payosClient.create('123', 10000, 'internal-id', flow);
    const body = JSON.parse(calls.at(-1)[1].body);
    assert.equal(body.returnUrl, returnUrl); assert.equal(body.cancelUrl, cancelUrl);
    const message = `amount=10000&cancelUrl=${cancelUrl}&description=DH123&orderCode=123&returnUrl=${returnUrl}`;
    assert.equal(body.signature, createHmac('sha256', 'checksum').update(message).digest('hex'));
  }
});

test('optional flow redirects fall back independently to general URLs without changing the page', async () => {
  global.fetch = async (url, options) => { calls.push([url, options]); return signed({ orderCode: 123, amount: 10000 }); };
  delete process.env.PAYOS_SESSION_RETURN_URL;
  process.env.PAYOS_SESSION_CANCEL_URL = '   ';
  process.env.PAYOS_RETURN_URL = 'https://example.test/payment/return?source=pos#done';
  process.env.PAYOS_CANCEL_URL = 'https://example.test/payment/cancel?source=pos';
  await payosClient.create('123', 10000, 'internal-id', 'session');
  const body = JSON.parse(calls[0][1].body);
  assert.equal(body.returnUrl, process.env.PAYOS_RETURN_URL);
  assert.equal(body.cancelUrl, process.env.PAYOS_CANCEL_URL);
  await payosClient.create('123', 10000, 'internal-id');
  const sale = JSON.parse(calls[1][1].body);
  const url = new URL(sale.returnUrl);
  assert.equal(url.pathname, '/payment/return');
  assert.equal(url.searchParams.get('source'), 'pos');
  assert.equal(url.searchParams.get('payosSaleId'), 'internal-id');
  assert.equal(url.hash, '#done');
});

test('unused flow URLs are optional for sales; invalid selected URLs are rejected before fetching', async () => {
  for (const key of keys.filter(k => /SESSION|MONTHLY/.test(k))) delete process.env[key];
  assert.equal(payosConfigured(), true);
  global.fetch = async (url, options) => { calls.push([url, options]); return signed({ orderCode: 123, amount: 10000 }); };
  await payosClient.create('123', 10000, 'internal-id');
  assert.equal(calls.length, 1);
  for (const value of ['not-a-url', 'javascript:alert(1)', 'https://username:password@example.test']) {
    process.env.PAYOS_RETURN_URL = value;
    await assert.rejects(payosClient.create('123', 10000, 'internal-id'), e => e.statusCode === 503);
  }
  assert.equal(calls.length, 1);
});

test('invalid signatures, provider errors, malformed JSON and network failures fail closed', async () => {
  for (const response of [
    { ok: true, json: async () => ({ code: '00', data: { status: 'PAID' }, signature: '0'.repeat(64) }) },
    { ok: false, json: async () => ({ code: 'unauthorized', desc: 'private details' }) },
    { ok: true, json: async () => { throw new Error('bad json'); } },
  ]) {
    global.fetch = async () => response;
    await assert.rejects(payosClient.get('123'), e => e.statusCode === 502 && !e.message.includes('private details'));
  }
  global.fetch = async () => { throw new Error('timeout'); };
  await assert.rejects(payosClient.get('123'), e => e.statusCode === 502);
});

test('cancellation refuses paid or partially paid requests and verifies provider cancellation', async () => {
  for (const data of [{ status: 'PAID', amountPaid: 10000 }, { status: 'PENDING', amountPaid: 1 }]) {
    global.fetch = async () => signed(data);
    await assert.rejects(assertPayosUnpaid('123', true), e => e.statusCode === 409);
  }
  global.fetch = async (url, options) => {
    calls.push([url, options]);
    return signed({ status: options.method === 'POST' ? 'CANCELLED' : 'PENDING', amountPaid: 0 });
  };
  await assertPayosUnpaid('123', true);
  assert.equal(calls.length, 2);
  assert.ok(calls[1][0].endsWith('/123/cancel'));
});

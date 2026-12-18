const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
const { Prisma } = require('@prisma/client');
const { supplierPaymentMinimum, assertReceiptPayment, assertInstallment } = require('../src/modules/purchases/purchase-payment-policy.ts');
const D = n => new Prisma.Decimal(n);
const policy = { paymentPolicy: 'FULL_ON_RECEIPT', maxPayments: null };

test('minimum follows outstanding balance at each threshold, with deferred and full payments allowed', () => {
  for (const [value, minimum] of [
    [20000, 20000], [100000, 100000], [100000.01, 50000],
    [200000, 50000], [500000, 50000], [999999.99, 50000],
    [1000000, 100000], [1999999.99, 100000],
    [2000000, 500000], [3000000, 500000], [9999999.99, 500000],
    [10000000, 1000000], [19999999.99, 1000000], [20000000, 5000000],
  ]) {
    assert.equal(supplierPaymentMinimum(D(value)).toNumber(), minimum);
    assert.throws(() => assertReceiptPayment(policy, D(value), D(minimum).minus('0.01')), e => e.statusCode === 400);
    for (const amount of [0, minimum, value]) assert.doesNotThrow(() => assertReceiptPayment(policy, D(value), D(amount)));
  }
});

test('200k and 500k accept flexible partial payments, and 1m accepts 200k or 500k', () => {
  for (const value of [200000, 500000]) {
    for (const amount of [50000, 100000, 150000, 200000]) assert.doesNotThrow(() => assertReceiptPayment(policy, D(value), D(amount)));
  }
  for (const amount of [200000, 500000]) assert.doesNotThrow(() => assertReceiptPayment(policy, D(1000000), D(amount)));
});

test('minimum follows remaining debt after earlier payments, including the 75k/500k regression', () => {
  const installments = { paymentPolicy: 'INSTALLMENTS', maxPayments: 3 };
  assert.equal(supplierPaymentMinimum(D(500000)).toNumber(), 50000);
  assert.throws(() => assertInstallment(installments, 1, D(5049999), D(5500000), D(5000000)), e => e.statusCode === 400);
  assert.doesNotThrow(() => assertInstallment(installments, 1, D(5075000), D(5500000), D(5000000)));
  assert.throws(() => assertInstallment(installments, 2, D(5150000), D(5500000), D(5075000)), e => e.statusCode === 409);
  assert.doesNotThrow(() => assertInstallment(installments, 2, D(5500000), D(5500000), D(5075000)));
  assert.doesNotThrow(() => assertInstallment(policy, 1, D(5100000), D(5600000), D(5000000)));
  assert.throws(() => assertInstallment(policy, 2, D(5550000), D(5600000), D(5500000)), e => e.statusCode === 400);
  assert.doesNotThrow(() => assertInstallment(policy, 2, D(5600000), D(5600000), D(5500000)));
  assert.doesNotThrow(() => assertInstallment(policy, 2, D(20000000), D(20000000), D(19980000)));
});

test('500k can be settled in three installments; the final installment must clear the balance', () => {
  const installments = { paymentPolicy: 'INSTALLMENTS', maxPayments: 3 };
  assert.doesNotThrow(() => assertReceiptPayment(installments, D(500000), D(200000)));
  assert.doesNotThrow(() => assertInstallment(installments, 1, D(350000), D(500000), D(200000)));
  assert.throws(() => assertInstallment(installments, 2, D(450000), D(500000), D(350000)), e => e.statusCode === 409);
  assert.doesNotThrow(() => assertInstallment(installments, 2, D(500000), D(500000), D(350000)));
  assert.throws(() => assertInstallment(installments, 3, D(500000), D(500000), D(350000)), e => e.statusCode === 409);
});

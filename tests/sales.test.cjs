const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
require('ts-node/register/transpile-only');
const { Prisma } = require('@prisma/client');
const D = n => new Prisma.Decimal(n);
const bid = '11111111-1111-4111-8111-111111111111';
const vid = '22222222-2222-4222-8222-222222222222';
const oid = '33333333-3333-4333-8333-333333333333';
const uid = '44444444-4444-4444-8444-444444444444';
const sid = '55555555-5555-4555-8555-555555555555';
let state, failLedger, conflicts, commitConflicts, attempts, seen;
const tx = {
  businessMembership: { findFirst: async () => ({ id: 'owner' }) },
  user: { findUnique: async () => ({ id: uid, status: "ACTIVE" }) },
  cashShift: { findFirst: async ({ where }) => { seen.push(['shift', where]); return state.shift && (!where.id || where.id === state.shift.id) && where.businessId === bid && where.userId === uid ? state.shift : null; } },
  $queryRaw: async () => [{ id: sid }],
  customer: {
    findFirst: async ({ where }) => where.businessId === bid && where.id === state.customer?.id ? state.customer : null,
    findMany: async args => { seen.push(['customers', args]); return state.customer ? [state.customer] : []; },
    count: async ({ where }) => { seen.push(['customerCount', where]); return state.customer ? 1 : 0; },
    create: async ({ data }) => state.customer = { id: oid, ...data },
  },
  inventoryCostEvent: { create: async ({ data }) => { (state.costEvents ??= []).push(data); return data; } },
  productVariant: {
    update: async ({ data }) => Object.assign(state.variant, data),
    findFirst: async ({ where }) => where.businessId === bid && where.id === vid ? state.variant : null,
    findMany: async ({ where }) => where.businessId === bid && where.id.in.includes(vid) ? [state.variant] : [],
  },
  // SKU không theo lô bị chặn bán khi còn hàng đang cách ly.
  variantQuarantine: { findFirst: async ({ where }) => state.quarantine && where.businessId === bid && where.variantId === vid ? state.quarantine : null },
  inventoryBalance: {
    aggregate: async () => ({ _sum: Object.fromEntries(['quantityOnHand', 'damagedQuantity', 'heldQuantity'].map(key => [key, state.balances.reduce((sum, row) => sum + (row[key] ?? 0), 0)])) }),
    findMany: async ({ where }) => { seen.push(['stock', where]); return state.balances.filter(b => where.lotItemId === null ? b.lotItemId === null : b.lotItem && b.lotItem.expirationDate >= where.lotItem.is.expirationDate.gte); },
    update: async ({ where, data }) => Object.assign(state.balances.find(b => b.id === where.id), data),
    findFirst: async ({ where }) => state.balances.find(b => where.businessId === bid && b.lotItemId === where.lotItemId) ?? null,
  },
  customerReturn: { count: async ({ where }) => where.businessId === bid && where.originalOrderId === oid ? state.openReturns ?? 0 : 0 },
  order: {
    create: async ({ data }) => { const { orderItems, ...rest } = data; return state.order = { id: oid, discountAmount: D(0), ...rest, promotionSnapshot: rest.promotionSnapshot === Prisma.DbNull ? null : rest.promotionSnapshot, orderItems: orderItems.create.map((item, i) => ({ id: `line${i}`, lotItemId: null, discountAmount: D(0), variant: { sku: state.variant.sku, template: { id: state.variant.template.id, name: "Product", categoryId: state.variant.template.categoryId } }, ...item })), orderPayments: [] }; },
    findFirst: async ({ where }) => { seen.push(['order', where]); return where.businessId === bid && where.id === oid && state.order ? { ...state.order, orderItems: [...state.order.orderItems], orderPayments: [...state.order.orderPayments] } : null; },
    update: async ({ data }) => Object.assign(state.order, data),
    findMany: async args => { seen.push(['orders', args]); return state.order ? [state.order] : []; },
    count: async ({ where }) => { seen.push(['orderCount', where]); return state.order ? 1 : 0; },
    groupBy: async ({ where }) => {
      seen.push(['orderStats', where]);
      return state.order && (!where.status || where.status === state.order.status)
        ? [{ status: state.order.status, _count: { id: 1 }, _sum: { totalNetAmount: state.order.totalNetAmount, discountAmount: state.order.discountAmount ?? D(0) } }]
        : [];
    },
    aggregate: async ({ where }) => {
      seen.push(['orderAggregate', where]);
      const statusFilter = where.status;
      const matched = state.order && (!statusFilter || (statusFilter.not ? state.order.status !== statusFilter.not : state.order.status === statusFilter)) ? [state.order] : [];
      return {
        _sum: { totalNetAmount: matched.reduce((sum, order) => sum.plus(order.totalNetAmount), D(0)), discountAmount: matched.reduce((sum, order) => sum.plus(order.discountAmount ?? 0), D(0)) },
        _count: { _all: matched.length },
      };
    },
  },
  orderItem: { deleteMany: async () => { state.order.orderItems = []; }, create: async ({ data }) => { state.order.orderItems.push(data); } },
  promotion: {
    findMany: async () => state.promotions.map(promotion => ({ ...promotion, _count: { redemptions: state.redemptions.filter(redemption => redemption.promotionId === promotion.id).length } })),
    findFirst: async ({ where }) => state.promotions.find(promotion => promotion.id === where.id && promotion.businessId === where.businessId) ?? null,
  },
  category: { findMany: async () => state.categories },
  promotionRedemption: {
    count: async ({ where }) => state.redemptions.filter(redemption => redemption.businessId === where.businessId && redemption.promotionId === where.promotionId).length,
    create: async ({ data }) => { state.redemptions.push(data); return data; },
    deleteMany: async ({ where }) => { state.redemptions = state.redemptions.filter(redemption => redemption.orderId !== where.orderId); },
  },
  orderPayment: { create: async ({ data }) => { state.order.orderPayments.push(data); } },
  cashTransaction: { create: async ({ data }) => { state.cashTransactions.push(data); return data; } },
  inventoryLedger: { create: async ({ data }) => { state.ledger.push(data); if (failLedger) throw Error('late failure'); }, findMany: async () => state.ledger },
  // The near-expiry handling mark of a lot: the shop's default (30 days), no SKU override, no return terms.
  aiInsightSettings: { findUnique: async () => null },
  productLotItem: { findMany: async () => [] },
  supplierProduct: { findMany: async () => [] },
  skuExpiryThreshold: { findMany: async () => [] },
  purchaseReceiptItem: { findMany: async () => [] },
  supplierReturnPolicy: { findMany: async () => [] },
  vendorReturnItem: { groupBy: async () => [] },
};
const dbPath = require.resolve('../src/shared/infrastructure/database/prisma.client.ts');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { prisma: { ...tx, $transaction: async work => {
  attempts++;
  if (conflicts-- > 0) throw Object.assign(Error('conflict'), { code: 'P2034' });
  // Copy mutable state so a failed transaction restores the fixture.
  const original = state;
  state = { ...state, variant: { ...state.variant }, balances: state.balances.map(b => ({ ...b })), ledger: [...state.ledger], costEvents: [...(state.costEvents ?? [])], cashTransactions: [...state.cashTransactions], redemptions: [...state.redemptions], order: state.order ? { ...state.order, orderItems: [...state.order.orderItems], orderPayments: [...state.order.orderPayments] } : null };
  try { const result = await work(tx); if (commitConflicts-- > 0) throw Object.assign(new Error('TransactionWriteConflict'), { name: 'DriverAdapterError', cause: { originalCode: '40001', kind: 'TransactionWriteConflict' } }); return result; } catch (e) { state = original; throw e; }
} } } };
const { SalesService } = require('../src/modules/sales/sales.service.ts');
const service = new SalesService();
const draft = (extra = {}) => service.create(bid, 'auth', { orderCode: 'POS-1', items: [{ variantId: vid, quantity: 3 }], ...extra });
const pay = (extra = {}, business = bid) => service.complete(business, 'auth', oid, { confirmed: true, paymentMethod: 'CASH', amount: '150', ...extra });
const status = code => e => e.statusCode === code;
beforeEach(() => {
  failLedger = false; conflicts = 0; commitConflicts = 0; attempts = 0; seen = [];
  state = { shift: { id: sid }, customer: null, variant: { id: vid, sku: 'SKU', isActive: true, isLockedForAudit: false, basePrice: D(50), costPrice: D(20), template: { id: '66666666-6666-4666-8666-666666666666', name: 'Product', categoryId: null, hasLotTracking: false } }, balances: [{ id: 'balance', lotItemId: null, quantityOnHand: 10, damagedQuantity: 2, lotItem: null }], ledger: [], cashTransactions: [], promotions: [], categories: [], redemptions: [], order: null };
});

test('draft checks stock and server price, without payment, reservation or stock change', async () => {
  const result = await draft();
  assert.equal(result.status, 'DRAFT'); assert.equal(result.totalNetAmount.toString(), '150');
  assert.equal(result.shiftId, sid); assert.equal(result.cashierId, uid);
  assert.equal(state.balances[0].quantityOnHand, 10); assert.equal(state.ledger.length, 0); assert.equal(result.orderPayments.length, 0);
});

test('unpriced SKUs cannot be sold until a positive listed price is set', async () => {
  for (const price of [0, -1]) {
    state.variant.basePrice = D(price);
    await assert.rejects(draft(), e => e.statusCode === 409 && /chưa có giá niêm yết/.test(e.message));
    assert.equal(state.order, null);
    assert.equal(state.balances[0].quantityOnHand, 10);
    assert.equal(state.ledger.length, 0);
  }
  state.variant.basePrice = D(25000);
  const result = await draft();
  assert.equal(result.totalNetAmount.toString(), '75000');
  assert.equal(result.orderItems[0].unitPrice.toString(), '25000');
});

test('a stale cart cannot be paid after the listed price is cleared', async () => {
  await draft();
  state.variant.basePrice = D(0);
  await assert.rejects(pay(), e => e.statusCode === 409 && /chưa có giá niêm yết/.test(e.message));
  assert.equal(state.order.status, 'DRAFT');
  assert.equal(state.order.orderPayments.length, 0);
  assert.equal(state.balances[0].quantityOnHand, 10);
  assert.equal(state.ledger.length, 0);
  assert.equal(state.cashTransactions.length, 0);
});
test('payment atomically completes order, links shift, decreases stock and writes negative sale ledger', async () => {
  await draft(); const result = await pay();
  assert.equal(result.status, 'COMPLETED'); assert.equal(result.totalCogsAmount.toString(), '60'); assert.equal(result.grossProfit.toString(), '90');
  assert.equal(state.balances[0].quantityOnHand, 7); assert.equal(state.balances[0].damagedQuantity, 2);
  assert.equal(result.orderPayments[0].shiftId, sid); assert.equal(state.ledger[0].quantityChanged, -3);
  assert.equal(state.ledger[0].totalCostValue.toString(), '-60'); assert.equal(state.ledger[0].transactionType, 'POS_SALE');
  assert.equal(state.cashTransactions.length, 1); assert.equal(state.cashTransactions[0].transactionType, 'IN');
  assert.equal(state.cashTransactions[0].amount.toString(), '150'); assert.equal(state.cashTransactions[0].refDocId, oid);
  await assert.rejects(pay(), status(409)); assert.equal(state.ledger.length, 1); assert.equal(state.order.orderPayments.length, 1);
});

test('cash payments persist customer tender and server-calculated change for later receipts without inflating revenue or cash', async () => {
  await draft();
  const result = await pay({ cashReceived: '200.00', changeAmount: '999.00' });
  const payment = result.orderPayments[0];
  assert.equal(payment.amount.toFixed(2), '150.00');
  assert.equal(payment.cashReceived.toFixed(2), '200.00');
  assert.equal(payment.changeAmount.toFixed(2), '50.00');
  assert.equal(result.totalNetAmount.toFixed(2), '150.00');
  assert.equal(state.cashTransactions[0].amount.toFixed(2), '150.00');
  const reloaded = await service.get(bid, oid);
  assert.equal(reloaded.orderPayments[0].cashReceived.toFixed(2), '200.00');
  assert.equal(reloaded.orderPayments[0].changeAmount.toFixed(2), '50.00');
  await assert.rejects(pay({ cashReceived: '200.00' }), status(409));
  assert.equal(state.order.orderPayments.length, 1);
});

test('cash change preserves fractional money and exact tender records a zero change', async () => {
  state.variant.basePrice = D('50.05');
  await draft();
  const result = await pay({ amount: '150.15', cashReceived: '200.50' });
  assert.equal(result.orderPayments[0].changeAmount.toFixed(2), '50.35');
});

test('exact cash tender persists zero change', async () => {
  await draft();
  const result = await pay({ cashReceived: '150' });
  assert.equal(result.orderPayments[0].cashReceived.toFixed(2), '150.00');
  assert.equal(result.orderPayments[0].changeAmount.toFixed(2), '0.00');
});

test('invalid or insufficient cash tender cannot complete an order or change cash and inventory', async () => {
  await draft();
  for (const cashReceived of ['149.99', '0', '-1', '200.001', '10000000000', '', null, true]) {
    await assert.rejects(pay({ cashReceived }), status(400));
    assert.equal(state.order.status, 'DRAFT');
    assert.equal(state.order.orderPayments.length, 0);
    assert.equal(state.cashTransactions.length, 0);
    assert.equal(state.ledger.length, 0);
    assert.equal(state.balances[0].quantityOnHand, 10);
  }
  await assert.rejects(pay({ paymentMethod: 'BANK_TRANSFER', cashReceived: '200' }), status(400));
});

test('bank and older clients without cash tender retain unknown tender and change', async () => {
  await draft();
  state.order.bankTransferQr = 'store-qr';
  state.order.bankTransferReference = 'DH123';
  const result = await pay({ paymentMethod: 'BANK_TRANSFER' });
  assert.equal(result.orderPayments[0].cashReceived, null);
  assert.equal(result.orderPayments[0].changeAmount, null);
  assert.equal(state.cashTransactions.length, 0);
  assert.equal(result.orderPayments[0].paymentReference, 'BANK:DH123');
});

test('cash payments from older clients do not invent a customer tender', async () => {
  await draft();
  const result = await pay();
  assert.equal(result.orderPayments[0].cashReceived, null);
  assert.equal(result.orderPayments[0].changeAmount, null);
});

test('bank payments require stored store QR; confirmation commits once without cash income', async () => {
  await draft();
  await assert.rejects(pay({ paymentMethod: 'BANK_TRANSFER', paymentReference: 'FORGED' }), status(409));
  assert.equal(state.order.status, 'DRAFT'); assert.equal(state.balances[0].quantityOnHand, 10);
  state.order.bankTransferQr = 'store-qr'; state.order.bankTransferReference = 'DH123';
  await service.confirmBankTransfer(bid, 'auth', oid, { confirmed: true });
  await service.confirmBankTransfer(bid, 'auth', oid, { confirmed: true });
  assert.equal(state.order.status, 'COMPLETED'); assert.equal(state.balances[0].quantityOnHand, 7);
  assert.equal(state.order.orderPayments.length, 1); assert.equal(state.cashTransactions.length, 0);
  assert.equal(state.order.orderPayments[0].paymentReference, 'BANK:DH123');
});
test('automatic promotion is snapshotted on the draft and redeemed only when payment commits', async () => {
  const promo = {
    id: '77777777-7777-4777-8777-777777777777', businessId: bid, name: '10% off',
    discountType: 'PERCENTAGE', discountValue: D(10), scope: 'STORE',
    minOrderAmount: null, startsAt: new Date('2020-01-01T00:00:00.000Z'),
    endsAt: new Date('2099-01-01T00:00:00.000Z'), priority: 0,
    updatedAt: new Date('2026-11-07T10:00:00.000Z'), targets: [], usageLimit: 1,
  };
  state.promotions = [promo];
  const created = await draft();
  assert.equal(created.discountAmount.toString(), '15');
  assert.equal(created.totalNetAmount.toString(), '135');
  assert.equal(created.orderItems[0].discountAmount.toString(), '15');
  assert.equal(state.redemptions.length, 0);

  const completed = await pay({ amount: '135' });
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(completed.grossProfit.toString(), '75');
  assert.equal(state.redemptions.length, 1);
  assert.equal(state.redemptions[0].discountAmount.toString(), '15');
});
test('payment accepts an unchanged JSONB promotion snapshot with reordered object keys', async () => {
  state.promotions = [{
    id: '77777777-7777-4777-8777-777777777777', businessId: bid, name: '10% off',
    discountType: 'PERCENTAGE', discountValue: D(10), scope: 'STORE',
    minOrderAmount: null, startsAt: new Date('2020-01-01T00:00:00.000Z'),
    endsAt: new Date('2099-01-01T00:00:00.000Z'), priority: 0,
    updatedAt: new Date('2026-11-07T10:00:00.000Z'), targets: [], usageLimit: null,
  }];
  await draft();
  state.order.promotionSnapshot = Object.fromEntries(
    Object.entries(state.order.promotionSnapshot).reverse(),
  );

  const completed = await pay({ amount: '135' });
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(completed.totalNetAmount.toString(), '135');
});
test('payment still rejects a promotion whose configuration changed after draft creation', async () => {
  state.promotions = [{
    id: '77777777-7777-4777-8777-777777777777', businessId: bid, name: '10% off',
    discountType: 'PERCENTAGE', discountValue: D(10), scope: 'STORE',
    minOrderAmount: null, startsAt: new Date('2020-01-01T00:00:00.000Z'),
    endsAt: new Date('2099-01-01T00:00:00.000Z'), priority: 0,
    updatedAt: new Date('2026-11-07T10:00:00.000Z'), targets: [], usageLimit: null,
  }];
  await draft();
  state.promotions[0].discountValue = D(20);
  state.promotions[0].updatedAt = new Date('2026-11-07T10:01:00.000Z');

  await assert.rejects(pay({ amount: '135' }), status(409));
  assert.equal(state.order.status, 'DRAFT');
  assert.equal(state.order.orderPayments.length, 0);
});
test('a fully discounted order is completed without recording false cash income', async () => {
  state.promotions = [{
    id: '88888888-8888-4888-8888-888888888888', businessId: bid, name: '100% off',
    discountType: 'PERCENTAGE', discountValue: D(100), scope: 'STORE',
    minOrderAmount: null, startsAt: new Date('2020-01-01T00:00:00.000Z'),
    endsAt: new Date('2099-01-01T00:00:00.000Z'), priority: 0,
    updatedAt: new Date('2026-11-07T10:00:00.000Z'), targets: [], usageLimit: null,
  }];
  const created = await draft();
  assert.equal(created.totalNetAmount.toString(), '0');

  const completed = await pay({ amount: '0' });
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(state.order.orderPayments[0].paymentMethod, 'PROMOTION');
  assert.equal(state.order.orderPayments[0].amount.toString(), '0');
  assert.equal(state.cashTransactions.length, 0);
});
test('FEFO skips expired and damaged stock, splits lots, and reallocates at payment', async () => {
  state.variant.template.hasLotTracking = true;
  const lot = (id, expires, qty, damaged = 0) => ({ id, lotItemId: id, lotItem: { id, variantId: vid, status: 'HEALTHY', expirationDate: new Date(expires), scrapOrders: [] }, quantityOnHand: qty, damagedQuantity: damaged });
  // quantityOnHand is the sellable bucket; the broken units sit apart in damagedQuantity.
  state.balances = [lot('late', '2099-12-01', 5), lot('expired', '2000-01-01', 99), lot('early', '2099-01-01', 2, 1)];
  await draft();
  state.balances[2].quantityOnHand = 1;
  state.order.bankTransferQr = 'store-qr';
  state.order.bankTransferReference = 'DH123';
  const result = await pay({ paymentMethod: 'BANK_TRANSFER', paymentReference: 'BANK-1' });
  assert.deepEqual(result.orderItems.map(l => [l.lotItemId, l.quantity]), [['early', 1], ['late', 2]]);
  assert.equal(state.balances[1].quantityOnHand, 99);
  assert.equal(result.orderPayments[0].paymentMethod, 'BANK_TRANSFER');
  assert.equal(state.cashTransactions.length, 0);
});
const lotStock = () => {
  state.variant.template.hasLotTracking = true;
  const lot = (id, expires, qty, damaged = 0) => ({ id, lotItemId: id, lotItem: { id, variantId: vid, status: 'HEALTHY', expirationDate: new Date(expires), scrapOrders: [] }, quantityOnHand: qty, damagedQuantity: damaged });
  // 3 units at 50: 2 sellable ones come from the lot that expires first (its broken unit sits apart), then 1 from the later lot.
  state.balances = [lot('late', '2099-12-01', 5), lot('early', '2099-01-01', 2, 1)];
};
const lotPromo = (overrides = {}) => ({
  id: '99999999-9999-4999-8999-999999999999', businessId: bid, name: 'Giảm lô', discountType: 'PERCENTAGE', discountValue: D(30), scope: 'LOT',
  minOrderAmount: null, startsAt: new Date('2020-01-01T00:00:00.000Z'), endsAt: new Date('2099-01-01T00:00:00.000Z'), priority: 0,
  updatedAt: new Date('2026-11-07T10:00:00.000Z'), usageLimit: null, targets: [{ targetType: 'LOT', lotItemId: 'early', categoryId: null, productTemplateId: null }], ...overrides,
});
const storePromo = () => ({
  id: '77777777-7777-4777-8777-777777777777', businessId: bid, name: '10% off', discountType: 'PERCENTAGE', discountValue: D(10), scope: 'STORE',
  minOrderAmount: null, startsAt: new Date('2020-01-01T00:00:00.000Z'), endsAt: new Date('2099-01-01T00:00:00.000Z'), priority: 0,
  updatedAt: new Date('2026-11-07T10:00:00.000Z'), targets: [], usageLimit: null,
});

test('a lot promotion discounts only the units sold from its lot and is recorded on that line', async () => {
  lotStock(); state.promotions = [lotPromo()];
  const created = await draft();
  assert.equal(created.discountAmount.toString(), '30');
  assert.equal(created.totalNetAmount.toString(), '120');
  assert.equal(created.promotionId, undefined, 'no order-level promotion');
  assert.equal(created.promotionSnapshot.name, 'Giảm lô');
  assert.equal(created.promotionSnapshot.lotDiscounts[0].lotItemId, 'early');

  const result = await pay({ amount: '120' });
  assert.deepEqual(result.orderItems.map(l => [l.lotItemId, l.quantity, l.discountAmount.toString(), l.promotionId ?? null]), [['early', 2, '30', lotPromo().id], ['late', 1, '0', null]]);
  assert.equal(state.redemptions.length, 0, 'a lot promotion is not an order-level use');
});

test('a lot promotion replaces the order-level discount on its units, never stacks with it', async () => {
  lotStock(); state.promotions = [storePromo(), lotPromo()];
  const created = await draft();
  // The 10% store promotion gives 15 over 3 units (10 on the 2 early ones, 5 on the late one); the lot's 30% gives 30 on the early ones.
  assert.equal(created.discountAmount.toString(), '35');
  assert.equal(created.promotionSnapshot.name, '10% off + Giảm lô');
  assert.equal(created.promotionId, storePromo().id);

  const result = await pay({ amount: '115' });
  assert.deepEqual(result.orderItems.map(l => [l.lotItemId, l.discountAmount.toString(), l.promotionId ?? null]), [['early', '30', lotPromo().id], ['late', '5', null]]);
  assert.equal(state.redemptions.length, 1);
  assert.equal(state.redemptions[0].discountAmount.toString(), '5', 'only what the order-level promotion gave counts as its use');
});

test('a lot promotion does nothing when the sale does not reach its lot', async () => {
  lotStock(); state.promotions = [lotPromo({ targets: [{ targetType: 'LOT', lotItemId: 'late', categoryId: null, productTemplateId: null }] })];
  const created = await draft({ items: [{ variantId: vid, quantity: 2 }] });
  assert.equal(created.discountAmount.toString(), '0');
  assert.equal(created.promotionSnapshot, null);
});

test('payment is refused when a lot promotion was edited, or the sale now comes from other lots', async () => {
  lotStock(); state.promotions = [lotPromo()];
  await draft();
  state.promotions[0].discountValue = D(40); state.promotions[0].updatedAt = new Date('2026-11-07T10:05:00.000Z');
  await assert.rejects(pay({ amount: '120' }), status(409));
  assert.equal(state.order.status, 'DRAFT');

  lotStock(); state.promotions = [lotPromo()]; state.redemptions = [];
  await draft();
  state.balances.find(b => b.id === 'early').quantityOnHand = 0; // its last sellable unit is gone: the whole sale now comes from the later lot
  await assert.rejects(pay({ amount: '120' }), status(409));
  assert.equal(state.order.status, 'DRAFT'); assert.equal(state.order.orderPayments.length, 0);
});

test('the price preview shows the lot discount, and still prices a cart the stock cannot cover', async () => {
  lotStock(); state.promotions = [lotPromo()];
  const preview = await service.previewPromotion(bid, { items: [{ variantId: vid, quantity: 3 }] });
  assert.deepEqual([preview.totalGrossAmount, preview.discountAmount, preview.totalNetAmount, preview.promotion.name], ['150.00', '30.00', '120.00', 'Giảm lô']);
  assert.deepEqual(preview.lineDiscounts, { [vid]: '30.00' });
  const tooMany = await service.previewPromotion(bid, { items: [{ variantId: vid, quantity: 50 }] });
  assert.equal(tooMany.discountAmount, '0.00');
  assert.equal(tooMany.promotion, null);
});

test('stock changed after draft blocks payment and rolls back draft lines', async () => {
  await draft(); state.balances[0].quantityOnHand = 2; // fewer sellable units than the 3 on the draft
  await assert.rejects(pay(), status(409));
  assert.equal(state.order.status, 'DRAFT'); assert.equal(state.order.orderItems.length, 1); assert.equal(state.order.orderPayments.length, 0);
  assert.equal(state.balances[0].quantityOnHand, 2); assert.equal(state.ledger.length, 0);
});
test('late write failure rolls back stock, lines, ledger, payment and order', async () => {
  await draft(); failLedger = true;
  await assert.rejects(pay(), /late failure/);
  assert.equal(state.order.status, 'DRAFT'); assert.equal(state.balances[0].quantityOnHand, 10);
  assert.equal(state.ledger.length, 0); assert.equal(state.order.orderPayments.length, 0); assert.equal(state.order.orderItems[0].quantity, 3);
});
test('invalid quantity, duplicate SKU, missing shift, audit lock and foreign customer are blocked', async () => {
  await assert.rejects(draft({ items: [{ variantId: vid, quantity: 0 }] }), status(400));
  await assert.rejects(draft({ items: [{ variantId: vid, quantity: 1 }, { variantId: vid, quantity: 1 }] }), status(400));
  await assert.rejects(draft({ customerId: oid }), status(404));
  state.variant.isLockedForAudit = true; await assert.rejects(draft(), status(409)); state.variant.isLockedForAudit = false;
  state.shift = null; await assert.rejects(draft(), status(409));
});
test('payment validates confirmation, exact total, method, scope, cashier and original open shift', async () => {
  await draft();
  for (const extra of [{ confirmed: false }, { amount: '149' }, { amount: '151' }, { amount: '0' }, { paymentMethod: 'VIETQR' }]) await assert.rejects(pay(extra), status(400));
  await assert.rejects(pay({}, oid), status(404));
  state.order.cashierId = oid; await assert.rejects(pay(), status(403)); state.order.cashierId = uid;
  state.shift = null; await assert.rejects(pay(), status(409));
  assert.equal(state.ledger.length, 0); assert.equal(state.order.status, 'DRAFT');
});
test('cancel is repeatable and does not alter stock; completed orders cannot be cancelled', async () => {
  await draft(); await service.cancel(bid, 'auth', oid, { finance: false }); await service.cancel(bid, 'auth', oid, { finance: false });
  assert.equal(state.order.status, 'CANCELLED'); assert.equal(state.balances[0].quantityOnHand, 10); await assert.rejects(pay(), status(409));
});
test('serializable retry commits once and reports persistent conflicts as 409', async () => {
  await draft(); conflicts = 2; attempts = 0; await pay(); assert.equal(attempts, 3); assert.equal(state.ledger.length, 1);
  conflicts = 3; attempts = 0; await assert.rejects(pay(), status(409)); assert.equal(attempts, 3); assert.equal(state.ledger.length, 1);
});
test('a completed order with a customer return cannot be cancelled, and the failed cancellation leaves payment and stock intact', async () => {
  await draft(); await pay(); state.openReturns = 1;
  await assert.rejects(service.cancel(bid, 'auth', oid, { finance: true }), status(409));
  assert.equal(state.order.status, 'COMPLETED'); assert.equal(state.order.orderPayments.length, 1); assert.equal(state.balances[0].quantityOnHand, 7);
  assert.equal(state.cashTransactions.filter(cash => cash.category === 'ORDER_CANCEL_REFUND').length, 0);
});
test('the owner cancels a completed order: the units go back on the shelf, the ledger records it and the cash is paid back', async () => {
  await draft(); await pay(); state.ledger = [];
  const result = await service.cancel(bid, 'auth', oid, { finance: true });
  assert.equal(result.status, 'CANCELLED');
  assert.equal(state.balances[0].quantityOnHand, 10); assert.equal(state.balances[0].damagedQuantity, 2);
  assert.deepEqual(state.ledger.map(row => [row.transactionType, row.quantityChanged, row.balanceAfter, row.referenceDocType]), [['STOCK_ADJUSTMENT_IN', 3, 10, 'ORDER_CANCEL']]);
  const refund = state.cashTransactions.filter(cash => cash.category === 'ORDER_CANCEL_REFUND');
  assert.deepEqual(refund.map(cash => [cash.transactionType, cash.amount.toString(), cash.shiftId]), [['OUT', '150', sid]]);
});
test('only the owner may cancel a completed order; staff can still cancel an unpaid draft', async () => {
  await draft(); await pay();
  await assert.rejects(service.cancel(bid, 'auth', oid, { finance: false }), status(403));
  assert.equal(state.order.status, 'COMPLETED'); assert.equal(state.balances[0].quantityOnHand, 7);
});
test('customer is optional, scoped, validated, and can be attached to a draft', async () => {
  await assert.rejects(service.createCustomer(bid, { name: '', phone: '123' }), status(400));
  const customer = await service.createCustomer(bid, { name: 'Khach F04', phone: '123' });
  assert.equal(customer.businessId, bid);
  const result = await draft({ customerId: customer.id }); assert.equal(result.customerId, customer.id);
});
test('list rows and counts share business scope, paging and date/status filters', async () => {
  await draft();
  const result = await service.list(bid, { status: 'DRAFT', from: '2026-11-01', to: '2026-11-02', search: 'POS', page: '2', pageSize: '5' });
  assert.equal(result.pagination.total, 1); assert.equal(result.pagination.page, 2);
  const args = seen.find(([name]) => name === 'orders')[1];
  assert.equal(args.where.businessId, bid); assert.equal(args.where.status, 'DRAFT'); assert.equal(args.skip, 5);
  assert.equal(args.where.createdAt.lt.toISOString(), '2026-11-02T17:00:00.000Z');
  assert.equal(args.where.createdAt.gte.toISOString(), '2026-10-31T17:00:00.000Z');
  assert.deepEqual(seen.find(([name]) => name === 'orderStats')[1], args.where);
  await service.list(bid, { search: '123' }, true);
  assert.equal(seen.find(([name]) => name === 'customers')[1].where.businessId, bid);
  for (const query of [{ pageSize: '101' }, { status: 'BAD' }, { from: '2026-11-03', to: '2026-11-02' }]) await assert.rejects(service.list(bid, query), status(400));
});
test('list supports sorting, revenue summary excluding cancelled, and customer search', async () => {
  await draft();
  const result = await service.list(bid, { sort: 'amount_desc' });
  assert.deepEqual(seen.find(([name]) => name === 'orders')[1].orderBy, [{ totalNetAmount: 'desc' }, { id: 'desc' }]);
  assert.equal(result.summary.orderCount, 1); assert.equal(result.summary.revenueOrderCount, 1);
  assert.equal(result.summary.totalNetAmount, '150.00'); assert.equal(result.summary.totalDiscountAmount, '0.00');
  assert.equal(seen.filter(([name]) => name === 'orderStats').length, 1);
  assert.equal(seen.some(([name]) => name === 'orderAggregate' || name === 'orderCount'), false);
  state.order.status = 'CANCELLED';
  const cancelled = await service.list(bid, {});
  assert.equal(cancelled.summary.orderCount, 1); assert.equal(cancelled.summary.revenueOrderCount, 0);
  assert.equal(cancelled.summary.totalNetAmount, '0.00');
  await service.list(bid, { search: 'Khach' });
  assert.equal(seen.filter(([name]) => name === 'orders').at(-1)[1].where.OR.length, 3);
  await assert.rejects(service.list(bid, { sort: 'newest' }), status(400));
});
test('get scopes order before loading its ledger; foreign order is hidden', async () => {
  await draft(); await pay();
  const result = await service.get(bid, oid); assert.equal(result.inventoryLedger.length, 1);
  await assert.rejects(service.get(oid, oid), status(404));
});
test('FEFO skips a lot that reached its near-expiry handling mark, and says so when nothing else is left', async () => {
  const day = n => new Date(Date.parse(new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10)) + n * 86400000);
  state.variant.template.hasLotTracking = true;
  const lot = (id, days) => ({ id, lotItemId: id, lotItem: { id, variantId: vid, status: 'WARNING', quarantineQty: null, expirationDate: day(days), lot: { lotNumber: `L-${id}` }, scrapOrders: [] }, quantityOnHand: 3, damagedQuantity: 0 });
  state.balances = [lot('mark', 20), lot('fresh', 100)];
  await draft(); await pay();
  assert.deepEqual(state.balances.map(b => b.quantityOnHand), [3, 0], 'the lot 20 days from expiry is past the 30-day mark');
  state.order = null;
  state.balances = [lot('today', 0), lot('mark', 20)];
  await assert.rejects(draft(), e => e.statusCode === 409 && /L-mark \(mốc .*\) đã đến mốc xử lý cận date/.test(e.message));
});

test('order creation retries adapter commit failure and leaves exactly one draft without collecting or reserving stock', async () => {
  commitConflicts = 1;
  const order = await draft();
  assert.equal(attempts, 2); assert.equal(order.id, oid); assert.equal(state.order.status, 'DRAFT');
  assert.equal(state.balances[0].quantityOnHand, 10); assert.equal(state.order.orderPayments.length, 0); assert.equal(state.ledger.length, 0);
});

test('payment commit failure rolls back all writes before retrying, so money and stock commit once', async () => {
  await draft(); commitConflicts = 1; attempts = 0; await pay();
  assert.equal(attempts, 2); assert.equal(state.order.status, 'COMPLETED');
  assert.equal(state.balances[0].quantityOnHand, 7); assert.equal(state.order.orderPayments.length, 1); assert.equal(state.ledger.length, 1); assert.equal(state.cashTransactions.length, 1);
});

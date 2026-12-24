require('ts-node/register/transpile-only');
const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = {
  productLotItem: { findMany: async () => [] },
  scrapOrder: { findMany: async () => [] },
  stockAuditItem: { findMany: async () => [] },
  notificationRead: { findMany: async () => [], createMany: async () => {} },
};
const databasePath = require.resolve('../src/shared/infrastructure/database/prisma.client');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma } };
const { activeNotifications, listNotifications, markNotificationsRead } = require('../src/modules/notifications/notifications.service');
const scope = { businessId: 'store-a', userId: 'member-a', permissions: ['inventory.read', 'inventory.lot.read', 'inventory.scrap.approve', 'inventory.audit.count'] };

function stub(t, model, method, implementation) { t.mock.method(prisma[model], method, implementation); }
function emptySources(t) {
  stub(t, 'productLotItem', 'findMany', async () => []);
  stub(t, 'scrapOrder', 'findMany', async () => []);
  stub(t, 'stockAuditItem', 'findMany', async () => []);
}

test('no permissions means no source data is queried or leaked', async t => {
  for (const model of ['productLotItem', 'scrapOrder', 'stockAuditItem']) {
    stub(t, model, 'findMany', () => { throw Error('must not query'); });
  }
  assert.deepEqual(await activeNotifications({ ...scope, permissions: [] }), []);
});

test('sources are restricted to the store, current assignee and active workflow', async t => {
  stub(t, 'productLotItem', 'findMany', async query => {
    // The lot list asks for the lots near their expiry date; the task list asks for the lots
    // the Owner handed to this member.
    if (query.where.scrapAssignedToUserId) {
      assert.equal(query.where.businessId, 'store-a');
      assert.equal(query.where.scrapAssignedToUserId, 'member-a');
      return [];
    }
    assert.equal(query.where.businessId, 'store-a');
    assert.deepEqual(query.where.status.in, ['HEALTHY', 'WARNING', 'UNUSABLE']);
    assert.deepEqual(query.where.inventoryBalances.some, { businessId: 'store-a', quantityOnHand: { gt: 0 } });
    assert.equal(query.where.expirationDate.lte.toISOString(), '2027-01-16T00:00:00.000Z');
    return [{ id: 'lot-a', expirationDate: new Date('2026-11-20'), lot: { lotNumber: 'L01' }, variant: { sku: 'SKU1', template: { name: 'Sữa' } } }];
  });
  stub(t, 'scrapOrder', 'findMany', async query => {
    // Four queries share this model: the pending orders the Owner must review, the pending
    // orders handed to this member as second counter, the pending orders this member raised,
    // and the settled ones this member was on.
    if (query.where.secondCounterUserId === 'member-a' && query.where.counts) {
      assert.equal(query.where.businessId, 'store-a');
      assert.equal(query.where.status, 'PENDING');
      assert.deepEqual(query.where.counts, { none: { counterUserId: 'member-a', submittedAt: { not: null } } });
      return [];
    }
    if (query.where.createdBy === 'member-a') {
      assert.equal(query.where.businessId, 'store-a');
      assert.equal(query.where.status, 'PENDING');
      assert.deepEqual(query.where.secondCounterUserId, { not: null });
      return [];
    }
    if (query.select.status) {
      assert.equal(query.where.businessId, 'store-a');
      assert.deepEqual(query.where.OR, [{ createdBy: 'member-a' }, { secondCounterUserId: 'member-a' }]);
      return [];
    }
    assert.deepEqual(query.where, { businessId: 'store-a', status: 'PENDING' });
    return [{ id: 'scrap-a', scrapCode: 'H01', scrapQty: 2, createdAt: new Date('2026-11-17'), secondCounterUserId: null, secondCounterStatus: 'PENDING', secondCounterNote: null, lotItem: { id: 'lot-a', lot: { lotNumber: 'L01' } }, counts: [] }];
  });
  stub(t, 'stockAuditItem', 'findMany', async query => {
    assert.deepEqual(query.where, { OR: [{ assignedToUserId: 'member-a' }, { secondCounterUserId: 'member-a' }], itemStatus: 'IN_PROGRESS', audit: { businessId: 'store-a', status: 'IN_PROGRESS' } });
    return [{ id: 'task-a', auditId: 'audit-a', rejectedAt: null, assignedToUserId: 'member-a', secondCounterUserId: null, lotNumber: 'L01', audit: { countStartAt: new Date('2026-11-16') }, assignedToUser: { fullName: 'An' }, secondCounterUser: null, variant: { sku: 'SKU1' } }];
  });
  const items = await activeNotifications(scope, new Date('2026-11-16T18:00:00Z'));
  assert.equal(items.length, 3);
  assert.match(items.find(x => x.type === 'LOT_EXPIRY').message, /còn 3 ngày/);
  assert.equal(items.find(x => x.type === 'AUDIT_ASSIGNED').href, '/inventory/audit/audit-a');
  assert.equal(items.find(x => x.type === 'AUDIT_ASSIGNED').id, 'audit:task-a:assigned:member-a:none');
});

test('skips an audit task without a timestamp and preserves the other notifications', async t => {
  emptySources(t);
  stub(t, 'stockAuditItem', 'findMany', async () => [{
    id: 'task-a', auditId: 'audit-a', rejectedAt: null, audit: { countStartAt: null }, variant: { sku: 'SKU1' },
  }]);
  stub(t, 'scrapOrder', 'findMany', async query => query.select.status || query.where.secondCounterUserId || query.where.createdBy ? [] : [{
    id: 'scrap-a', scrapCode: 'H01', createdAt: new Date('2026-11-17'), secondCounterUserId: null,
    secondCounterStatus: 'PENDING', secondCounterNote: null, lotItem: null, counts: [],
  }]);
  const items = await activeNotifications(scope);
  assert.deepEqual(items.map(item => item.id), ['scrap:scrap-a:pending']);
});

test('a lot the Owner handed to a member shows up as a task for that member only', async t => {
  emptySources(t);
  stub(t, 'productLotItem', 'findMany', async query => {
    // The lot list asks for the lots near their expiry date; the task list asks for the lots
    // the Owner handed to this member.
    if (query.where.scrapAssignedToUserId) {
      assert.equal(query.where.businessId, 'store-a');
      assert.equal(query.where.scrapAssignedToUserId, 'member-a');
      return [{
        id: 'lot-b',
        scrapAssignedAt: new Date('2026-11-15'),
        lot: { lotNumber: 'L02' },
        variant: { sku: 'SKU2', template: { name: 'Kem' } },
      }];
    }
    return [];
  });
  const items = await activeNotifications(scope, new Date('2026-11-16T18:00:00Z'));
  assert.equal(items.length, 1);
  assert.equal(items[0].type, 'SCRAP_ASSIGNED');
  assert.equal(items[0].id, 'scrap-task:lot-b');
  assert.equal(items[0].href, '/inventory/lots?focus=lot-b');
});

test('expiry escalation creates a new unread identity at warning, unusable and expired stages', async t => {  emptySources(t);
  prisma.productLotItem.findMany.mock.mockImplementation(async () => [{ id: 'lot', expirationDate: new Date('2026-12-01'), lot: { lotNumber: 'L' }, variant: { sku: 'S', template: { name: 'P' } } }]);
  const id = async day => (await activeNotifications(scope, new Date(day)))[0].id;
  assert.match(await id('2026-11-01T00:00:00Z'), /:warning$/);
  assert.match(await id('2026-11-24T00:00:00Z'), /:unusable$/);
  assert.match(await id('2026-12-02T00:00:00Z'), /:expired$/);
});

test('a settled scrap order tells the member who raised or counted it the outcome', async t => {
  emptySources(t);
  prisma.scrapOrder.findMany.mock.mockImplementation(async query => query.select.status ? [
    { id: 's1', scrapCode: 'H1', status: 'COMPLETED', approvedAt: new Date('2026-11-16T09:00:00Z'), rejectedAt: null, cancelledAt: null },
    { id: 's2', scrapCode: 'H2', status: 'REJECTED', approvedAt: null, rejectedAt: new Date('2026-11-16T08:00:00Z'), cancelledAt: null },
    { id: 's3', scrapCode: 'H3', status: 'CANCELLED', approvedAt: null, rejectedAt: null, cancelledAt: new Date('2026-11-16T07:00:00Z') },
  ] : []);
  const items = await activeNotifications(scope, new Date('2026-11-16T18:00:00Z'));
  assert.deepEqual(items.map(x => x.id), ['scrap-result:s1:COMPLETED', 'scrap-result:s2:REJECTED', 'scrap-result:s3:CANCELLED']);
  assert.ok(items.every(x => x.type === 'SCRAP_RESULT' && x.href === `/inventory/scrap/${x.id.split(':')[1]}`));
  assert.equal(items[0].title, 'Phiếu hủy đã được duyệt');
  assert.equal(items[1].title, 'Phiếu hủy bị từ chối');
  assert.equal(items[2].title, 'Phiếu hủy đã bị hủy');
});

test('pagination counts all unread items, reads are isolated per user and store', async t => {
  emptySources(t);
  prisma.scrapOrder.findMany.mock.mockImplementation(async query => query.select.status || query.where.secondCounterUserId || query.where.createdBy ? [] : Array.from({ length: 25 }, (_, i) => ({ id: String(i), scrapCode: `H${i}`, createdAt: new Date('2026-11-17'), secondCounterUserId: null, secondCounterStatus: 'PENDING', secondCounterNote: null, lotItem: null, counts: [] })));
  stub(t, 'notificationRead', 'findMany', async query => {
    assert.deepEqual(query.where, { businessId: 'store-a', userId: 'member-a' });
    return [{ notificationId: 'scrap:0:pending', readAt: new Date('2026-11-17') }];
  });
  const result = await listNotifications(scope, 2);
  assert.equal(result.total, 25);
  assert.equal(result.unreadCount, 24);
  assert.equal(result.items.length, 5);
  assert.equal(result.items.at(-1).id, 'scrap:0:pending');
  assert.ok(result.items.at(-1).readAt);
});

test('mark read rejects forged/unauthorized or resolved IDs and validates input before writing', async t => {
  emptySources(t);
  stub(t, 'notificationRead', 'createMany', () => { throw Error('must not write'); });
  for (const invalid of [null, [], 'all', [12], Array(101).fill('a')]) {
    await assert.rejects(() => markNotificationsRead(scope, invalid), { statusCode: 400 });
  }
  await assert.rejects(() => markNotificationsRead(scope, ['scrap:another-store']), { statusCode: 404 });
});

test('read writes are idempotent and store separate receipts for each member', async t => {
  emptySources(t);
  prisma.scrapOrder.findMany.mock.mockImplementation(async query => query.select.status || query.where.secondCounterUserId || query.where.createdBy ? [] : [{ id: 'a', scrapCode: 'H1', createdAt: null, secondCounterUserId: null, secondCounterStatus: 'PENDING', secondCounterNote: null, lotItem: null, counts: [] }]);
  stub(t, 'notificationRead', 'createMany', async query => {
    assert.equal(query.skipDuplicates, true);
    assert.deepEqual(query.data, [{ businessId: 'store-a', userId: 'member-a', notificationId: 'scrap:a:pending' }]);
  });
  await markNotificationsRead(scope, ['scrap:a:pending', 'scrap:a:pending']);
});

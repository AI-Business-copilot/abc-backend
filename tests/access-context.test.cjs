require('ts-node/register/transpile-only');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

let user;
let calls;
const db = {
  $queryRaw: async (strings, ...parameters) => {
    assert.match(strings.join('?'), /FROM account_deletion_requests/);
    assert.deepEqual(parameters, [identity.id]);
    calls.push(['deletion.read']);
    return [];
  },
  user: {
  findUnique: async args => { calls.push(['read', args]); return user && structuredClone(user); },
  upsert: async args => {
    calls.push(['write', args]);
    user = { ...(user || fixture()), ...(user ? args.update : args.create) };
    return structuredClone(user);
  },
} };
const databasePath = require.resolve('../src/shared/infrastructure/database/prisma.client');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };
const { getIdentityAccessContext } = require('../src/shared/auth/access-context.service');
const { ensureUserProfile } = require('../src/shared/auth/user-profile.service');
const identity = { id: 'auth', email: 'staff@example.com', metadata: { full_name: 'Staff' } };
function fixture() {
  return { id: 'user', authUserId: identity.id, email: identity.email, fullName: 'Staff', status: 'ACTIVE',
    memberships: [{ businessId: 'shop', status: 'ACTIVE', business: { status: 'ACTIVE' },
      role: { permissions: [{ permission: { code: 'inventory.read' } }] } }],
    platformRoles: [],
  };
}
beforeEach(() => { user = fixture(); calls = []; });

test('unchanged identity loads current profile and permissions in one read, without writing', async () => {
  const result = await getIdentityAccessContext(identity);
  assert.equal(result.user.id, 'user');
  assert.deepEqual(result.permissionCodes, ['inventory.read']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1].where, { authUserId: 'auth' });
  assert.equal(calls[0][1].relationLoadStrategy, 'join');
});

test('permission changes and suspended account/business/membership apply on the next request', async () => {
  await getIdentityAccessContext(identity);
  user.memberships[0].role.permissions = [];
  assert.deepEqual((await getIdentityAccessContext(identity)).permissionCodes, []);
  user.memberships[0].status = 'SUSPENDED';
  assert.equal((await getIdentityAccessContext(identity)).membership.status, 'SUSPENDED');
  user.memberships[0].status = 'ACTIVE';
  user.memberships[0].business.status = 'SUSPENDED';
  assert.deepEqual((await getIdentityAccessContext(identity)).permissionCodes, []);
  user.status = 'INACTIVE';
  await assert.rejects(getIdentityAccessContext(identity), error => error.statusCode === 403);
  assert.equal(calls.some(([kind]) => kind === 'write'), false);
});

test('changed metadata synchronizes once and uses the refreshed authorization context', async () => {
  const result = await getIdentityAccessContext({ ...identity, metadata: { name: ' Renamed ' } });
  assert.equal(result.user.fullName, 'Renamed');
  assert.deepEqual(calls.map(([kind]) => kind), ['read', 'write', 'read']);
  assert.deepEqual(calls[1][1].update, { email: identity.email, fullName: 'Renamed' });
});

test('new identities retain profile creation and onboarding without inventing a membership', async () => {
  user = null;
  const originalUpsert = db.user.upsert;
  db.user.upsert = async args => { const created = await originalUpsert(args); user.memberships = []; return created; };
  try {
    const result = await getIdentityAccessContext(identity);
    assert.equal(result.membership, null);
    assert.deepEqual(result.permissionCodes, []);
    assert.deepEqual(calls.map(([kind]) => kind), ['read', 'deletion.read', 'write', 'read']);
    assert.equal(calls.find(([kind]) => kind === 'write')[1].create.authUserId, identity.id);
  } finally { db.user.upsert = originalUpsert; }
});

test('platform permissions and deduplication remain available without a business membership', async () => {
  user.platformRoles = [{ role: { code: 'ADMIN', displayName: 'Admin', permissions: [
    { permission: { code: 'inventory.read' } }, { permission: { code: 'platform.roles.manage' } },
  ] } }];
  const result = await getIdentityAccessContext(identity);
  assert.deepEqual(result.permissionCodes, ['inventory.read', 'platform.roles.manage']);
  user.memberships = [];
  const platform = await getIdentityAccessContext(identity);
  assert.equal(platform.membership, null);
  assert.deepEqual(platform.platformRoles, [{ code: 'ADMIN', displayName: 'Admin' }]);
});

test('profile reads skip unchanged writes and reject suspended users even when metadata changes', async () => {
  await ensureUserProfile(identity);
  assert.deepEqual(calls.map(([kind]) => kind), ['read']);
  user.status = 'INACTIVE';
  await assert.rejects(getIdentityAccessContext({ ...identity, email: 'changed@example.com' }), error => error.statusCode === 403);
  assert.equal(calls.some(([kind]) => kind === 'write'), false);
  calls = [];
  await assert.rejects(getIdentityAccessContext({ ...identity, email: '' }), error => error.statusCode === 400);
  assert.equal(calls.length, 0);
});

const assert = require('node:assert/strict');
const { test, beforeEach, after } = require('node:test');
const { createHash } = require('node:crypto');
require('ts-node/register/transpile-only');
const businessId = '11111111-1111-4111-8111-111111111111';
const orderId = '22222222-2222-4222-8222-222222222222';
const receiptId = '33333333-3333-4333-8333-333333333333';
const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const manifest = [{ name: 'phieu-giao.png', size: png.length, sha256: createHash('sha256').update(png).digest('hex') }];
const files = [{ buffer: png, originalname: 'untrusted.txt', mimetype: 'text/plain' }];
let uploaded, deleted, signed, receipt, lookup, uploadFailure, dbFailure, receiveFailure, savedPhotos;
const cacheModule = (path, exports) => {
  const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports };
};
cacheModule('../src/shared/infrastructure/database/prisma.client.ts', { prisma: { purchaseReceipt: {
  findFirst: async query => { lookup = query; if (dbFailure) throw Error('database unavailable'); return receipt; },
} } });
cacheModule('../src/shared/infrastructure/storage/supabase-storage.ts', {
  STORAGE_LIMITS: { maxBytes: 5 * 1024 * 1024 },
  uploadObject: async (path, buffer, mime) => { uploaded.push({ path, buffer, mime }); if (uploadFailure) throw Error('storage unavailable'); },
  deleteObjects: async paths => { deleted.push(...paths); },
  createSignedUrls: async paths => { signed.push(...paths); return new Map(paths.map(path => [path, 'https://private.test/temporary'])); },
});
cacheModule('../src/modules/purchases/purchases-write.service.ts', {
  purchasesWriteService: { receiveOrder: async (...args) => { savedPhotos = args[5]; if (receiveFailure) throw Error('transaction failed'); return { id: receiptId }; } },
});
const { parsePhotoManifest } = require('../src/modules/purchases/receipt-photo-manifest.ts');
const { saveReceiptPhotos, cleanFailedReceiptPhotos, listReceiptPhotos, uploadReceiptPhotos } = require('../src/modules/purchases/receipt-photos.ts');
const { PurchasesDraftsService, signDraft } = require('../src/modules/purchases/purchases-drafts.service.ts');
const originalSecret = process.env.PURCHASE_DRAFT_SECRET;
after(() => { if (originalSecret === undefined) delete process.env.PURCHASE_DRAFT_SECRET; else process.env.PURCHASE_DRAFT_SECRET = originalSecret; });
beforeEach(() => {
  uploaded = []; deleted = []; signed = []; savedPhotos = undefined; receipt = null;
  uploadFailure = dbFailure = receiveFailure = false;
  process.env.PURCHASE_DRAFT_SECRET = 'photo-tests-with-a-secret-of-at-least-32-characters';
});
const token = () => signDraft({ version: 1, businessId, authUserId: 'auth', orderId, orderFingerprint: 'fingerprint', expiresAt: Date.now() + 3600000, receipt: { receiptCode: 'PR-PHOTO', photoManifest: manifest } });

test('validates count, hashes and sizes of photo manifests', () => {
  assert.deepEqual(parsePhotoManifest(undefined), []);
  assert.deepEqual(parsePhotoManifest(manifest), manifest);
  for (const input of [{}, Array(11).fill(manifest[0]), [{ ...manifest[0], size: 5242881 }], [{ ...manifest[0], size: 0 }], [{ ...manifest[0], sha256: 'fake' }], [{ ...manifest[0], name: '' }]]) {
    assert.throws(() => parsePhotoManifest(input), error => error.statusCode === 400);
  }
});

test('stores byte-verified images under the current business/order with server MIME and timestamp', async () => {
  const photos = await saveReceiptPhotos(businessId, orderId, manifest, files);
  assert.equal(photos.length, 1);
  assert.equal(photos[0].name, 'phieu-giao.png');
  assert.equal(photos[0].mimeType, 'image/png');
  assert.ok(photos[0].storagePath.startsWith(`purchase-receipts/${businessId}/${orderId}/`));
  assert.ok(Number.isFinite(Date.parse(photos[0].uploadedAt)));
  assert.equal(uploaded[0].mime, 'image/png');
});

test('missing, changed or disguised files fail before any storage or receipt write', async () => {
  for (const actual of [[], [{ buffer: Buffer.from('not an image') }], [{ buffer: Buffer.concat([png, Buffer.from('changed')]) }]]) {
    await assert.rejects(saveReceiptPhotos(businessId, orderId, manifest, actual), error => error.statusCode === 400);
  }
  assert.deepEqual(uploaded, []);
  assert.equal(savedPhotos, undefined);
});

test('storage rejects any eleventh receipt photo before upload and accepts exactly ten', async () => {
  for (const [manifestCount, fileCount] of [[11, 11], [11, 10], [10, 11]]) {
    await assert.rejects(saveReceiptPhotos(businessId, orderId, Array(manifestCount).fill(manifest[0]), Array(fileCount).fill(files[0])), error => error.statusCode === 400 && /10 ảnh/.test(error.message));
  }
  assert.equal(uploaded.length, 0);
  assert.equal(savedPhotos, undefined);
  const ten = await saveReceiptPhotos(businessId, orderId, Array(10).fill(manifest[0]), Array(10).fill(files[0]));
  assert.equal(ten.length, 10);
  assert.equal(uploaded.length, 10);
});

test('storage failure cleans attempted objects and does not create a receipt', async () => {
  uploadFailure = true;
  await assert.rejects(new PurchasesDraftsService().confirm(businessId, 'auth', orderId, { draftToken: token() }, files), /storage unavailable/);
  assert.equal(savedPhotos, undefined);
  assert.deepEqual(deleted, uploaded.map(item => item.path));
});

test('draft confirmation passes uploaded metadata to the receipt transaction and rejects another actor first', async () => {
  const service = new PurchasesDraftsService();
  await assert.rejects(service.confirm(businessId, 'someone-else', orderId, { draftToken: token() }, files), error => error.statusCode === 403);
  assert.equal(uploaded.length, 0);
  const result = await service.confirm(businessId, 'auth', orderId, { draftToken: token() }, files);
  assert.equal(result.id, receiptId);
  assert.equal(savedPhotos[0].sha256, manifest[0].sha256);
  assert.deepEqual(deleted, []);
});

test('failed receiving removes only new, uncommitted evidence', async () => {
  receiveFailure = true;
  await assert.rejects(new PurchasesDraftsService().confirm(businessId, 'auth', orderId, { draftToken: token() }, files), /transaction failed/);
  assert.deepEqual(deleted, uploaded.map(item => item.path));
  assert.deepEqual(lookup.where, { businessId, receiptCode: 'PR-PHOTO' });
});

test('uncertain transaction outcome preserves evidence, including a receipt committed before disconnect', async () => {
  const photos = await saveReceiptPhotos(businessId, orderId, manifest, files);
  receipt = { documentSnapshot: { evidencePhotos: photos } };
  await cleanFailedReceiptPhotos(businessId, 'PR-PHOTO', photos);
  assert.deepEqual(deleted, []);
  dbFailure = true;
  await cleanFailedReceiptPhotos(businessId, 'PR-PHOTO', photos);
  assert.deepEqual(deleted, []);
});

test('photos are tenant scoped before short-lived links are generated; legacy receipts need no storage', async () => {
  await assert.rejects(listReceiptPhotos(businessId, receiptId), error => error.statusCode === 404);
  assert.deepEqual(lookup.where, { businessId, id: receiptId });
  assert.deepEqual(signed, []);
  receipt = { poId: orderId, documentSnapshot: null, createdByUser: { fullName: 'Lan' } };
  assert.deepEqual(await listReceiptPhotos(businessId, receiptId), { items: [] });
  const photos = await saveReceiptPhotos(businessId, orderId, manifest, files);
  receipt.documentSnapshot = { evidencePhotos: [...photos, { ...photos[0], storagePath: 'purchase-receipts/another-business/private.png' }] };
  const result = await listReceiptPhotos(businessId, receiptId);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].uploadedByName, 'Lan');
  assert.equal(result.items[0].url, 'https://private.test/temporary');
  assert.equal('storagePath' in result.items[0], false);
  assert.equal('sha256' in result.items[0], false);
});

test('multipart confirmation parses long draft tokens and binary camera files, and rejects oversized uploads', async () => {
  const express = require('express');
  const app = express();
  app.post('/confirm', uploadReceiptPhotos, async (req, res) => {
    res.json(await new PurchasesDraftsService().confirm(businessId, 'auth', orderId, req.body, req.files));
  });
  app.use(require('../src/shared/http/error-handler.ts').errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/confirm`;
  try {
    const longToken = signDraft({ version: 1, businessId, authUserId: 'auth', orderId, orderFingerprint: 'fingerprint', expiresAt: Date.now() + 3600000, receipt: { receiptCode: 'PR-PHOTO', photoManifest: manifest, notes: 'a'.repeat(3000) } });
    const body = new FormData(); body.append('draftToken', longToken); body.append('files', new Blob([png], { type: 'image/png' }), 'delivery.png');
    const response = await fetch(url, { method: 'POST', body });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, receiptId);
    assert.equal(savedPhotos[0].sha256, manifest[0].sha256);
    const tooLarge = new FormData(); tooLarge.append('draftToken', longToken); tooLarge.append('files', new Blob([Buffer.alloc(5242881)], { type: 'image/png' }), 'large.png');
    const rejected = await fetch(url, { method: 'POST', body: tooLarge });
    assert.equal(rejected.status, 413);
    assert.match((await rejected.json()).error, /5 MB/);
    const tooMany = new FormData(); tooMany.append('draftToken', longToken);
    for (let index = 0; index < 11; index++) tooMany.append('files', new Blob([png], { type: 'image/png' }), `delivery-${index}.png`);
    const overflow = await fetch(url, { method: 'POST', body: tooMany });
    assert.equal(overflow.status, 400);
    assert.match((await overflow.json()).error, /10 ảnh/);
    assert.equal(uploaded.length, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

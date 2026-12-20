const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
const { randomUUID } = require("node:crypto");
require("ts-node/register/transpile-only");
const businessId = randomUUID(), requestId = randomUUID(), paymentId = randomUUID();
let row, signed, uploaded, deleted, failed, receipt;
const storagePath = require.resolve("../src/shared/infrastructure/storage/supabase-storage.ts");
require.cache[storagePath] = { id: storagePath, filename: storagePath, loaded: true, exports: {
  STORAGE_LIMITS: { maxBytes: 5242880 }, uploadObject: async path => { uploaded.push(path); if (failed) throw new Error("storage unavailable"); },
  deleteObjects: async paths => deleted.push(...paths), createSignedUrls: async paths => { signed.push(...paths); return new Map(paths.map(p => [p, "https://private.test/temporary"])); },
} };
const dbPath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { prisma: { supplierPayment: { findFirst: async ({ where }) => row && where.businessId === row.businessId ? row : null }, purchaseReceipt: { findFirst: async () => receipt } } } };
const { savePaymentEvidence, paymentEvidenceUrls, cleanPaymentEvidence } = require("../src/modules/purchases/payment-evidence.ts");
beforeEach(() => { row = null; receipt = null; signed = []; uploaded = []; deleted = []; failed = false; });
const file = () => ({ originalname: "receipt.png", buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) });
test("payment proof validates real image bytes before upload and uses private business/request paths", async () => {
  await assert.rejects(savePaymentEvidence(businessId, requestId, [{ originalname: "fake.png", buffer: Buffer.from("not an image") }]), e => e.statusCode === 400);
  assert.equal(uploaded.length, 0);
  const photos = await savePaymentEvidence(businessId, requestId, [file()]);
  assert.ok(photos[0].storagePath.startsWith(`supplier-payments/${businessId}/${requestId}/`));
  assert.match(photos[0].sha256, /^[a-f0-9]{64}$/);
  failed = true;
  await assert.rejects(savePaymentEvidence(businessId, requestId, [file()]), /storage unavailable/);
  assert.equal(deleted.length, 1);
});
test("proof links reject another business and never sign paths outside the selected payment", async () => {
  const photos = await savePaymentEvidence(businessId, requestId, [file()]);
  row = { id: paymentId, businessId, paymentRequestId: requestId, evidence: [...photos, { ...photos[0], storagePath: `supplier-payments/${randomUUID()}/${requestId}/foreign.png` }] };
  await assert.rejects(paymentEvidenceUrls(randomUUID(), paymentId), e => e.statusCode === 404);
  assert.equal(signed.length, 0);
  const result = await paymentEvidenceUrls(businessId, paymentId);
  assert.equal(signed.length, 1); assert.equal(result.items.length, 1); assert.equal("storagePath" in result.items[0], false); assert.equal("sha256" in result.items[0], false);
});
test("cleanup removes unused retry uploads but keeps evidence already committed", async () => {
  const photos = await savePaymentEvidence(businessId, requestId, [file()]);
  row = { id: paymentId, businessId, evidence: photos };
  await cleanPaymentEvidence(businessId, requestId, photos); assert.equal(deleted.length, 0);
  const retry = await savePaymentEvidence(businessId, requestId, [file()]);
  await cleanPaymentEvidence(businessId, requestId, retry); assert.deepEqual(deleted, [retry[0].storagePath]);
});
test("initial-payment proof is signed only when the exact uploaded image belongs to its receipt snapshot", async () => {
  const orderId = randomUUID();
  const photo = { id: randomUUID(), sha256: "c".repeat(64), name: "transfer.png", storagePath: `purchase-receipts/${businessId}/${orderId}/transfer.png` };
  row = { id: paymentId, businessId, paymentRequestId: requestId, receiptId: randomUUID(), evidence: [photo] };
  receipt = { poId: orderId, documentSnapshot: { evidencePhotos: [] } };
  assert.equal((await paymentEvidenceUrls(businessId, paymentId)).items.length, 0);
  receipt.documentSnapshot.evidencePhotos.push(photo);
  assert.equal((await paymentEvidenceUrls(businessId, paymentId)).items.length, 1);
  receipt.poId = randomUUID();
  assert.equal((await paymentEvidenceUrls(businessId, paymentId)).items.length, 0);
});

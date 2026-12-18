import { createHash, randomUUID } from "node:crypto";
import multer from "multer";
import type { RequestHandler } from "express";
import { HttpError } from "../../shared/http/http-error";
import { detectImageType } from "../../shared/http/upload.middleware";
import { createSignedUrls, deleteObjects, uploadObject, STORAGE_LIMITS } from "../../shared/infrastructure/storage/supabase-storage";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { uuid } from "./purchases.query";

export type PaymentEvidence = { id: string; name: string; size: number; sha256: string; storagePath: string; mimeType: string; uploadedAt: string };
const uploader = multer({ storage: multer.memoryStorage(), limits: { files: 5, fileSize: STORAGE_LIMITS.maxBytes, fields: 1, fieldSize: 20000 } }).array("files", 5);
export const uploadPaymentEvidence: RequestHandler = (req, res, next) => uploader(req, res, error => {
  next(error instanceof multer.MulterError ? new HttpError(error.code === "LIMIT_FILE_SIZE" ? 413 : 400, "Tối đa 5 ảnh JPG/PNG/WebP, mỗi ảnh 5 MB và một trường payload.") : error);
});
export async function savePaymentEvidence(businessId: string, requestId: string, files: Express.Multer.File[]): Promise<PaymentEvidence[]> {
  uuid(requestId, "paymentRequestId");
  const photos = files.map(file => {
    const type = detectImageType(file.buffer);
    if (!type || file.buffer.length > STORAGE_LIMITS.maxBytes) throw new HttpError(400, "Minh chứng chỉ nhận ảnh JPG, PNG, WebP tối đa 5 MB.");
    const id = randomUUID();
    return { id, name: file.originalname.slice(0, 150), size: file.buffer.length, sha256: createHash("sha256").update(file.buffer).digest("hex"), storagePath: `supplier-payments/${businessId}/${requestId}/${id}.${type.extension}`, mimeType: type.mimeType, uploadedAt: new Date().toISOString() };
  });
  const attempted: string[] = [];
  try {
    for (let i = 0; i < photos.length; i++) { attempted.push(photos[i].storagePath); await uploadObject(photos[i].storagePath, files[i].buffer, photos[i].mimeType); }
    return photos;
  } catch (error) { await deleteObjects(attempted); throw error; }
}
export function storedPaymentEvidence(value: unknown): PaymentEvidence[] {
  return Array.isArray(value) ? value.filter(p => p && typeof p === "object" && typeof p.storagePath === "string") as PaymentEvidence[] : [];
}
export async function cleanPaymentEvidence(businessId: string, requestId: string, photos: PaymentEvidence[]) {
  if (!photos.length) return;
  try {
    const committed = await prisma.supplierPayment.findFirst({ where: { businessId, paymentRequestId: requestId }, select: { evidence: true } });
    const saved = storedPaymentEvidence(committed?.evidence);
    await deleteObjects(photos.filter(p => !saved.some(s => s.storagePath === p.storagePath)).map(p => p.storagePath));
  } catch { console.warn("Payment evidence cleanup deferred: transaction outcome unknown."); }
}
export async function paymentEvidenceUrls(businessId: string, paymentId: string) {
  const row = await prisma.supplierPayment.findFirst({ where: { businessId, id: uuid(paymentId, "paymentId") } });
  if (!row) throw new HttpError(404, "Không tìm thấy khoản trả NCC.");
  const stored = storedPaymentEvidence(row.evidence);
  const receipt = stored.some(p => p.storagePath.startsWith(`purchase-receipts/${businessId}/`))
    ? await prisma.purchaseReceipt.findFirst({ where: { id: row.receiptId, businessId }, select: { poId: true, documentSnapshot: true } }) : null;
  // Initial-payment proof reuses an immutable, verified receipt photo, with both business and PO ownership checked.
  const snapshot = receipt?.documentSnapshot as { evidencePhotos?: { storagePath: string; sha256: string }[] } | null;
  const photos = stored.filter(p => p.storagePath.startsWith(`supplier-payments/${businessId}/${row.paymentRequestId}/`) ||
    (receipt?.poId && p.storagePath.startsWith(`purchase-receipts/${businessId}/${receipt.poId}/`) && snapshot?.evidencePhotos?.some(s => s.storagePath === p.storagePath && s.sha256 === p.sha256)));
  const urls = await createSignedUrls(photos.map(p => p.storagePath));
  return { items: photos.map(({ storagePath, sha256, ...p }) => ({ ...p, url: urls.get(storagePath) ?? null })) };
}

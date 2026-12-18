import { createHash, randomUUID } from "node:crypto";
import multer from "multer";
import type { RequestHandler } from "express";
import { HttpError } from "../../shared/http/http-error";
import { detectImageType } from "../../shared/http/upload.middleware";
import { createSignedUrls, deleteObjects, uploadObject, STORAGE_LIMITS } from "../../shared/infrastructure/storage/supabase-storage";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { uuid } from "./purchases.query";
import { MAX_RECEIPT_PHOTOS, type PhotoManifest } from "./receipt-photo-manifest";

export type ReceiptPhoto = PhotoManifest & { id: string; storagePath: string; mimeType: string; uploadedAt: string };

// Draft tokens can be up to 90 KB. The generic image middleware only permits 2 KB fields.
const receiptPhotoUploader = multer({
  storage: multer.memoryStorage(),
  limits: { files: MAX_RECEIPT_PHOTOS, fileSize: STORAGE_LIMITS.maxBytes, fields: 2, fieldSize: 100_000 },
}).array("files", MAX_RECEIPT_PHOTOS);

export const uploadReceiptPhotos: RequestHandler = (req, res, next) => receiptPhotoUploader(req, res, error => {
  if (error instanceof multer.MulterError) {
    return next(new HttpError(error.code === "LIMIT_FILE_SIZE" ? 413 : 400,
      error.code === "LIMIT_FILE_SIZE" ? "Mỗi ảnh giao nhận không được vượt quá 5 MB." : "Mỗi phiếu nhận được đính kèm tối đa 10 ảnh. Xóa ảnh cũ trước khi thêm ảnh mới."));
  }
  next(error);
});

/** Verify every file before uploading anything. A signed preview binds the exact reviewed bytes. */
export async function saveReceiptPhotos(businessId: string, orderId: string, manifest: PhotoManifest[], files: Express.Multer.File[]): Promise<ReceiptPhoto[]> {
  if (manifest.length > MAX_RECEIPT_PHOTOS || files.length > MAX_RECEIPT_PHOTOS) throw new HttpError(400, "Mỗi phiếu nhận được đính kèm tối đa 10 ảnh. Xóa ảnh cũ trước khi thêm ảnh mới.");
  if (manifest.length !== files.length) throw new HttpError(400, "Ảnh đã thay đổi so với bước kiểm tra. Vui lòng kiểm tra phiếu nhận lại.");
  const photos = files.map((file, index) => {
    const expected = manifest[index];
    const detected = detectImageType(file.buffer);
    const sha256 = createHash("sha256").update(file.buffer).digest("hex");
    if (!detected || file.buffer.length > STORAGE_LIMITS.maxBytes || expected.size !== file.buffer.length || expected.sha256 !== sha256) {
      throw new HttpError(400, "Ảnh không hợp lệ hoặc đã thay đổi. Chọn ảnh JPG, PNG hoặc WebP và kiểm tra phiếu nhận lại.");
    }
    const id = randomUUID();
    return { ...expected, id, storagePath: `purchase-receipts/${businessId}/${orderId}/${id}.${detected.extension}`, mimeType: detected.mimeType, uploadedAt: new Date().toISOString() };
  });
  const attempted: string[] = [];
  try {
    for (let index = 0; index < photos.length; index++) {
      attempted.push(photos[index].storagePath);
      await uploadObject(photos[index].storagePath, files[index].buffer, photos[index].mimeType);
    }
  } catch (error) {
    await deleteObjects(attempted);
    throw error;
  }
  return photos;
}

/** Never remove evidence from a receipt whose commit may have succeeded before a connection failed. */
export async function cleanFailedReceiptPhotos(businessId: string, receiptCode: string, photos: ReceiptPhoto[]) {
  if (!photos.length) return;
  try {
    const row = await prisma.purchaseReceipt.findFirst({ where: { businessId, receiptCode }, select: { documentSnapshot: true } });
    const saved = storedPhotos(row?.documentSnapshot);
    await deleteObjects(photos.filter(photo => !saved.some(item => item.storagePath === photo.storagePath)).map(photo => photo.storagePath));
  } catch {
    // Unknown transaction outcome: retaining the files is safer than deleting committed evidence.
    console.warn("Receipt photo cleanup deferred because the transaction outcome could not be checked.");
  }
}

function storedPhotos(snapshot: unknown): ReceiptPhoto[] {
  if (!snapshot || typeof snapshot !== "object" || !("evidencePhotos" in snapshot) || !Array.isArray(snapshot.evidencePhotos)) return [];
  return snapshot.evidencePhotos.filter((photo): photo is ReceiptPhoto => photo && typeof photo === "object" && typeof photo.storagePath === "string");
}

export async function listReceiptPhotos(businessId: string, receiptId: string) {
  const row = await prisma.purchaseReceipt.findFirst({
    where: { businessId, id: uuid(receiptId, "receiptId") },
    select: { poId: true, documentSnapshot: true, createdByUser: { select: { fullName: true } } },
  });
  if (!row) throw new HttpError(404, "Không tìm thấy phiếu nhận.");
  const photos = storedPhotos(row.documentSnapshot).filter(photo => photo.storagePath.startsWith(`purchase-receipts/${businessId}/${row.poId}/`));
  const urls = await createSignedUrls(photos.map(photo => photo.storagePath));
  return { items: photos.map(({ storagePath, sha256, ...photo }) => ({ ...photo, url: urls.get(storagePath) ?? null, uploadedByName: row.createdByUser.fullName })) };
}

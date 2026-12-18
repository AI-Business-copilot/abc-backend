import { HttpError } from "../../shared/http/http-error";

export type PhotoManifest = { name: string; size: number; sha256: string };
export const MAX_RECEIPT_PHOTOS = 10;

export function parsePhotoManifest(value: unknown): PhotoManifest[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_RECEIPT_PHOTOS) throw new HttpError(400, "Mỗi phiếu nhận được đính kèm tối đa 10 ảnh.");
  return value.map(photo => {
    if (!photo || typeof photo !== "object" || Array.isArray(photo)
      || typeof photo.name !== "string" || !photo.name.trim() || photo.name.length > 150
      || !Number.isInteger(photo.size) || photo.size <= 0 || photo.size > 5 * 1024 * 1024
      || typeof photo.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(photo.sha256)) {
      throw new HttpError(400, "Ảnh giao nhận không hợp lệ. Chọn ảnh JPG, PNG hoặc WebP, tối đa 5 MB/ảnh.");
    }
    return { name: photo.name.trim(), size: photo.size, sha256: photo.sha256 };
  });
}

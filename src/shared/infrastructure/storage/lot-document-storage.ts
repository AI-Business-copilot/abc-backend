import { HttpError } from "../../http/http-error";
import { detectImageType } from "../../http/upload.middleware";

/**
 * Kho riêng cho chứng từ đính kèm lô nạp tồn.
 *
 * Bucket ảnh chứng từ hỏng (scrap-evidence) chỉ cho phép ảnh. Chứng từ nạp tồn cần cả PDF,
 * nên dùng bucket riêng để không phải nới quyền của bucket đang chạy production.
 */

const BUCKET = process.env.SUPABASE_LOT_DOCUMENT_BUCKET?.trim() || "lot-documents";
const SIGNED_URL_TTL_SECONDS = 300;
export const LOT_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export const LOT_DOCUMENT_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
] as const;

export type DetectedDocument = {
  mimeType: (typeof LOT_DOCUMENT_MIME_TYPES)[number];
  extension: "jpg" | "png" | "webp" | "pdf";
};

let bucketReady: Promise<void> | null = null;

function config() {
  const baseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!baseUrl || !serviceKey) {
    throw new HttpError(503, "Document storage is not configured on the server.");
  }
  return { baseUrl, serviceKey, bucket: BUCKET };
}

function headers(serviceKey: string, extra: Record<string, string> = {}) {
  return { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, ...extra };
}

function encodePath(path: string) {
  return path.split("/").map(encodeURIComponent).join("/");
}

async function storageFetch(url: URL, init: RequestInit): Promise<globalThis.Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new HttpError(503, "Document storage could not be reached.");
  }
}

async function createBucketIfMissing(): Promise<void> {
  const { baseUrl, serviceKey, bucket } = config();

  const lookup = await storageFetch(
    new URL(`/storage/v1/bucket/${encodeURIComponent(bucket)}`, baseUrl),
    { headers: headers(serviceKey) },
  );
  if (lookup.ok) return;

  const create = await storageFetch(new URL("/storage/v1/bucket", baseUrl), {
    method: "POST",
    headers: headers(serviceKey, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      id: bucket,
      name: bucket,
      public: false,
      file_size_limit: LOT_DOCUMENT_MAX_BYTES,
      allowed_mime_types: LOT_DOCUMENT_MIME_TYPES,
    }),
  });

  if (!create.ok && create.status !== 409) {
    throw new HttpError(503, "Document storage bucket could not be prepared.");
  }
}

export function ensureLotDocumentBucket(): Promise<void> {
  if (!bucketReady) {
    bucketReady = createBucketIfMissing().catch((error) => {
      bucketReady = null;
      throw error;
    });
  }
  return bucketReady;
}

/** Nhận diện loại file thật từ các byte đầu, không tin Content-Type hay tên file của client. */
export function detectDocumentType(buffer: Buffer): DetectedDocument | null {
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "%PDF") {
    return { mimeType: "application/pdf", extension: "pdf" };
  }
  const image = detectImageType(buffer);
  if (!image) return null;
  return { mimeType: image.mimeType, extension: image.extension };
}

export async function uploadLotDocument(path: string, body: Buffer, contentType: string): Promise<void> {
  await ensureLotDocumentBucket();
  const { baseUrl, serviceKey, bucket } = config();

  const response = await storageFetch(
    new URL(`/storage/v1/object/${encodeURIComponent(bucket)}/${encodePath(path)}`, baseUrl),
    {
      method: "POST",
      headers: headers(serviceKey, { "Content-Type": contentType, "x-upsert": "false" }),
      body: new Uint8Array(body),
    },
  );
  if (!response.ok) {
    throw new HttpError(503, "The document could not be saved to storage.");
  }
}

/** Best effort: lỗi xoá file không được che lỗi nghiệp vụ chính. */
export async function deleteLotDocumentObjects(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  try {
    const { baseUrl, serviceKey, bucket } = config();
    const response = await storageFetch(
      new URL(`/storage/v1/object/${encodeURIComponent(bucket)}`, baseUrl),
      {
        method: "DELETE",
        headers: headers(serviceKey, { "Content-Type": "application/json" }),
        body: JSON.stringify({ prefixes: paths }),
      },
    );
    if (!response.ok) {
      console.warn("Lot document cleanup failed.", { status: response.status, count: paths.length });
    }
  } catch (error) {
    console.warn("Lot document cleanup failed.", error);
  }
}

export async function createLotDocumentSignedUrls(paths: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (paths.length === 0) return result;

  const { baseUrl, serviceKey, bucket } = config();
  const response = await storageFetch(
    new URL(`/storage/v1/object/sign/${encodeURIComponent(bucket)}`, baseUrl),
    {
      method: "POST",
      headers: headers(serviceKey, { "Content-Type": "application/json" }),
      body: JSON.stringify({ expiresIn: SIGNED_URL_TTL_SECONDS, paths }),
    },
  );
  if (!response.ok) {
    throw new HttpError(503, "Document links could not be created.");
  }

  const entries = (await response.json()) as Array<{
    path?: string;
    signedURL?: string | null;
    error?: string | null;
  }>;
  for (const entry of entries) {
    if (entry.path && entry.signedURL && !entry.error) {
      result.set(entry.path, new URL(`/storage/v1${entry.signedURL}`, baseUrl).toString());
    }
  }
  return result;
}

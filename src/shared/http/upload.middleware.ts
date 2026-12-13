import type { NextFunction, Request, Response } from "express";
import multer from "multer";

import { HttpError } from "../http/http-error";

export type DetectedImage = { mimeType: "image/jpeg" | "image/png" | "image/webp"; extension: "jpg" | "png" | "webp" };

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const MAX_UPLOAD_IMAGES = 10;

const multiUploader = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: MAX_UPLOAD_IMAGES, fields: 10, fieldSize: 2_000 },
});

/** Parses the multipart `files` field (up to 10 images) into req.files (memory) and the text fields into req.body. */
export const uploadImages = multiUploader.array("files", MAX_UPLOAD_IMAGES);

// Chứng từ nạp tồn cho phép cả ảnh và PDF, mỗi file tối đa 10 MB.
const LOT_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
const lotDocumentUploader = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: LOT_DOCUMENT_MAX_BYTES, files: 10, fields: 10, fieldSize: 2_000 },
});

/** Parses the multipart `files` field (up to 10 ảnh/PDF) for opening-stock documents. */
export const uploadLotDocuments = lotDocumentUploader.array("files", 10);

/** Decides the real type from the first bytes. The client Content-Type and file name are never trusted. */
export function detectImageType(buffer: Buffer): DetectedImage | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { mimeType: "image/png", extension: "png" };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mimeType: "image/webp", extension: "webp" };
  }
  return null;
}

/** Route-level guard so the multipart body is only parsed for requests that actually are multipart. */
export function requireMultipart(req: Request, _res: Response, next: NextFunction): void {
  if (!req.is("multipart/form-data")) {
    next(new HttpError(415, "Send the scrap order as multipart/form-data with the images in a 'files' field."));
    return;
  }
  next();
}

// File Excel nạp tồn: một file .xlsx, tối đa 5 MB.
const WORKBOOK_MAX_BYTES = 5 * 1024 * 1024;
const workbookUploader = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: WORKBOOK_MAX_BYTES, files: 1, fields: 5, fieldSize: 2_000 },
});

/** Parses one multipart `file` field into req.file for Excel imports. */
export function uploadExcelWorkbook(req: Request, res: Response, next: NextFunction): void {
  if (!req.is("multipart/form-data")) {
    next(new HttpError(415, "Gửi file Excel dưới dạng multipart/form-data với trường 'file'."));
    return;
  }
  workbookUploader.single("file")(req, res, (error: unknown) => {
    if (error) {
      next(
        error instanceof multer.MulterError
          ? new HttpError(400, "Chọn một file Excel .xlsx tối đa 5 MB.")
          : error,
      );
      return;
    }
    next();
  });
}

/**
 * Parses the multipart body only when the request actually is multipart.
 *
 * A route that accepts both a plain JSON body and a body with photos uses this: the JSON body is
 * already parsed by express.json(), and a multipart body is parsed here. A non-multipart request
 * passes through untouched.
 */
export function uploadImagesIfMultipart(req: Request, res: Response, next: NextFunction): void {
  if (!req.is("multipart/form-data")) {
    next();
    return;
  }
  multiUploader.array("files", MAX_UPLOAD_IMAGES)(req, res, (error: unknown) => {
    if (error) {
      next(error);
      return;
    }
    next();
  });
}

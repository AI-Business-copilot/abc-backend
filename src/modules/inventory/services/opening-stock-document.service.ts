import { randomUUID } from "crypto";

import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import {
  createLotDocumentSignedUrls,
  deleteLotDocumentObjects,
  detectDocumentType,
  LOT_DOCUMENT_MAX_BYTES,
  uploadLotDocument,
} from "../../../shared/infrastructure/storage/lot-document-storage";
import { HttpError } from "../../../shared/http/http-error";

const MAX_FILES_PER_REQUEST = 10;

type UploadFile = { buffer: Buffer; originalname?: string };

type DocumentMeta = {
  name?: string;
  docType?: string;
  note?: string;
  lotId?: string;
  lotNumber?: string;
};

function clean(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

async function requireSheet(businessId: string, sheetId: string) {
  const sheet = await prisma.openingStockSheet.findFirst({
    where: { id: sheetId, businessId },
    select: { id: true },
  });
  if (!sheet) throw new HttpError(404, "Không tìm thấy phiếu nạp tồn.");
  return sheet;
}

export const openingStockDocumentService = {
  async list(businessId: string, sheetId: string) {
    await requireSheet(businessId, sheetId);
    const rows = await prisma.openingStockDocument.findMany({
      where: { businessId, sheetId },
      orderBy: { createdAt: "asc" },
    });
    const urls = await createLotDocumentSignedUrls(rows.map((row) => row.storagePath)).catch(
      () => new Map<string, string>(),
    );
    return rows.map((row) => ({
      id: row.id,
      sheetId: row.sheetId,
      lotId: row.lotId,
      lotNumber: row.lotNumber,
      name: row.name,
      docType: row.docType,
      note: row.note,
      mimeType: row.mimeType,
      fileSize: row.fileSize,
      uploadedBy: row.uploadedBy,
      createdAt: row.createdAt,
      url: urls.get(row.storagePath) ?? null,
    }));
  },

  async upload(
    businessId: string,
    sheetId: string,
    uploadedBy: string,
    files: UploadFile[] | undefined,
    meta: DocumentMeta,
  ) {
    await requireSheet(businessId, sheetId);
    if (!files || files.length === 0) {
      throw new HttpError(400, "Chọn ít nhất một file chứng từ (ảnh hoặc PDF).");
    }
    if (files.length > MAX_FILES_PER_REQUEST) {
      throw new HttpError(400, `Mỗi lần chỉ tải lên tối đa ${MAX_FILES_PER_REQUEST} file.`);
    }

    const prepared = files.map((file) => {
      if (!file.buffer || file.buffer.length === 0) {
        throw new HttpError(400, "File chứng từ rỗng.");
      }
      if (file.buffer.length > LOT_DOCUMENT_MAX_BYTES) {
        throw new HttpError(400, "Mỗi file chứng từ tối đa 10 MB.");
      }
      const detected = detectDocumentType(file.buffer);
      if (!detected) {
        throw new HttpError(400, "Chỉ nhận ảnh JPEG/PNG/WebP hoặc file PDF.");
      }
      return { file, detected };
    });

    const docType = clean(meta.docType, 50).toUpperCase() || "OTHER";
    const note = clean(meta.note, 500) || null;
    const lotId = clean(meta.lotId, 64) || null;
    const lotNumber = clean(meta.lotNumber, 100) || null;
    const uploaded: string[] = [];

    try {
      const created = [];
      for (const [index, { file, detected }] of prepared.entries()) {
        const storagePath = `${businessId}/opening-stock/${sheetId}/${randomUUID()}.${detected.extension}`;
        await uploadLotDocument(storagePath, file.buffer, detected.mimeType);
        uploaded.push(storagePath);

        const fallbackName = clean(file.originalname, 255) || `Chứng từ ${index + 1}`;
        const name = prepared.length === 1 ? clean(meta.name, 255) || fallbackName : fallbackName;

        created.push(
          await prisma.openingStockDocument.create({
            data: {
              businessId,
              sheetId,
              lotId,
              lotNumber,
              name,
              docType,
              note,
              storagePath,
              mimeType: detected.mimeType,
              fileSize: file.buffer.length,
              uploadedBy,
            },
          }),
        );
      }
      return created;
    } catch (error) {
      await deleteLotDocumentObjects(uploaded);
      throw error;
    }
  },

  async remove(businessId: string, documentId: string) {
    const row = await prisma.openingStockDocument.findFirst({
      where: { id: documentId, businessId },
    });
    if (!row) throw new HttpError(404, "Không tìm thấy chứng từ.");
    await prisma.openingStockDocument.delete({ where: { id: row.id } });
    await deleteLotDocumentObjects([row.storagePath]);
    return { id: row.id };
  },
};

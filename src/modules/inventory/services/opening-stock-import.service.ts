import { Prisma } from "@prisma/client";

import { HttpError } from "../../../shared/http/http-error";
import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import { inventoryService } from "../inventory.service";
import { parseOpeningStockWorkbook } from "./opening-stock-excel.parser";

type FileInput = { originalname: string; buffer: Buffer };

export type ImportOpeningStockOptions = {
  businessId: string;
  authUserId: string;
  file: FileInput;
  /** true = áp dụng ngay; false/không truyền = chỉ tạo phiếu nháp để người dùng duyệt. */
  apply?: boolean;
  finance?: boolean;
  note?: string;
};

type ImportItem = {
  variantId: string;
  quantity: number;
  unitCost: number;
  lotNumber?: string;
  manufacturingDate?: string;
  expirationDate?: string;
};

/**
 * Doc file Excel nap ton dau ky, doi chieu SKU/lo/han su dung voi CSDL roi tao phieu.
 *
 * Mac dinh chi tao phieu nhap (apply=false) de nguoi dung xem lai trong man hinh
 * nap ton va tu bam ap dung. Endpoint co the truyen apply=true khi can nhap thang.
 */
export async function importOpeningStockWorkbook(options: ImportOpeningStockOptions) {
  const parsed = await parseOpeningStockWorkbook(options.file);

  const ids = Array.from(new Set(parsed.rows.map((row) => row.variantId).filter(Boolean)));
  const skus = Array.from(new Set(parsed.rows.map((row) => row.sku).filter(Boolean)));
  const where: Prisma.ProductVariantWhereInput = { businessId: options.businessId };
  where.OR = [
    ...(ids.length > 0 ? [{ id: { in: ids } }] : []),
    ...skus.map((sku) => ({ sku: { equals: sku, mode: "insensitive" as const } })),
  ];

  const variants = await prisma.productVariant.findMany({
    where,
    select: {
      id: true,
      sku: true,
      costPrice: true,
      template: { select: { hasLotTracking: true, name: true } },
    },
  });

  const byId = new Map(variants.map((variant) => [variant.id.toLowerCase(), variant]));
  const bySku = new Map(variants.map((variant) => [variant.sku.trim().toLowerCase(), variant]));

  const items: ImportItem[] = [];
  const seen = new Set<string>();

  for (const row of parsed.rows) {
    const byVariantId = row.variantId ? byId.get(row.variantId.trim().toLowerCase()) : undefined;
    const byVariantSku = row.sku ? bySku.get(row.sku.trim().toLowerCase()) : undefined;

    if (row.variantId && !byVariantId) {
      throw new HttpError(400, `Dòng ${row.row}: không tìm thấy mã biến thể "${row.variantId}" trong cửa hàng.`);
    }
    if (row.sku && !byVariantSku) {
      throw new HttpError(400, `Dòng ${row.row}: không tìm thấy SKU "${row.sku}" trong cửa hàng.`);
    }
    if (byVariantId && byVariantSku && byVariantId.id !== byVariantSku.id) {
      throw new HttpError(
        400,
        `Dòng ${row.row}: Mã SKU "${row.sku}" và Mã biến thể "${row.variantId}" đang trỏ tới hai SKU khác nhau.`,
      );
    }

    const variant = byVariantId ?? byVariantSku;
    if (!variant) {
      throw new HttpError(400, `Dòng ${row.row}: thiếu Mã SKU hoặc Mã biến thể.`);
    }

    const tracksLot = Boolean(variant.template?.hasLotTracking);
    let lotNumber = "";
    let manufacturingDate = "";
    let expirationDate = "";

    if (tracksLot) {
      if (!row.lotNumber) {
        throw new HttpError(400, `Dòng ${row.row}: SKU ${variant.sku} quản lý lô nên cần nhập số lô.`);
      }
      if (!row.expirationDate) {
        throw new HttpError(400, `Dòng ${row.row}: SKU ${variant.sku} quản lý lô nên cần nhập hạn sử dụng.`);
      }
      // Man hinh nap ton hien tai cung bat buoc NSX khi da nhap so lo. Giu cung quy tac
      // de phieu nhap tu Excel co the duoc mo va ap dung ngay, khong bi chan o buoc sau.
      if (!row.manufacturingDate) {
        throw new HttpError(400, `Dòng ${row.row}: SKU ${variant.sku} quản lý lô nên cần nhập ngày sản xuất.`);
      }
      if (row.expirationDate < row.manufacturingDate) {
        throw new HttpError(
          400,
          `Dòng ${row.row}: Hạn sử dụng của SKU ${variant.sku} phải bằng hoặc sau ngày sản xuất.`,
        );
      }
      lotNumber = row.lotNumber;
      manufacturingDate = row.manufacturingDate;
      expirationDate = row.expirationDate;
    }

    const duplicateKey = `${variant.id}|${lotNumber.toLowerCase()}`;
    if (seen.has(duplicateKey)) {
      throw new HttpError(
        400,
        lotNumber
          ? `Dòng ${row.row}: SKU ${variant.sku} bị lặp số lô "${lotNumber}".`
          : `Dòng ${row.row}: SKU ${variant.sku} bị lặp trong file.`,
      );
    }
    seen.add(duplicateKey);

    items.push({
      variantId: variant.id,
      quantity: row.quantity,
      unitCost: row.unitCost ?? Number(variant.costPrice ?? 0),
      ...(lotNumber
        ? { lotNumber, manufacturingDate, expirationDate }
        : {}),
    });
  }

  const note = (
    options.note?.trim() ||
    `Nhập tồn đầu kỳ từ Excel: ${options.file.originalname}`
  ).slice(0, 500);

  return inventoryService.createSheet(
    options.businessId,
    options.authUserId,
    {
      note,
      items,
      apply: Boolean(options.apply),
    },
    Boolean(options.finance),
  );
}

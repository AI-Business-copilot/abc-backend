import { Request, Response } from "express";
import ExcelJS from "exceljs";
import { HttpError } from "../../../shared/http/http-error";
import { canReadFinance } from "../../../shared/finance/finance-access";
import { buildProductWorkbook } from "../services/product-export.service";
import { confirmProductImport, previewProductImport } from "../services/product-import.service";
import { prisma } from "../../../shared/infrastructure/database/prisma.client";

function parseMapping(value: unknown, label: string) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    throw new HttpError(400, `Ánh xạ cột ${label} không hợp lệ.`);
  }
}

export class ProductExcelController {
  async export(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const workbook = await buildProductWorkbook(businessId);
      const filename = `san-pham-${new Date().toISOString().slice(0, 10)}.xlsx`;
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Cache-Control", "no-store");
      await workbook.xlsx.write(res);
      res.end();
    } catch (err: any) {
      console.error(err);
      res.status(err.status || err.statusCode || 500).json({ message: err.message || "Lỗi hệ thống" });
    }
  }

  async preview(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      if (!req.file) throw new HttpError(400, "Chọn file Excel .xlsx hoặc CSV UTF-8.");
      const result = await previewProductImport(
        businessId,
        req.file,
        parseMapping(req.body?.productMapping, "sản phẩm"),
        parseMapping(req.body?.unitMapping, "đơn vị quy đổi"),
      );
      return res.json(result);
    } catch (err: any) {
      console.error(err);
      return res.status(err.status || err.statusCode || 500).json({ message: err.message || "Lỗi hệ thống" });
    }
  }

  async confirm(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      if (!req.file) throw new HttpError(400, "Chọn file Excel .xlsx hoặc CSV UTF-8.");
      const finance = canReadFinance(res.locals);
      const result = await confirmProductImport(
        businessId,
        req.file,
        parseMapping(req.body?.productMapping, "sản phẩm"),
        parseMapping(req.body?.unitMapping, "đơn vị quy đổi"),
        req.body?.digest,
        { finance, authUserId: String(req.identity?.id || "") },
      );
      return res.json({ ...result, costPriceApplied: false });
    } catch (err: any) {
      console.error(err);
      return res.status(err.status || err.statusCode || 500).json({ message: err.message || "Lỗi hệ thống" });
    }
  }

  /** Xuat danh sach SKU kem vi tri ke mac dinh de nguoi dung sua va nhap lai. */
  async exportShelf(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const variants = await prisma.productVariant.findMany({
        where: { businessId, isActive: true },
        select: {
          sku: true,
          template: { select: { name: true } },
          defaultShelfCell: {
            select: { level: true, slot: true, shelf: { select: { code: true } } },
          },
        },
        orderBy: { sku: "asc" },
      });

      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet("Ke");
      sheet.columns = [
        { header: "SKU", key: "sku", width: 26 },
        { header: "Tên sản phẩm", key: "name", width: 36 },
        { header: "Kệ", key: "shelf", width: 16 },
        { header: "Tầng", key: "level", width: 10 },
        { header: "Ô", key: "slot", width: 10 },
      ];
      const header = sheet.getRow(1);
      header.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
      header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F4C3A" } };
      header.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
      header.height = 26;
      sheet.views = [{ state: "frozen", ySplit: 1 }];
      sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columnCount } };

      for (const variant of variants) {
        const cell = variant.defaultShelfCell;
        sheet.addRow({
          sku: variant.sku,
          name: variant.template?.name || "",
          shelf: cell?.shelf?.code || "",
          level: cell?.level ?? "",
          slot: cell?.slot ?? "",
        });
      }

      const guide = workbook.addWorksheet("Huong dan");
      guide.columns = [{ width: 110 }];
      [
        "File mẫu gán kệ mặc định cho SKU.",
        "1. Mỗi dòng là một SKU. Cột Kệ là mã kệ (ví dụ A2). Kệ chưa có sẽ được tạo tự động.",
        "2. Tầng và Ô là số nguyên từ 1 trở lên. Bỏ trống Tầng/Ô thì mặc định là 1.",
        "3. Khi nhập, kệ mặc định của SKU được cập nhật; các lô hàng chưa có vị trí sẽ được gán vào ô kệ này.",
        "4. Có thể để trống cột Kệ với những SKU chưa muốn gán.",
      ].forEach((line, index) => {
        const row = guide.addRow([line]);
        if (index === 0) row.font = { bold: true };
      });

      const filename = `vi-tri-ke-${new Date().toISOString().slice(0, 10)}.xlsx`;
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Cache-Control", "no-store");
      await workbook.xlsx.write(res);
      res.end();
    } catch (err: any) {
      console.error(err);
      res.status(err.status || err.statusCode || 500).json({ message: err.message || "Lỗi hệ thống" });
    }
  }

  /**
   * Nhap Excel gan vi tri ke mac dinh cho tung SKU.
   *
   * Sheet hop le: "Ke", "Kệ", "shelf", "shelves". Cot duoc nhan dien theo ten
   * khong dau: SKU / Ma SKU, Ke / Ma ke, Tang / Level, O / Slot.
   * Ke chua ton tai se duoc tao moi theo ma ke trong file.
   */
  async importShelf(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      if (!req.file) throw new HttpError(400, "Chọn file Excel .xlsx hoặc CSV UTF-8.");

      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(req.file.buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);

      const normalizeSheetName = (value: string) =>
        String(value || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/đ/gi, "d")
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "");

      let shelfSheet: ExcelJS.Worksheet | undefined;
      workbook.eachSheet((sheet) => {
        const name = normalizeSheetName(sheet.name);
        if (!shelfSheet && ["ke", "shelf", "shelves", "vitri"].includes(name)) {
          shelfSheet = sheet;
        }
      });
      if (!shelfSheet) {
        throw new HttpError(400, "File Excel không có sheet 'Kệ' (shelf). Cần có sheet tên 'Kệ' hoặc 'shelf'.");
      }

      const normalizeKey = (value: unknown) =>
        String(value ?? "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/đ/gi, "d")
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "");

      const columnIndex = new Map<string, number>();
      const headerRow = shelfSheet.getRow(1);
      for (let i = 1; i <= Math.min(shelfSheet.columnCount, 20); i++) {
        const key = normalizeKey(headerRow.getCell(i).value);
        if (key && !columnIndex.has(key)) columnIndex.set(key, i);
      }
      const pickColumn = (...aliases: string[]) => {
        for (const alias of aliases) {
          const index = columnIndex.get(normalizeKey(alias));
          if (index) return index;
        }
        return 0;
      };

      const skuCol = pickColumn("sku", "mã sku", "ma sku", "mã biến thể", "ma bien the");
      const shelfCol = pickColumn("kệ", "ke", "mã kệ", "ma ke", "shelf", "shelf code", "vị trí", "vi tri");
      const levelCol = pickColumn("tầng", "tang", "level");
      const slotCol = pickColumn("ô", "o", "slot", "ngăn", "ngan");
      if (!skuCol || !shelfCol) {
        throw new HttpError(400, "Sheet 'Kệ' phải có cột SKU và cột Kệ/Mã kệ.");
      }

      const readCell = (row: ExcelJS.Row, column: number): string => {
        if (!column) return "";
        const raw = row.getCell(column).value;
        if (raw === null || raw === undefined) return "";
        if (typeof raw === "object" && "text" in (raw as any)) return String((raw as any).text ?? "").trim();
        if (typeof raw === "object" && "result" in (raw as any)) return String((raw as any).result ?? "").trim();
        return String(raw).trim();
      };

      type ShelfRow = { sku: string; shelfCode: string; level: number; slot: number };
      const rows: ShelfRow[] = [];
      const rowErrors: string[] = [];
      const seen = new Set<string>();
      const maxRow = Math.min(shelfSheet.rowCount, 2000);
      for (let r = 2; r <= maxRow; r++) {
        const row = shelfSheet.getRow(r);
        const sku = readCell(row, skuCol);
        const shelfCode = readCell(row, shelfCol);
        if (!sku && !shelfCode) continue;
        if (!sku || !shelfCode) {
          rowErrors.push(`Dòng ${r}: thiếu ${!sku ? "SKU" : "mã kệ"}.`);
          continue;
        }
        const levelRaw = readCell(row, levelCol) || "1";
        const slotRaw = readCell(row, slotCol) || "1";
        const level = Number(levelRaw);
        const slot = Number(slotRaw);
        if (!Number.isInteger(level) || level < 1 || !Number.isInteger(slot) || slot < 1) {
          rowErrors.push(`Dòng ${r}: Tầng và Ô phải là số nguyên từ 1 trở lên.`);
          continue;
        }
        const key = `${sku.toLowerCase()}|${shelfCode.toLowerCase()}|${level}|${slot}`;
        if (seen.has(key)) {
          rowErrors.push(`Dòng ${r}: SKU ${sku} bị lặp cho cùng một ô kệ.`);
          continue;
        }
        seen.add(key);
        rows.push({ sku, shelfCode, level, slot });
      }

      if (rows.length === 0) {
        throw new HttpError(400, rowErrors[0] || "File không có dòng dữ liệu hợp lệ nào.");
      }

      const result = await prisma.$transaction(async (tx) => {
        let assigned = 0;
        let shelvesCreated = 0;
        const unmatched: string[] = [];
        const errors = [...rowErrors];

        for (const row of rows) {
          const variant = await tx.productVariant.findFirst({
            where: { businessId, sku: { equals: row.sku, mode: "insensitive" } },
            select: { id: true, sku: true, defaultShelfCellId: true },
          });
          if (!variant) {
            unmatched.push(row.sku);
            continue;
          }

          let shelf = await tx.inventoryShelf.findFirst({
            where: { businessId, code: { equals: row.shelfCode, mode: "insensitive" } },
            select: { id: true, code: true },
          });
          if (!shelf) {
            shelf = await tx.inventoryShelf.create({
              data: { businessId, code: row.shelfCode.slice(0, 50), isActive: true },
              select: { id: true, code: true },
            });
            shelvesCreated++;
          }

          let cell = await tx.inventoryShelfCell.findFirst({
            where: { businessId, shelfId: shelf.id, level: row.level, slot: row.slot },
            select: { id: true },
          });
          if (!cell) {
            cell = await tx.inventoryShelfCell.create({
              data: { businessId, shelfId: shelf.id, level: row.level, slot: row.slot, isActive: true },
              select: { id: true },
            });
          }

          await tx.productVariant.update({
            where: { id: variant.id },
            data: { defaultShelfCellId: cell.id },
          });

          // Chi gan cho cac lo chua co vi tri, khong de len vi tri da gan tay.
          await tx.productLotItem.updateMany({
            where: { businessId, variantId: variant.id, shelfCellId: null },
            data: { shelfCellId: cell.id },
          });

          assigned++;
        }

        return { assigned, shelvesCreated, unmatched, errors };
      });

      const unmatchedNote = result.unmatched.length
        ? ` Không tìm thấy SKU: ${result.unmatched.join(", ")}.`
        : "";
      return res.json({
        success: true,
        ...result,
        message: `Đã gán kệ mặc định cho ${result.assigned} SKU, tạo mới ${result.shelvesCreated} kệ.${unmatchedNote}`,
      });
    } catch (err: any) {
      console.error(err);
      return res.status(err.status || err.statusCode || 500).json({ message: err.message || "Lỗi hệ thống" });
    }
  }
}
import ExcelJS from "exceljs";
import { Readable } from "node:stream";

import { HttpError } from "../../../shared/http/http-error";

/**
 * Bo doc file Excel nhap san pham / bien the / don vi quy doi.

 * File co the co 1 hoac 2 sheet:
 * - Sheet san pham: moi dong la mot bien the SKU (kem thong tin mau san pham cha).
 * - Sheet don vi quy doi: moi dong gan mot don vi lon (thung/hop) cho mot SKU cu the.

 * Moi truong deu duoc anh xa theo ten cot (khong phan biet dau/hoa thuong) de nguoi dung
 * co the sua file bang Excel ma khong pha cau truc.
 */

export const productFields = [
  "templateCode",
  "productName",
  "category",
  "baseUnit",
  "hasLotTracking",
  "sku",
  "barcode",
  "attributes",
  "costPrice",
  "basePrice",
  "stockQuantity",
  "safetyStockQty",
  "isActive",
] as const;
export type ProductField = (typeof productFields)[number];
export type ProductMapping = Partial<Record<ProductField, number>>;

export const unitFields = ["sku", "unitName", "factor", "barcode", "salePrice", "initialQuantity", "isActive"] as const;
export type UnitField = (typeof unitFields)[number];
export type UnitMapping = Partial<Record<UnitField, number>>;

export type ParsedAttribute = { name: string; value: string };

export type ProductImportLine = {
  row: number;
  templateCode: string;
  productName: string;
  category: string;
  baseUnit: string;
  hasLotTracking: boolean;
  hasLotTrackingProvided: boolean;
  sku: string;
  barcode: string;
  attributesRaw: string;
  attributes: ParsedAttribute[];
  costPrice: string;
  costPriceProvided: boolean;
  basePrice: string;
  /** Ton kho tuyet doi theo don vi co so. null = khong doi ton. */
  stockQuantity: number | null;
  safetyStockQty: number;
  isActive: boolean;
  error?: string;
};

export type UnitImportLine = {
  row: number;
  sku: string;
  unitName: string;
  factor: number;
  barcode: string;
  salePrice: string | null;
  /** So luong ton ban dau theo chinh don vi nay. Chi ap dung khi tao moi. */
  initialQuantity: number | null;
  isActive: boolean;
  error?: string;
};

type FileInput = { originalname: string; buffer: Buffer };

const aliases: Record<ProductField, string[]> = {
  templateCode: ["ma san pham", "ma mau", "ma hang", "ma template", "product code", "template code", "code"],
  productName: ["ten san pham", "ten hang", "san pham", "product name", "name", "ten"],
  category: ["danh muc", "nhom hang", "nhom san pham", "category"],
  baseUnit: ["don vi co ban", "don vi tinh", "don vi", "dvt", "unit", "base unit"],
  hasLotTracking: ["theo doi lo", "quan ly lo", "lo fefo", "lot tracking", "has lot tracking"],
  sku: ["ma sku", "sku", "ma bien the", "sku code"],
  barcode: ["ma vach", "barcode", "ma vach bien the"],
  attributes: ["thuoc tinh", "thuoc tinh bien the", "attributes", "attribute values", "bien the"],
  costPrice: ["don gia ton dau", "gia von", "gia nhap", "cost", "cost price"],
  basePrice: ["gia ban", "gia ban le", "gia niem yet", "price", "base price", "retail price"],
  stockQuantity: ["ton kho", "so luong ton", "so luong", "ton hien tai", "stock", "stock quantity", "on hand"],
  safetyStockQty: ["ton an toan", "ton toi thieu", "safety stock", "safety stock qty"],
  isActive: ["dang ban", "trang thai", "kinh doanh", "active", "is active"],
};

const unitAliases: Record<UnitField, string[]> = {
  sku: ["ma sku", "sku", "ma bien the", "sku code"],
  unitName: ["ten don vi", "don vi lon", "don vi quy doi", "unit name", "unit"],
  factor: ["quy doi", "he so quy doi", "so don vi co ban", "factor", "conversion"],
  barcode: ["ma vach don vi", "ma vach", "barcode", "unit barcode"],
  salePrice: ["gia ban don vi", "gia ban", "gia", "sale price", "price"],
  initialQuantity: ["ton ban dau", "so luong ban dau", "ton dau ky", "ton kho", "so luong", "initial quantity", "initial stock"],
  isActive: ["dang dung", "dang ban", "trang thai", "active", "is active"],
};

const normalize = (value: string) =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .trim();

function cell(row: ExcelJS.Row, column: number | undefined): string {
  if (!column) return "";
  const value = row.getCell(column).value;
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((part) => part.text).join("").trim();
    if ("text" in value && typeof value.text === "string") return value.text.trim();
    if ("result" in value || "formula" in value) {
      throw new Error("Ô công thức không được hỗ trợ; hãy dán giá trị thuần vào ô.");
    }
    throw new Error("Ô ngày hoặc liên kết không được hỗ trợ; hãy dán giá trị thuần vào ô.");
  }
  return String(value).trim();
}

function bool(value: string, fallback: boolean): boolean {
  const key = normalize(value);
  if (!key) return fallback;
  if (["co", "yes", "y", "true", "1", "x", "dang ban", "bat"].includes(key)) return true;
  if (["khong", "no", "n", "false", "0", "ngung", "tat", "ngung ban"].includes(key)) return false;
  throw new Error(`Giá trị "${value}" không phải Có/Không.`);
}

function moneyText(value: string, label: string, required: boolean): string {
  const raw = value.trim();
  if (!raw) {
    if (required) throw new Error(`${label} là bắt buộc.`);
    return "0.00";
  }
  // Cho phep nguoi dung go "1.234,50" hoac "1,234.50" khi dan tu Excel.
  let normalized = raw;
  if (/,/.test(raw) && /\./.test(raw)) {
    normalized = raw.replace(/\./g, "").replace(/,/g, ".");
  } else if (/,\d{1,2}$/.test(raw)) {
    normalized = raw.replace(/\./g, "").replace(",", ".");
  }
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
    throw new Error(`${label} phải là số không âm, tối đa 2 chữ số thập phân.`);
  }
  const amount = Number(normalized);
  if (!Number.isFinite(amount) || amount >= 10_000_000_000) throw new Error(`${label} vượt quá giới hạn cho phép.`);
  return amount.toFixed(2);
}

function intText(value: string, label: string, fallback: number, min: number): number {
  const raw = value.trim();
  if (!raw) return fallback;
  const normalized = raw.replace(/[.,\s]/g, "");
  if (!/^\d+$/.test(normalized)) throw new Error(`${label} phải là số nguyên.`);
  const amount = Number(normalized);
  if (!Number.isSafeInteger(amount) || amount < min) throw new Error(`${label} phải là số nguyên từ ${min} trở lên.`);
  return amount;
}

/**
 * Doc so luong ton. Cho phep "1.234" (nghin) hoac "1,5" (thap phan) khi dan tu Excel.
 * O trong tra ve null de "khong doi ton" khac voi "dat ve 0".
 */
function quantityText(value: string, label: string): number | null {
  const raw = value.trim();
  if (!raw) return null;
  let normalized = raw;
  if (/,/.test(raw) && /\./.test(raw)) {
    normalized = raw.replace(/\./g, "").replace(/,/g, ".");
  } else if (/,\d{1,2}$/.test(raw)) {
    normalized = raw.replace(/\./g, "").replace(",", ".");
  } else {
    normalized = raw.replace(/\./g, "");
  }
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
    throw new Error(`${label} phải là số không âm.`);
  }
  const amount = Number(normalized);
  if (!Number.isFinite(amount) || amount < 0) throw new Error(`${label} phải là số không âm.`);
  return amount;
}

function text(value: string, label: string, max: number, required: boolean): string {
  const raw = value.trim();
  if (!raw) {
    if (required) throw new Error(`${label} là bắt buộc.`);
    return "";
  }
  if (raw.length > max) throw new Error(`${label} tối đa ${max} ký tự.`);
  return raw;
}

function parseAttributes(value: string): ParsedAttribute[] {
  const raw = value.trim();
  if (!raw) return [];
  const parts = raw.split(";").map((part) => part.trim()).filter(Boolean);
  const seen = new Set<string>();
  return parts.map((part) => {
    const match = part.match(/^([^:=]+)[:=](.+)$/);
    if (!match) throw new Error(`Thuộc tính "${part}" phải có dạng "Tên: Giá trị".`);
    const name = match[1].trim();
    const attrValue = match[2].trim();
    if (!name || !attrValue) throw new Error(`Thuộc tính "${part}" thiếu tên hoặc giá trị.`);
    if (name.length > 100 || attrValue.length > 100) throw new Error("Tên/giá trị thuộc tính tối đa 100 ký tự.");
    const key = normalize(name);
    if (seen.has(key)) throw new Error(`Thuộc tính "${name}" bị lặp trong một dòng.`);
    seen.add(key);
    return { name, value: attrValue };
  });
}

async function readWorkbook(file: FileInput): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  try {
    if (/\.csv$/i.test(file.originalname)) {
      const firstLine = file.buffer.toString("utf8").split(/\r?\n/)[0] || "";
      await workbook.csv.read(Readable.from([file.buffer]), {
        parserOptions: { delimiter: firstLine.includes(";") ? ";" : "," },
        map: (value) => value,
      });
    } else if (/\.xlsx$/i.test(file.originalname)) {
      await workbook.xlsx.load(file.buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    } else {
      throw new Error();
    }
  } catch {
    throw new HttpError(400, "Không đọc được file. Hãy dùng Excel .xlsx hoặc CSV UTF-8.");
  }
  return workbook;
}

function sheetByName(workbook: ExcelJS.Workbook, keyword: string): ExcelJS.Worksheet | undefined {
  return workbook.worksheets.find((sheet) => normalize(sheet.name).includes(keyword));
}

function headersOf(sheet: ExcelJS.Worksheet, label: string): string[] {
  try {
    return Array.from({ length: Math.min(sheet.columnCount, 100) }, (_, index) => cell(sheet.getRow(1), index + 1) || `Cột ${index + 1}`);
  } catch (error) {
    throw new HttpError(400, `Tiêu đề cột của ${label} phải là văn bản thuần.`);
  }
}

function buildMapping<T extends string>(
  fields: readonly T[],
  aliasesRecord: Record<T, string[]>,
  headers: string[],
  supplied: unknown,
  label: string,
): Partial<Record<T, number>> {
  const mapping: Partial<Record<T, number>> = {};
  if (supplied !== undefined) {
    if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) {
      throw new HttpError(400, `Ánh xạ cột của ${label} không hợp lệ.`);
    }
    for (const key of Object.keys(supplied as Record<string, unknown>)) {
      if (!fields.includes(key as T)) throw new HttpError(400, `Ánh xạ cột của ${label} có trường lạ.`);
    }
    for (const field of fields) {
      const index = (supplied as Partial<Record<T, number>>)[field];
      if (index === undefined) continue;
      if (!Number.isInteger(index) || index < 1 || index > headers.length) {
        throw new HttpError(400, `Cột được chọn cho ${label} không hợp lệ.`);
      }
      mapping[field] = index;
    }
  } else {
    for (const field of fields) {
      const index = headers.findIndex((header) => aliasesRecord[field].includes(normalize(header)));
      if (index >= 0) mapping[field] = index + 1;
    }
  }
  if (new Set(Object.values(mapping)).size !== Object.values(mapping).length) {
    throw new HttpError(400, `Mỗi cột của ${label} chỉ được dùng cho một trường.`);
  }
  return mapping;
}

export async function parseProductWorkbook(
  file: FileInput,
  productMappingInput?: unknown,
  unitMappingInput?: unknown,
) {
  const workbook = await readWorkbook(file);
  const productSheet = sheetByName(workbook, "san pham") ?? sheetByName(workbook, "product") ?? workbook.worksheets[0];
  if (!productSheet) throw new HttpError(400, "File Excel không có sheet sản phẩm.");

  const headers = headersOf(productSheet, "sheet sản phẩm");
  const mapping = buildMapping(productFields, aliases, headers, productMappingInput, "sheet sản phẩm");

  const issues: string[] = [];
  if (!mapping.productName && !mapping.templateCode) {
    issues.push("Chọn cột tên sản phẩm (hoặc mã sản phẩm) để nhóm biến thể theo sản phẩm cha.");
  }
  if (!mapping.sku) issues.push("Chọn cột mã SKU.");
  if (!mapping.basePrice) issues.push("Chọn cột giá bán.");

  const items: ProductImportLine[] = [];
  const skipped: { row: number; reason: string }[] = [];
  const seenSkus = new Set<string>();
  const maxRow = Math.min(productSheet.rowCount, 501);
  for (let index = 2; index <= maxRow; index++) {
    const row = productSheet.getRow(index);
    const base: ProductImportLine = {
      row: index,
      templateCode: "",
      productName: "",
      category: "",
      baseUnit: "",
      hasLotTracking: false,
      hasLotTrackingProvided: false,
      sku: "",
      barcode: "",
      attributesRaw: "",
      attributes: [],
      costPrice: "0.00",
      costPriceProvided: false,
      basePrice: "0.00",
      stockQuantity: null,
      safetyStockQty: 0,
      isActive: true,
    };
    try {
      // Doc gia tri tho truoc, chua validate: dong chi mo ta san pham cha (khong co SKU)
      // phai duoc bo qua truoc khi kiem tra cac truong bat buoc nhu gia ban.
      const raw: Partial<Record<ProductField, string>> = {};
      for (const field of productFields) {
        if (!mapping[field]) continue;
        raw[field] = cell(row, mapping[field]);
      }

      base.templateCode = raw.templateCode ?? "";
      base.productName = raw.productName ?? "";
      base.category = raw.category ?? "";
      base.baseUnit = raw.baseUnit ?? "";
      base.sku = raw.sku ?? "";
      base.barcode = raw.barcode ?? "";
      base.attributesRaw = raw.attributes ?? "";

      if (!base.sku.trim() && !base.productName.trim() && !base.templateCode.trim() && !base.attributesRaw.trim()) {
        continue; // dong trong
      }
      if (!base.sku.trim()) {
        skipped.push({ row: index, reason: "Thiếu mã SKU — dòng chỉ mô tả sản phẩm cha nên được bỏ qua." });
        continue;
      }
      if (!base.productName.trim() && !base.templateCode.trim()) {
        throw new Error("Thiếu tên sản phẩm hoặc mã sản phẩm để xác định sản phẩm cha.");
      }

      base.hasLotTrackingProvided = !!(raw.hasLotTracking ?? "").trim();
      base.hasLotTracking = bool(raw.hasLotTracking ?? "", false);
      base.attributes = parseAttributes(base.attributesRaw);
      base.costPriceProvided = String(raw.costPrice ?? "").trim() !== "";
      base.costPrice = moneyText(raw.costPrice ?? "", "Giá vốn", false);
      base.basePrice = moneyText(raw.basePrice ?? "", "Giá bán", true);
      base.stockQuantity = quantityText(raw.stockQuantity ?? "", "Tồn kho");
      base.safetyStockQty = intText(raw.safetyStockQty ?? "", "Tồn an toàn", 0, 0);
      base.isActive = bool(raw.isActive ?? "", true);

      base.sku = text(base.sku, "Mã SKU", 100, true).toUpperCase();
      const key = base.sku.toLowerCase();
      if (seenSkus.has(key)) throw new Error(`Mã SKU "${base.sku}" bị lặp trong file.`);
      seenSkus.add(key);
      base.productName = text(base.productName, "Tên sản phẩm", 255, false);
      base.templateCode = base.templateCode.trim().toUpperCase().slice(0, 50);
      base.category = text(base.category, "Danh mục", 255, false);
      base.baseUnit = text(base.baseUnit, "Đơn vị cơ bản", 50, false);
      base.barcode = text(base.barcode, "Mã vạch", 100, false);
    } catch (error) {
      base.error = error instanceof Error ? error.message : "Dữ liệu không hợp lệ.";
    }
    items.push(base);
  }

  // Sheet don vi quy doi la tuy chon: chi doc khi co sheet hoac co anh xa rieng.
  const unitSheet =
    sheetByName(workbook, "don vi") ?? sheetByName(workbook, "unit") ?? undefined;
  let unitHeaders: string[] = [];
  let unitMapping: UnitMapping = {};
  const units: UnitImportLine[] = [];
  if (unitSheet && unitSheet !== productSheet) {
    unitHeaders = headersOf(unitSheet, "sheet đơn vị quy doi");
    unitMapping = buildMapping(unitFields, unitAliases, unitHeaders, unitMappingInput, "sheet đơn vị quy đổi");
    if (!unitMapping.sku) issues.push("Sheet đơn vị quy đổi thiếu cột mã SKU.");
    if (!unitMapping.unitName) issues.push("Sheet đơn vị quy đổi thiếu cột tên đơn vị.");
    if (!unitMapping.factor) issues.push("Sheet đơn vị quy đổi thiếu cột quy đổi.");
    const seen = new Set<string>();
    const maxUnitRow = Math.min(unitSheet.rowCount, 1001);
    for (let index = 2; index <= maxUnitRow; index++) {
      const row = unitSheet.getRow(index);
      const line: UnitImportLine = {
        row: index,
        sku: "",
        unitName: "",
        factor: 0,
        barcode: "",
        salePrice: null,
        initialQuantity: null,
        isActive: true,
      };
      try {
        line.sku = cell(row, unitMapping.sku);
        line.unitName = cell(row, unitMapping.unitName);
        const factorText = cell(row, unitMapping.factor);
        const barcode = cell(row, unitMapping.barcode);
        const salePrice = cell(row, unitMapping.salePrice);
        const initialQuantity = cell(row, unitMapping.initialQuantity);
        const isActive = cell(row, unitMapping.isActive);
        if (!line.sku.trim() && !line.unitName.trim() && !factorText.trim()) continue;
        line.sku = text(line.sku, "Mã SKU", 100, true).toUpperCase();
        line.unitName = text(line.unitName, "Tên đơn vị", 50, true);
        line.factor = intText(factorText, "Quy đổi", 0, 2);
        line.barcode = text(barcode, "Mã vạch đơn vị", 100, false);
        line.salePrice = salePrice.trim() ? moneyText(salePrice, "Giá bán đơn vị", false) : null;
        line.initialQuantity = quantityText(initialQuantity, "Tồn ban đầu");
        line.isActive = bool(isActive, true);
        const key = `${line.sku.toLowerCase()}|${normalize(line.unitName)}`;
        if (seen.has(key)) throw new Error(`Đơn vị "${line.unitName}" của SKU "${line.sku}" bị lặp trong file.`);
        seen.add(key);
      } catch (error) {
        line.error = error instanceof Error ? error.message : "Dữ liệu không hợp lệ.";
      }
      units.push(line);
    }
  }

  if (!issues.length && items.length === 0 && units.length === 0) {
    issues.push("File không có dòng dữ liệu hợp lệ (cần ít nhất một dòng sản phẩm hoặc một dòng đơn vị quy đổi).");
  }
  if (items.length > 500) issues.push("Mỗi file tối đa 500 dòng sản phẩm.");

  return { headers, mapping, unitHeaders, unitMapping, issues, items, units, skipped };
}

export type ProductWorkbook = Awaited<ReturnType<typeof parseProductWorkbook>>;
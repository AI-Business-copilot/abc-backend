import ExcelJS from "exceljs";

import { HttpError } from "../../../shared/http/http-error";

/**
 * Bo doc file Excel nap ton dau ky.
 *
 * File co the co nhieu sheet (vi du: "Nhap ton dau ky", "Ton hien tai", "Huong dan").
 * Bo doc tu chon sheet co du cot SKU va so luong, uu tien sheet co ten goi y nap ton.
 * Moi cot duoc anh xa theo ten (khong phan biet dau/hoa thuong) de nguoi dung sua file
 * truc tiep trong Excel ma khong pha cau truc.
 */

type FileInput = { originalname: string; buffer: Buffer };

export type OpeningStockExcelRow = {
  /** Dong tren Excel, dung de bao loi cho nguoi dung. */
  row: number;
  sku: string;
  variantId: string;
  quantity: number;
  /** null = khong nhap, se lay gia von hien tai cua SKU. */
  unitCost: number | null;
  lotNumber: string;
  /** Dang YYYY-MM-DD, rong neu khong nhap. */
  manufacturingDate: string;
  /** Dang YYYY-MM-DD, rong neu khong nhap. */
  expirationDate: string;
};

export type OpeningStockExcelWorkbook = {
  sheetName: string;
  headerRow: number;
  rows: OpeningStockExcelRow[];
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fields = ["sku", "variantId", "quantity", "unitCost", "lotNumber", "manufacturingDate", "expirationDate"] as const;
type Field = (typeof fields)[number];

const aliases: Record<Field, string[]> = {
  sku: ["ma sku", "sku", "sku code", "ma hang"],
  variantId: ["ma bien the", "variant id", "bien the id", "id bien the"],
  quantity: ["so luong", "so luong nap", "sl", "quantity", "qty", "ton dau ky", "ton kho"],
  unitCost: ["gia von", "don gia", "don gia von", "unit cost", "cost", "cost price", "gia nhap"],
  lotNumber: ["so lo", "ma lo", "lo", "lot", "lot number", "batch", "batch code"],
  manufacturingDate: ["ngay san xuat", "nsx", "mfg", "manufacturing date", "manufacture date"],
  expirationDate: ["han su dung", "hsd", "exp", "expiration date", "expiry date", "han dung"],
};

const normalize = (value: string) =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .trim();

/** Bo dau cau trong ten cot: "Số lượng *" va "Giá vốn (đ)" van khop alias. */
const normalizeHeader = (value: string) => normalize(value).replace(/[^a-z0-9]+/g, " ").trim();

function headerMatches(header: string, alias: string): boolean {
  return header === alias || header.startsWith(`${alias} `);
}

function textFromValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value).trim();
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? ""
      : `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
  }
  if (typeof value === "object") {
    if ("richText" in value) {
      const parts = value.richText;
      if (Array.isArray(parts)) {
        return parts
          .map((part) => {
            if (typeof part === "object" && part !== null && "text" in part) return String(part.text);
            return "";
          })
          .join("")
          .trim();
      }
    }
    if ("text" in value && typeof value.text === "string") return value.text.trim();
    if ("result" in value) return textFromValue(value.result);
    if ("formula" in value || "sharedFormula" in value) {
      throw new HttpError(400, "Ô công thức chưa có giá trị; hãy dán giá trị thuần vào ô.");
    }
    if ("error" in value) {
      throw new HttpError(400, `Ô Excel đang bị lỗi (${String(value.error)}).`);
    }
  }
  return String(value).trim();
}

function isoDay(year: number, month: number, day: number, row: number, label: string): string {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1900 ||
    year > 2200 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    throw new HttpError(400, `Dòng ${row}: ${label} không hợp lệ.`);
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    throw new HttpError(400, `Dòng ${row}: ${label} không phải ngày có thật.`);
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function excelSerialToDay(serial: number, row: number, label: string): string {
  if (!Number.isFinite(serial) || serial <= 0 || serial >= 100_000) {
    throw new HttpError(400, `Dòng ${row}: ${label} không hợp lệ.`);
  }
  const date = new Date(Math.round((serial - 25569) * 86_400_000));
  return isoDay(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), row, label);
}

function parseDayText(raw: string, row: number, label: string): string {
  const value = raw.trim();
  if (!value) return "";

  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(value);
  if (iso) return isoDay(Number(iso[1]), Number(iso[2]), Number(iso[3]), row, label);

  const vn = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(value);
  if (vn) return isoDay(Number(vn[3]), Number(vn[2]), Number(vn[1]), row, label);

  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (compact) return isoDay(Number(compact[1]), Number(compact[2]), Number(compact[3]), row, label);

  if (/^\d+(\.\d+)?$/.test(value)) return excelSerialToDay(Number(value), row, label);

  throw new HttpError(400, `Dòng ${row}: ${label} "${raw}" không hợp lệ (dùng YYYY-MM-DD hoặc DD/MM/YYYY).`);
}

function dateFromValue(value: unknown, row: number, label: string): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new HttpError(400, `Dòng ${row}: ${label} không hợp lệ.`);
    // ExcelJS tra ve Date theo mui gio dia phuong. Dung getFullYear/getMonth/getDate de
    // khong bi lui mot ngay khi chay o mui gio duong (vi du UTC+7).
    return isoDay(value.getFullYear(), value.getMonth() + 1, value.getDate(), row, label);
  }
  if (typeof value === "number") return excelSerialToDay(value, row, label);
  if (typeof value === "object" && "result" in value) {
    return dateFromValue(value.result, row, label);
  }
  if (typeof value === "object" && ("formula" in value || "sharedFormula" in value)) {
    throw new HttpError(400, `Dòng ${row}: ô ${label} là công thức chưa có giá trị; hãy dán giá trị thuần.`);
  }
  return parseDayText(textFromValue(value), row, label);
}

function cellText(row: ExcelJS.Row, column: number | undefined): string {
  if (!column) return "";
  try {
    return textFromValue(row.getCell(column).value);
  } catch (error) {
    if (error instanceof HttpError) {
      throw new HttpError(400, `Dòng ${row.number}: ${error.message}`);
    }
    throw error;
  }
}

function cellDate(row: ExcelJS.Row, column: number | undefined, label: string): string {
  if (!column) return "";
  try {
    return dateFromValue(row.getCell(column).value, row.number, label);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, `Dòng ${row.number}: ${label} không hợp lệ.`);
  }
}

/**
 * Doc so tien/so luong nguoi dung dan tay. Ho tro "1.234,50", "1,234.50", "1.234".
 * O trong tra ve null de phan biet "khong nhap" voi "nhap 0".
 */
function numberFromText(raw: string): number | null {
  const value = raw.trim();
  if (!value) return null;

  let normalized = value.replace(/\s/g, "").replace(/[đ₫]/gi, "").replace(/vnd/gi, "");
  if (!normalized) return null;

  const hasComma = normalized.includes(",");
  const hasDot = normalized.includes(".");
  if (hasComma && hasDot) {
    // 1.234,50 (kieu Viet Nam) hoac 1,234.50 (kieu Anh/My).
    if (normalized.lastIndexOf(",") > normalized.lastIndexOf(".")) {
      normalized = normalized.replace(/\./g, "").replace(",", ".");
    } else {
      normalized = normalized.replace(/,/g, "");
    }
  } else if (hasComma) {
    // "1,5" la thap phan; "1,234" la hang nghin.
    if (/,\d{1,2}$/.test(normalized)) normalized = normalized.replace(",", ".");
    else normalized = normalized.replace(/,/g, "");
  } else if (hasDot) {
    // "1.500" trong file Viet Nam thuong la 1500, khong phai 1.5.
    if (/^\d{1,3}(\.\d{3})+$/.test(normalized)) normalized = normalized.replace(/\./g, "");
  }

  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    throw new HttpError(400, `Giá trị "${raw}" không phải số hợp lệ.`);
  }
  const amount = Number(normalized);
  if (!Number.isFinite(amount)) throw new HttpError(400, `Giá trị "${raw}" không phải số hợp lệ.`);
  return amount;
}

function buildHeaderMap(sheet: ExcelJS.Worksheet): {
  row: number;
  columns: Partial<Record<Field, number>>;
  score: number;
} {
  let best: { row: number; columns: Partial<Record<Field, number>>; score: number } = {
    row: 0,
    columns: {},
    score: 0,
  };
  const maxHeaderRow = Math.min(sheet.rowCount, 10);
  const maxColumn = Math.min(sheet.columnCount, 60);

  for (let rowIndex = 1; rowIndex <= maxHeaderRow; rowIndex++) {
    const row = sheet.getRow(rowIndex);
    const columns: Partial<Record<Field, number>> = {};
    for (let columnIndex = 1; columnIndex <= maxColumn; columnIndex++) {
      const header = normalizeHeader(cellText(row, columnIndex));
      if (!header) continue;
      for (const field of fields) {
        if (columns[field]) continue;
        if (aliases[field].some((alias) => headerMatches(header, alias))) {
          columns[field] = columnIndex;
        }
      }
    }
    const score = fields.filter((field) => Boolean(columns[field])).length;
    if (score > best.score) best = { row: rowIndex, columns, score };
  }
  return best;
}

function pickSheet(workbook: ExcelJS.Workbook): {
  sheet: ExcelJS.Worksheet;
  header: { row: number; columns: Partial<Record<Field, number>>; score: number };
} {
  const candidates = workbook.worksheets
    .map((sheet) => ({ sheet, header: buildHeaderMap(sheet) }))
    .filter(
      (candidate) =>
        Boolean(candidate.header.columns.quantity) &&
        Boolean(candidate.header.columns.sku || candidate.header.columns.variantId),
    );

  if (candidates.length === 0) {
    throw new HttpError(
      400,
      "File Excel không có sheet nạp tồn hợp lệ. Cần tối thiểu cột Mã SKU (hoặc Mã biến thể) và Số lượng.",
    );
  }

  const preferred = candidates.find((candidate) =>
    /nhaptondauky|naptondauky|openingstock|opening/.test(normalizeHeader(candidate.sheet.name).replace(/\s+/g, "")),
  );
  if (preferred) return preferred;

  candidates.sort((left, right) => right.header.score - left.header.score);
  return candidates[0];
}

/**
 * Doc workbook thanh cac dong nap ton. Ham nay khong truy van CSDL: viec kiem tra SKU,
 * lo va han su dung thuoc ve opening-stock-import.service.
 */
export async function parseOpeningStockWorkbook(file: FileInput): Promise<OpeningStockExcelWorkbook> {
  if (!/\.xlsx$/i.test(file.originalname)) {
    throw new HttpError(400, "Chỉ hỗ trợ file Excel .xlsx.");
  }
  if (!file.buffer || file.buffer.length === 0) {
    throw new HttpError(400, "File Excel rỗng.");
  }

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(file.buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  } catch {
    throw new HttpError(400, "Không đọc được file Excel. Hãy kiểm tra file .xlsx có bị hỏng hoặc đang mở khóa.");
  }

  const { sheet, header } = pickSheet(workbook);
  if (sheet.rowCount > 2_000) {
    throw new HttpError(400, "File Excel có quá nhiều dòng. Mỗi phiếu chỉ hỗ trợ tối đa 500 dòng SKU.");
  }

  const rows: OpeningStockExcelRow[] = [];
  const maxRow = Math.min(sheet.rowCount, 2_000);
  for (let rowIndex = header.row + 1; rowIndex <= maxRow; rowIndex++) {
    const row = sheet.getRow(rowIndex);
    const sku = cellText(row, header.columns.sku);
    const variantId = cellText(row, header.columns.variantId);
    const quantityText = cellText(row, header.columns.quantity);
    const unitCostText = cellText(row, header.columns.unitCost);
    const lotNumber = cellText(row, header.columns.lotNumber);
    const manufacturingDate = cellDate(row, header.columns.manufacturingDate, "Ngày sản xuất");
    const expirationDate = cellDate(row, header.columns.expirationDate, "Hạn sử dụng");

    const hasAnyValue =
      Boolean(sku || variantId || quantityText || unitCostText || lotNumber || manufacturingDate || expirationDate);
    if (!hasAnyValue) continue;

    // Dong chi co SKU (mau trong) hoac so luong = 0 duoc bo qua de nguoi dung
    // chi can dien cac SKU thuc su co ton.
    if (!quantityText.trim()) continue;
    let quantity: number | null;
    try {
      quantity = numberFromText(quantityText);
    } catch (error) {
      throw new HttpError(400, `Dòng ${rowIndex}: ${error instanceof Error ? error.message : "Số lượng không hợp lệ."}`);
    }
    if (quantity === null || quantity === 0) continue;
    if (!Number.isSafeInteger(quantity) || quantity < 0) {
      throw new HttpError(400, `Dòng ${rowIndex}: Số lượng phải là số nguyên lớn hơn 0.`);
    }
    if (quantity > 1_000_000) {
      throw new HttpError(400, `Dòng ${rowIndex}: Số lượng vượt quá giới hạn cho phép.`);
    }

    if (!sku.trim() && !variantId.trim()) {
      throw new HttpError(400, `Dòng ${rowIndex}: thiếu Mã SKU hoặc Mã biến thể.`);
    }
    if (sku.length > 100) {
      throw new HttpError(400, `Dòng ${rowIndex}: Mã SKU tối đa 100 ký tự.`);
    }
    if (variantId && !UUID_PATTERN.test(variantId)) {
      throw new HttpError(400, `Dòng ${rowIndex}: Mã biến thể "${variantId}" không hợp lệ.`);
    }
    if (lotNumber.length > 100) {
      throw new HttpError(400, `Dòng ${rowIndex}: Số lô tối đa 100 ký tự.`);
    }

    let unitCost: number | null = null;
    if (unitCostText.trim()) {
      try {
        unitCost = numberFromText(unitCostText);
      } catch (error) {
        throw new HttpError(400, `Dòng ${rowIndex}: ${error instanceof Error ? error.message : "Giá vốn không hợp lệ."}`);
      }
      if (unitCost === null || unitCost < 0 || unitCost >= 10_000_000_000) {
        throw new HttpError(400, `Dòng ${rowIndex}: Giá vốn phải là số không âm và nhỏ hơn 10 tỷ.`);
      }
    }

    if (manufacturingDate && expirationDate && expirationDate < manufacturingDate) {
      throw new HttpError(
        400,
        `Dòng ${rowIndex}: Hạn sử dụng (${expirationDate}) phải bằng hoặc sau ngày sản xuất (${manufacturingDate}).`,
      );
    }

    rows.push({
      row: rowIndex,
      sku: sku.trim(),
      variantId: variantId.trim(),
      quantity,
      unitCost,
      lotNumber: lotNumber.trim(),
      manufacturingDate,
      expirationDate,
    });

    if (rows.length > 500) {
      throw new HttpError(400, "Mỗi phiếu nạp tồn chỉ hỗ trợ tối đa 500 dòng SKU.");
    }
  }

  if (rows.length === 0) {
    throw new HttpError(400, "File Excel không có dòng nào có số lượng nạp lớn hơn 0.");
  }

  return { sheetName: sheet.name, headerRow: header.row, rows };
}

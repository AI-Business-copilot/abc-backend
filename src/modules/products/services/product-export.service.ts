import ExcelJS from "exceljs";

import { prisma } from "../../../shared/infrastructure/database/prisma.client";

const HEADER_FILL: ExcelJS.Fill = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FF0F4C3A" },
};

function styleHeader(sheet: ExcelJS.Worksheet) {
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
  header.fill = HEADER_FILL;
  header.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  header.height = 26;
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columnCount } };
}

/**
 * Xuat toan bo danh muc san pham cua mot cua hang ra Excel.
 *
 * File xuat ra tuong thich voi bo nhap o product-excel.parser.ts: nguoi dung co the sua
 * gia/ton an toan/don vi roi nhap lai ma khong phai tao file moi.
 */
export async function buildProductWorkbook(businessId: string) {
  const templates = await prisma.productTemplate.findMany({
    where: { businessId },
    include: {
      category: { select: { name: true } },
      units: {
        orderBy: [{ isBase: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
        include: {
          variantUnits: {
            select: { id: true, variantId: true, barcode: true, salePrice: true, isActive: true },
          },
        },
      },
      productVariants: {
        include: {
          inventoryBalances: { select: { quantityOnHand: true, lotItemId: true } },
          variantAttributeValues: {
            include: {
              attribute: { select: { name: true } },
              attributeValue: { select: { value: true } },
            },
          },
        },
        orderBy: { sku: "asc" },
      },
    },
    orderBy: { name: "asc" },
  });

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "ABC Business Copilot";
  workbook.created = new Date();

  const productSheet = workbook.addWorksheet("San pham");
  productSheet.columns = [
    { header: "Mã sản phẩm", key: "templateCode", width: 16 },
    { header: "Tên sản phẩm", key: "productName", width: 32 },
    { header: "Danh mục", key: "category", width: 22 },
    { header: "Đơn vị cơ bản", key: "baseUnit", width: 14 },
    { header: "Theo dõi lô", key: "hasLotTracking", width: 12 },
    { header: "Mã SKU", key: "sku", width: 22 },
    { header: "Mã vạch", key: "barcode", width: 16 },
    { header: "Thuộc tính", key: "attributes", width: 34 },
    { header: "Giá vốn", key: "costPrice", width: 14 },
    { header: "Giá bán", key: "basePrice", width: 14 },
    { header: "Tồn kho", key: "stockQuantity", width: 12 },
    { header: "Tồn an toàn", key: "safetyStockQty", width: 12 },
    { header: "Đang bán", key: "isActive", width: 10 },
  ];

  const unitSheet = workbook.addWorksheet("Don vi quy doi");
  unitSheet.columns = [
    { header: "Mã SKU", key: "sku", width: 22 },
    { header: "Tên đơn vị", key: "unitName", width: 16 },
    { header: "Quy đổi", key: "factor", width: 12 },
    { header: "Mã vạch đơn vị", key: "barcode", width: 18 },
    { header: "Giá bán đơn vị", key: "salePrice", width: 16 },
    { header: "Tồn ban đầu", key: "initialQuantity", width: 14 },
    { header: "Đang dùng", key: "isActive", width: 10 },
  ];

  for (const template of templates) {
    const baseUnit = template.unitOfMeasure || "Cái";
    const category = template.category?.name || "";

    if (template.productVariants.length === 0) {
      productSheet.addRow({
        templateCode: template.code || "",
        productName: template.name,
        category,
        baseUnit,
        hasLotTracking: template.hasLotTracking ? "Có" : "Không",
        sku: "",
        barcode: "",
        attributes: "",
        costPrice: 0,
        basePrice: 0,
        stockQuantity: "",
        safetyStockQty: 0,
        isActive: template.isActive ? "Có" : "Không",
      });
    }

    for (const variant of template.productVariants) {
      const attributes = [...(variant.variantAttributeValues || [])]
        .map((value) => `${value.attribute.name}: ${value.attributeValue.value}`)
        .join("; ");
      productSheet.addRow({
        templateCode: template.code || "",
        productName: template.name,
        category,
        baseUnit,
        hasLotTracking: template.hasLotTracking ? "Có" : "Không",
        sku: variant.sku,
        barcode: variant.barcode || "",
        attributes,
        costPrice: Number(variant.costPrice),
        basePrice: Number(variant.basePrice),
        stockQuantity: variant.inventoryBalances.reduce((sum, balance) => sum + balance.quantityOnHand, 0),
        safetyStockQty: variant.safetyStockQty,
        isActive: variant.isActive ? "Có" : "Không",
      });
    }

    const variantsById = new Map(template.productVariants.map((variant) => [variant.id, variant]));
    for (const unit of template.units) {
      if (unit.isBase) continue;
      for (const row of unit.variantUnits) {
        const variant = variantsById.get(row.variantId);
        if (!variant) continue;
        const baseQty = variant.inventoryBalances.reduce(
          (sum, balance) => sum + Number(balance.quantityOnHand ?? 0),
          0,
        );
        unitSheet.addRow({
          sku: variant.sku,
          unitName: unit.name,
          factor: unit.factor,
          barcode: row.barcode || "",
          salePrice: row.salePrice != null ? Number(row.salePrice) : unit.salePrice != null ? Number(unit.salePrice) : "",
          initialQuantity: unit.factor > 0 ? Math.floor(baseQty / unit.factor) : 0,
          isActive: row.isActive ? "Có" : "Không",
        });
      }
    }
  }

  for (const sheet of [productSheet, unitSheet]) {
    styleHeader(sheet);
    sheet.eachRow((row, index) => {
      if (index === 1) return;
      row.alignment = { vertical: "middle" };
    });
  }

  const help = workbook.addWorksheet("Huong dan");
  help.columns = [{ width: 110 }];
  const lines = [
    "HƯỚNG DẪN NHẬP SẢN PHẨM BẰNG EXCEL",
    "",
    "1. Sheet “San pham”: mỗi dòng là một biến thể SKU. Các dòng cùng tên sản phẩm (hoặc cùng mã sản phẩm) thuộc về một sản phẩm cha.",
    "2. Cột bắt buộc: Tên sản phẩm (hoặc Mã sản phẩm), Mã SKU, Giá bán. Các cột khác có thể để trống.",
    "3. Đơn vị cơ bản để trống sẽ mặc định là “Cái”. Nếu sản phẩm đã tồn tại, đơn vị cơ bản phải khớp với dữ liệu đang lưu.",
    "4. Cột Thuộc tính ghi dạng: Màu sắc: Đỏ; Kích cỡ: XL. Hệ thống sẽ tự tạo thuộc tính/giá trị nếu chưa có.",
    "5. Cột Tồn kho là số lượng theo đơn vị cơ bản. Khi nhập, số này sẽ được đặt vào tồn kho (đơn vị cơ bản) của SKU; để trống nếu không muốn thay đổi tồn.",
    "6. Sheet “Don vi quy doi” (tùy chọn): mỗi dòng gán một đơn vị lớn (thùng/hộp) cho một SKU, kèm quy đổi, mã vạch và giá bán riêng. Cột “Tồn ban đầu” chỉ được cộng khi đơn vị đó mới được tạo và SKU không điền cột Tồn kho.",
    "7. Với SKU đã tồn tại, hệ thống cập nhật giá vốn, giá bán, tồn kho (nếu có cột), tồn an toàn, mã vạch, trạng thái và thuộc tính; không xóa biến thể.",
    "8. Mã vạch để trống sẽ được hệ thống tự sinh. Mã vạch phải duy nhất trong toàn cửa hàng.",
    "9. Tải file này, sửa trực tiếp, rồi dùng chức năng Nhập Excel để xem trước và xác nhận.",
  ];
  lines.forEach((line, index) => {
    const row = help.addRow([line]);
    row.getCell(1).alignment = { wrapText: true, vertical: "middle" };
    if (index === 0) row.font = { bold: true, size: 13, color: { argb: "FF0F4C3A" } };
    if (line.startsWith("HƯỚNG DẪN")) row.height = 24;
  });

  return workbook;
}

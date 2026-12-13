const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");

const ExcelJS = require("exceljs");
const {
  parseOpeningStockWorkbook,
} = require("../src/modules/inventory/services/opening-stock-excel.parser.ts");

async function workbook(rows, sheetName = "Nhap ton dau ky", extraSheets = []) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet(sheetName);
  for (const row of rows) sheet.addRow(row);
  for (const extra of extraSheets) {
    const extraSheet = book.addWorksheet(extra.name);
    for (const row of extra.rows) extraSheet.addRow(row);
  }
  const buffer = await book.xlsx.writeBuffer();
  return { originalname: "nap-ton.xlsx", buffer: Buffer.from(buffer) };
}

test("doc duoc SKU, so luong, gia von, lo va ngay", async () => {
  const parsed = await parseOpeningStockWorkbook(
    await workbook([
      ["Mã SKU", "Số lượng *", "Giá vốn (đ)", "Số lô *", "Ngày sản xuất *", "Hạn sử dụng *"],
      ["SKU-1", 10, "95,000", "LOT-1", new Date(2026, 0, 15), new Date(2027, 0, 15)],
      ["SKU-2", "5", "", "", "", ""],
      ["SKU-3", "", "100", "", "", ""],
    ]),
  );

  assert.equal(parsed.sheetName, "Nhap ton dau ky");
  assert.equal(parsed.rows.length, 2);

  assert.deepEqual(parsed.rows[0], {
    row: 2,
    sku: "SKU-1",
    variantId: "",
    quantity: 10,
    unitCost: 95000,
    lotNumber: "LOT-1",
    manufacturingDate: "2026-01-15",
    expirationDate: "2027-01-15",
  });
  assert.equal(parsed.rows[1].sku, "SKU-2");
  assert.equal(parsed.rows[1].quantity, 5);
  assert.equal(parsed.rows[1].unitCost, null);
});

test("ho tro cot Ma bien the va ngay kieu so serial cua Excel", async () => {
  const parsed = await parseOpeningStockWorkbook(
    await workbook([
      ["Mã biến thể", "Số lượng", "Số lô", "Ngày sản xuất", "Hạn sử dụng"],
      ["11111111-1111-4111-8111-111111111111", 2, "LOT-2", 46388, "2028-01-01"],
    ]),
  );

  assert.equal(parsed.rows[0].variantId, "11111111-1111-4111-8111-111111111111");
  assert.equal(parsed.rows[0].manufacturingDate, "2027-01-01");
  assert.equal(parsed.rows[0].expirationDate, "2028-01-01");
});

test("tu chon sheet nap ton, bo qua sheet huong dan va ton hien tai", async () => {
  const parsed = await parseOpeningStockWorkbook(
    await workbook(
      [["Số lượng", "Mã SKU"], [1, "SKU-DUNG"]],
      "Nhap ton dau ky",
      [
        {
          name: "Huong dan",
          rows: [["Hướng dẫn nhập tồn"], ["Điền số lượng vào sheet Nhap ton dau ky"]],
        },
        {
          name: "Ton hien tai",
          rows: [["Mã SKU", "Tồn hiện tại"], ["SKU-KHAC", 99]],
        },
      ],
    ),
  );

  assert.equal(parsed.rows[0].sku, "SKU-DUNG");
});

test("bao loi khi co so luong nhung thieu SKU", async () => {
  await assert.rejects(
    async () =>
      parseOpeningStockWorkbook(
        await workbook([
          ["Mã SKU", "Số lượng"],
          ["", 4],
        ]),
      ),
    /thiếu Mã SKU hoặc Mã biến thể/,
  );
});

test("bao loi khi ngay khong co that", async () => {
  await assert.rejects(
    async () =>
      parseOpeningStockWorkbook(
        await workbook([
          ["Mã SKU", "Số lượng", "Ngày sản xuất", "Hạn sử dụng"],
          ["SKU-1", 1, "31/02/2027", "2028-01-01"],
        ]),
      ),
    /không phải ngày có thật/,
  );
});

test("bao loi khi file khong co dong so luong nao", async () => {
  await assert.rejects(
    async () =>
      parseOpeningStockWorkbook(
        await workbook([
          ["Mã SKU", "Số lượng"],
          ["SKU-1", ""],
          ["SKU-2", 0],
        ]),
      ),
    /không có dòng nào có số lượng nạp lớn hơn 0/,
  );
});

test("chi nhan file xlsx", async () => {
  const file = await workbook([
    ["Mã SKU", "Số lượng"],
    ["SKU-1", 1],
  ]);
  file.originalname = "nap-ton.xls";
  await assert.rejects(() => parseOpeningStockWorkbook(file), /Chỉ hỗ trợ file Excel \.xlsx/);
});

const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");

const ExcelJS = require("exceljs");

const businessId = "11111111-1111-4111-8111-111111111111";

let captured = null;
let variantQuery = null;

const dbPath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    prisma: {
      productVariant: {
        findMany: async (args) => {
          variantQuery = args;
          return [
            {
              id: "v-lot",
              sku: "LOT-SKU",
              costPrice: "20.00",
              template: { hasLotTracking: true, name: "Sản phẩm theo lô" },
            },
            {
              id: "v-no-lot",
              sku: "NO-LOT-SKU",
              costPrice: "30.00",
              template: { hasLotTracking: false, name: "Sản phẩm không lô" },
            },
          ];
        },
      },
    },
  },
};

const inventoryPath = require.resolve("../src/modules/inventory/inventory.service.ts");
require.cache[inventoryPath] = {
  id: inventoryPath,
  filename: inventoryPath,
  loaded: true,
  exports: {
    inventoryService: {
      createSheet: async (business, auth, body, finance) => {
        captured = { businessId: business, authUserId: auth, body, finance };
        return { id: "sheet-1", code: "OSTK-2026-001" };
      },
    },
  },
};

const {
  importOpeningStockWorkbook,
} = require("../src/modules/inventory/services/opening-stock-import.service.ts");

async function workbook(rows, sheetName = "Nhap ton dau ky") {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet(sheetName);
  for (const row of rows) sheet.addRow(row);
  const buffer = await book.xlsx.writeBuffer();
  return { originalname: "nap-ton.xlsx", buffer: Buffer.from(buffer) };
}

function reset() {
  captured = null;
  variantQuery = null;
}

test("tao phieu nhap tu Excel, lay gia von hien tai khi de trong", async () => {
  reset();
  const file = await workbook([
    ["Mã SKU", "Số lượng", "Giá vốn", "Số lô", "Ngày sản xuất", "Hạn sử dụng"],
    ["LOT-SKU", 3, "12,5", "LOT-1", "2026-01-01", "2027-01-01"],
    ["NO-LOT-SKU", 4, "", "", "", ""],
  ]);

  const result = await importOpeningStockWorkbook({
    businessId,
    authUserId: "auth-1",
    file,
  });

  assert.equal(result.id, "sheet-1");
  assert.equal(variantQuery.where.businessId, businessId);
  assert.equal(captured.businessId, businessId);
  assert.equal(captured.authUserId, "auth-1");
  assert.equal(captured.finance, false);
  assert.equal(captured.body.apply, false);
  assert.match(captured.body.note, /nap-ton\.xlsx/);
  assert.deepEqual(captured.body.items, [
    {
      variantId: "v-lot",
      quantity: 3,
      unitCost: 12.5,
      lotNumber: "LOT-1",
      manufacturingDate: "2026-01-01",
      expirationDate: "2027-01-01",
    },
    {
      variantId: "v-no-lot",
      quantity: 4,
      unitCost: 30,
    },
  ]);
});

test("bao loi khi SKU theo lo thieu ngay san xuat", async () => {
  reset();
  const file = await workbook([
    ["Mã SKU", "Số lượng", "Số lô", "Hạn sử dụng"],
    ["LOT-SKU", 3, "LOT-1", "2027-01-01"],
  ]);

  await assert.rejects(
    () => importOpeningStockWorkbook({ businessId, authUserId: "auth-1", file }),
    /cần nhập ngày sản xuất/,
  );
  assert.equal(captured, null);
});

test("bao loi khi SKU khong thuoc cua hang", async () => {
  reset();
  const file = await workbook([
    ["Mã SKU", "Số lượng"],
    ["KHONG-CO", 1],
  ]);

  await assert.rejects(
    () => importOpeningStockWorkbook({ businessId, authUserId: "auth-1", file }),
    /không tìm thấy SKU "KHONG-CO"/,
  );
  assert.equal(captured, null);
});

test("bao loi khi mot SKU lap cung so lo", async () => {
  reset();
  const file = await workbook([
    ["Mã SKU", "Số lượng", "Số lô", "Ngày sản xuất", "Hạn sử dụng"],
    ["LOT-SKU", 1, "LOT-1", "2026-01-01", "2027-01-01"],
    ["LOT-SKU", 2, "LOT-1", "2026-01-01", "2027-01-01"],
  ]);

  await assert.rejects(
    () => importOpeningStockWorkbook({ businessId, authUserId: "auth-1", file }),
    /bị lặp số lô/,
  );
  assert.equal(captured, null);
});

test("truyen apply=true va note khi client yeu cau ap dung ngay", async () => {
  reset();
  const file = await workbook([
    ["Mã SKU", "Số lượng"],
    ["NO-LOT-SKU", 2],
  ]);

  await importOpeningStockWorkbook({
    businessId,
    authUserId: "auth-1",
    file,
    apply: true,
    finance: true,
    note: "Tồn đầu kỳ tháng 12",
  });

  assert.equal(captured.body.apply, true);
  assert.equal(captured.body.note, "Tồn đầu kỳ tháng 12");
  assert.equal(captured.finance, true);
});

const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const ExcelJS = require("exceljs");
const { Prisma } = require("@prisma/client");
const { randomUUID } = require("node:crypto");

const businessId = "11111111-1111-4111-8111-111111111111";

let state;

function matches(row, where = {}) {
  return Object.entries(where).every(([key, condition]) => {
    if (condition && typeof condition === "object" && !Array.isArray(condition)) {
      if ("in" in condition) return condition.in.includes(row[key]);
      if ("notIn" in condition) return !condition.notIn.includes(row[key]);
      if ("startsWith" in condition) return typeof row[key] === "string" && row[key].startsWith(condition.startsWith);
      if ("not" in condition) return row[key] !== condition.not;
      if ("equals" in condition) return row[key] === condition.equals;
      return true;
    }
    return row[key] === condition;
  });
}

function templateView(template) {
  return {
    ...template,
    category: template.categoryId ? state.categories.find((row) => row.id === template.categoryId) || null : null,
    units: state.productUnits
      .filter((unit) => unit.templateId === template.id)
      .map((unit) => ({
        ...unit,
        variantUnits: state.variantUnits.filter((row) => row.unitId === unit.id),
      })),
    productVariants: state.variants
      .filter((variant) => variant.templateId === template.id)
      .map((variant) => ({
        ...variant,
        inventoryBalances: state.balances.filter((row) => row.variantId === variant.id),
        variantAttributeValues: state.variantAttributeValues
          .filter((row) => row.variantId === variant.id)
          .map((row) => ({
            attribute: state.attributes.find((attribute) => attribute.id === row.attributeId),
            attributeValue: state.attributeValues.find((value) => value.id === row.attributeValueId),
          })),
      })),
  };
}

const db = {
  $queryRaw: async () => [],
  user: { findUnique: async () => ({ id: "99999999-9999-4999-8999-999999999999", status: "ACTIVE" }) },
  inventoryCostEvent: { create: async ({ data }) => { (state.costEvents ??= []).push(data); return data; } },
  openingStockSheet: { create: async ({ data }) => { (state.sheets ??= []).push(data); return data; } },
  productTemplate: {
    findMany: async ({ where, include }) => {
      const rows = state.templates.filter((row) => matches(row, where));
      return include ? rows.map(templateView) : rows;
    },
    findFirst: async ({ where }) => state.templates.find((row) => matches(row, where)) || null,
    create: async ({ data }) => {
      const row = {
        id: randomUUID(),
        categoryId: null,
        hasLotTracking: false,
        isActive: true,
        code: null,
        ...data,
      };
      state.templates.push(row);
      return { id: row.id };
    },
  },
  category: {
    findMany: async ({ where }) => state.categories.filter((row) => matches(row, where)),
  },
  productVariant: {
    findMany: async ({ where }) => {
      const rows = state.variants.filter((row) => matches(row, where));
      return rows.map((variant) => ({
        ...variant,
        template: state.templates.find((template) => template.id === variant.templateId),
      }));
    },
    findFirst: async ({ where }) => {
      const row = state.variants.find((variant) => matches(variant, where));
      if (!row) return null;
      return {
        ...row,
        template: state.templates.find((template) => template.id === row.templateId),
      };
    },
    create: async ({ data }) => {
      const row = { id: randomUUID(), ...data };
      state.variants.push(row);
      return { id: row.id };
    },
    update: async ({ where, data }) => {
      const row = state.variants.find((variant) => variant.id === where.id);
      Object.assign(row, data);
      return row;
    },
  },
  productVariantUnit: {
    findMany: async ({ where }) => state.variantUnits.filter((row) => matches(row, where)),
    findFirst: async ({ where }) => state.variantUnits.find((row) => matches(row, where)) || null,
    create: async ({ data }) => {
      const row = { id: randomUUID(), isActive: true, barcode: null, salePrice: null, ...data };
      state.variantUnits.push(row);
      return row;
    },
    update: async ({ where, data }) => {
      const row = state.variantUnits.find((unit) => unit.id === where.id);
      Object.assign(row, data);
      return row;
    },
  },
  productLotItem: {
    findMany: async ({ where }) => state.lots.filter((row) => matches(row, where)),
    findFirst: async ({ where }) => state.lots.find((row) => matches(row, where)) || null,
  },
  productUnit: {
    findMany: async ({ where }) =>
      state.productUnits.filter((row) => matches(row, where)).map((unit) => ({
        ...unit,
        variantUnits: state.variantUnits.filter((row) => row.unitId === unit.id),
      })),
    findFirst: async ({ where, orderBy }) => {
      let rows = state.productUnits.filter((row) => matches(row, where));
      if (orderBy?.sortOrder === "desc") rows = rows.sort((a, b) => b.sortOrder - a.sortOrder);
      return rows[0] || null;
    },
    create: async ({ data }) => {
      const row = { id: randomUUID(), isActive: true, salePrice: null, sortOrder: 0, ...data };
      state.productUnits.push(row);
      return row;
    },
    upsert: async ({ where, create, update }) => {
      const row = state.productUnits.find(
        (unit) => unit.templateId === where.templateId_name.templateId && unit.name === where.templateId_name.name,
      );
      if (row) {
        Object.assign(row, update);
        return { id: row.id };
      }
      const created = { id: randomUUID(), ...create };
      state.productUnits.push(created);
      return { id: created.id };
    },
    update: async ({ where, data }) => {
      const row = state.productUnits.find((unit) => unit.id === where.id);
      Object.assign(row, data);
      return row;
    },
    delete: async ({ where }) => {
      state.productUnits = state.productUnits.filter((unit) => unit.id !== where.id);
      return {};
    },
  },
  attribute: {
    findFirst: async ({ where }) => state.attributes.find((row) => matches(row, where)) || null,
    create: async ({ data }) => {
      const row = { id: randomUUID(), ...data };
      state.attributes.push(row);
      return row;
    },
  },
  attributeValue: {
    findFirst: async ({ where }) => state.attributeValues.find((row) => matches(row, where)) || null,
    create: async ({ data }) => {
      const row = { id: randomUUID(), ...data };
      state.attributeValues.push(row);
      return row;
    },
  },
  variantAttributeValue: {
    deleteMany: async ({ where }) => {
      state.variantAttributeValues = state.variantAttributeValues.filter((row) => row.variantId !== where.variantId);
      return { count: 0 };
    },
    upsert: async ({ where, create, update }) => {
      const row = state.variantAttributeValues.find(
        (item) => item.variantId === where.variantId_attributeId.variantId && item.attributeId === where.variantId_attributeId.attributeId,
      );
      if (row) Object.assign(row, update);
      else state.variantAttributeValues.push({ ...create });
      return {};
    },
  },
  inventoryLedger: {
    findFirst: async ({ where }) => state.ledger.find(row => matches(row, where)) ?? null,
    create: async ({ data }) => {
      const row = { id: randomUUID(), ...data };
      state.ledger.push(row);
      return row;
    },
  },
  inventoryBalance: {
    aggregate: async ({ where }) => ({ _sum: Object.fromEntries(["quantityOnHand", "damagedQuantity", "heldQuantity"].map(key => [key, state.balances.filter(row => matches(row, where)).reduce((sum, row) => sum + (row[key] ?? 0), 0)])) }),
    findFirst: async ({ where = {} } = {}) => {
      const row = state.balances.find(
        (balance) =>
          (where.id === undefined || balance.id === where.id) &&
          (where.businessId === undefined || balance.businessId === where.businessId) &&
          (where.variantId === undefined || balance.variantId === where.variantId) &&
          (where.lotItemId === undefined || balance.lotItemId === where.lotItemId),
      );
      return row || null;
    },
    update: async ({ where, data }) => {
      const row = state.balances.find((balance) => balance.id === where.id);
      if (!row) throw new Error("inventory balance not found");
      for (const [key, value] of Object.entries(data)) {
        if (value && typeof value === "object" && "increment" in value) {
          row[key] = (row[key] || 0) + value.increment;
        } else {
          row[key] = value;
        }
      }
      return row;
    },
    create: async ({ data }) => {
      const created = { id: randomUUID(), ...data };
      state.balances.push(created);
      return created;
    },
    upsert: async ({ where, create, update }) => {
      const row = state.balances.find(
        (balance) => balance.businessId === where.businessId_variantId.businessId &&
          balance.variantId === where.businessId_variantId.variantId &&
          balance.lotItemId === null,
      );
      if (row) {
        Object.assign(row, update);
        return row;
      }
      const created = { id: randomUUID(), ...create };
      state.balances.push(created);
      return created;
    },
  },
  $transaction: async (work) => {
    const snapshot = JSON.stringify(state);
    try {
      return await work(db);
    } catch (error) {
      Object.assign(state, JSON.parse(snapshot));
      throw error;
    }
  },
};

const dbPath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { prisma: db } };

const { parseProductWorkbook } = require("../src/modules/products/services/product-excel.parser.ts");
const { previewProductImport, confirmProductImport } = require("../src/modules/products/services/product-import.service.ts");
const { buildProductWorkbook } = require("../src/modules/products/services/product-export.service.ts");

const file = (buffer, name = "products.xlsx") => ({ originalname: name, buffer });

async function workbookFile(rows, unitRows) {
  const book = new ExcelJS.Workbook();
  const productSheet = book.addWorksheet("San pham");
  productSheet.addRow([
    "Mã sản phẩm",
    "Tên sản phẩm",
    "Danh mục",
    "Đơn vị cơ bản",
    "Theo dõi lô",
    "Mã SKU",
    "Mã vạch",
    "Thuộc tính",
    "Giá vốn",
    "Giá bán",
    "Tồn kho",
    "Tồn an toàn",
    "Đang bán",
  ]);
  for (const row of rows) productSheet.addRow(row);
  if (unitRows) {
    const unitSheet = book.addWorksheet("Don vi quy doi");
    unitSheet.addRow(["Mã SKU", "Tên đơn vị", "Quy đổi", "Mã vạch đơn vị", "Giá bán đơn vị", "Đang dùng"]);
    for (const row of unitRows) unitSheet.addRow(row);
  }
  return file(Buffer.from(await book.xlsx.writeBuffer()));
}

const productColumns = [
  "Mã sản phẩm",
  "Tên sản phẩm",
  "Danh mục",
  "Đơn vị cơ bản",
  "Theo dõi lô",
  "Mã SKU",
  "Mã vạch",
  "Thuộc tính",
  "Giá vốn",
  "Giá bán",
  "Tồn kho",
  "Tồn an toàn",
  "Đang bán",
];

const productRow = (overrides = {}) => {
  const merged = {
    "Mã sản phẩm": "KEM-001",
    "Tên sản phẩm": "Kem đánh răng",
    "Danh mục": "Chăm sóc",
    "Đơn vị cơ bản": "Tuýp",
    "Theo dõi lô": "Có",
    "Mã SKU": "KEM-001-A",
    "Mã vạch": "",
    "Thuộc tính": "Màu sắc: Bạc hà",
    "Giá vốn": 40000,
    "Giá bán": 65000,
    "Tồn kho": 25,
    "Tồn an toàn": 10,
    "Đang bán": "Có",
    ...overrides,
  };
  return productColumns.map((column) => merged[column] ?? "");
};

beforeEach(() => {
  state = {
    templates: [],
    categories: [{ id: randomUUID(), businessId, name: "Chăm sóc" }],
    variants: [],
    productUnits: [],
    variantUnits: [],
    lots: [],
    attributes: [],
    attributeValues: [],
    variantAttributeValues: [],
    balances: [],
    ledger: [],
  };
});

test("parses Vietnamese product and unit sheets with attributes", async () => {
  const parsed = await parseProductWorkbook(
    await workbookFile([productRow()], [["KEM-001-A", "Thùng", 24, "8930000000011", 1400000, "Có"]]),
  );
  assert.equal(parsed.issues.length, 0);
  assert.equal(parsed.mapping.sku, 6);
  assert.equal(parsed.mapping.basePrice, 10);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].sku, "KEM-001-A");
  assert.equal(parsed.items[0].baseUnit, "Tuýp");
  assert.deepEqual(parsed.items[0].attributes, [{ name: "Màu sắc", value: "Bạc hà" }]);
  assert.equal(parsed.items[0].basePrice, "65000.00");
  assert.equal(parsed.units.length, 1);
  assert.equal(parsed.units[0].factor, 24);
  assert.equal(parsed.units[0].salePrice, "1400000.00");
});

test("reports duplicate SKU, bad price and malformed attribute without throwing", async () => {
  const parsed = await parseProductWorkbook(
    await workbookFile([
      productRow(),
      productRow(),
      productRow({ "Mã SKU": "KEM-001-B", "Giá bán": "12.34.56" }),
      productRow({ "Mã SKU": "KEM-001-C", "Thuộc tính": "Màu sắc" }),
    ]),
  );
  assert.equal(parsed.items[0].error, undefined);
  assert.match(parsed.items[1].error, /lặp/);
  assert.match(parsed.items[2].error, /Giá bán/);
  assert.match(parsed.items[3].error, /Tên: Giá trị/);
});

test("template-only rows are skipped and CSV headers are detected", async () => {
  const parsed = await parseProductWorkbook(await workbookFile([productRow({ "Mã SKU": "", "Giá bán": "" })]));
  assert.equal(parsed.items.length, 0);
  assert.equal(parsed.skipped.length, 1);
  assert.match(parsed.skipped[0].reason, /Thiếu mã SKU/);

  const csv = file(Buffer.from("Ten san pham,Ma SKU,Gia ban\nKem,KEM-9,12000"), "products.csv");
  const fromCsv = await parseProductWorkbook(csv);
  assert.equal(fromCsv.items[0].sku, "KEM-9");
  assert.equal(fromCsv.items[0].basePrice, "12000.00");
});

test("export file round-trips through the importer", async () => {
  const templateId = randomUUID();
  state.templates.push({
    id: templateId,
    businessId,
    code: "KEM-001",
    name: "Kem đánh răng",
    categoryId: null,
    unitOfMeasure: "Tuýp",
    hasLotTracking: true,
    isActive: true,
  });
  const attribute = { id: randomUUID(), businessId, name: "Màu sắc" };
  const value = { id: randomUUID(), businessId, attributeId: attribute.id, value: "Bạc hà" };
  state.attributes.push(attribute);
  state.attributeValues.push(value);
  const variant = {
    id: randomUUID(),
    businessId,
    templateId,
    sku: "KEM-001-A",
    barcode: "8930000000004",
    basePrice: new Prisma.Decimal("65000"),
    costPrice: new Prisma.Decimal("40000"),
    safetyStockQty: 10,
    isActive: true,
  };
  state.variants.push(variant);
  state.variantAttributeValues.push({ variantId: variant.id, attributeId: attribute.id, attributeValueId: value.id });
  const unit = { id: randomUUID(), businessId, templateId, name: "Thùng", factor: 24, isBase: false, sortOrder: 1, isActive: true };
  state.productUnits.push(unit);
  state.variantUnits.push({
    id: randomUUID(),
    businessId,
    variantId: variant.id,
    unitId: unit.id,
    barcode: "8930000000011",
    salePrice: new Prisma.Decimal("1400000"),
    isActive: true,
  });

  const exported = await buildProductWorkbook(businessId);
  const parsed = await parseProductWorkbook(file(Buffer.from(await exported.xlsx.writeBuffer())));
  assert.equal(parsed.issues.length, 0);
  assert.equal(parsed.items[0].sku, "KEM-001-A");
  assert.equal(parsed.items[0].basePrice, "65000.00");
  assert.equal(parsed.items[0].attributes[0].value, "Bạc hà");
  assert.equal(parsed.units[0].unitName, "Thùng");
  assert.equal(parsed.units[0].barcode, "8930000000011");
});

test("preview writes nothing and confirm creates template, variant, stock and unit", async () => {
  const input = await workbookFile([productRow({ "Theo dõi lô": "Không" })], [["KEM-001-A", "Thùng", 24, "8930000000011", 1400000, "Có"]]);
  const preview = await previewProductImport(businessId, input);
  assert.equal(preview.valid, true, JSON.stringify(preview.items));
  assert.equal(preview.summary.newTemplates, 1);
  assert.equal(preview.summary.createProducts, 1);
  assert.equal(state.templates.length, 0);
  assert.equal(state.variants.length, 0);

  const result = await confirmProductImport(businessId, input, preview.mapping, preview.unitMapping, preview.digest, { finance: true, authUserId: "auth" });
  assert.equal(result.templatesCreated, 1);
  assert.equal(result.variantsCreated, 1);
  assert.equal(result.unitsCreated, 1);

  const template = state.templates[0];
  assert.equal(template.name, "Kem đánh răng");
  assert.equal(template.unitOfMeasure, "Tuýp");
  assert.equal(template.code, "KEM-001");
  assert.equal(state.productUnits.find((unit) => unit.isBase).name, "Tuýp");

  const variant = state.variants[0];
  assert.equal(variant.sku, "KEM-001-A");
  assert.equal(variant.basePrice.toFixed(2), "65000.00");
  assert.equal(variant.costPrice.toFixed(2), "40000.00");
  assert.equal(variant.safetyStockQty, 10);
  assert.ok(variant.barcode);
  assert.equal(state.balances.length, 1);
  assert.equal(state.balances[0].quantityOnHand, 25);
  assert.equal(state.ledger[0].totalCostValue.toFixed(2), "1000000.00");
  assert.equal(state.ledger[0].referenceDocType, "OPENING_STOCK_SHEET");
  assert.ok(result.openingSheetId);
  assert.equal(state.attributes[0].name, "Màu sắc");

  const unit = state.productUnits.find((row) => row.name === "Thùng");
  assert.equal(unit.factor, 24);
  const row = state.variantUnits.find((item) => item.unitId === unit.id);
  assert.equal(row.barcode, "8930000000011");
  assert.equal(row.salePrice.toFixed(2), "1400000.00");
});

test("an import by someone who may not read finance leaves the cost price alone", async () => {
  const input = await workbookFile([productRow({ "Tồn kho": "" })]);
  const preview = await previewProductImport(businessId, input);
  await confirmProductImport(businessId, input, preview.mapping, preview.unitMapping, preview.digest, { finance: false });
  assert.equal(state.variants[0].costPrice.toFixed(2), "0.00", "a new SKU starts without a cost price");
  assert.equal(state.variants[0].basePrice.toFixed(2), "65000.00");

  state.variants[0].costPrice = new Prisma.Decimal("30000"); // set by the owner later
  const again = await previewProductImport(businessId, input);
  await confirmProductImport(businessId, input, again.mapping, again.unitMapping, again.digest, { finance: false });
  assert.equal(state.variants[0].costPrice.toFixed(2), "30000.00", "an update keeps the stored cost price");
});

test("generates template code when the file leaves it blank", async () => {
  const input = await workbookFile([productRow({ "Mã sản phẩm": "", "Theo dõi lô": "Không" })]);
  const preview = await previewProductImport(businessId, input);
  assert.equal(preview.valid, true, JSON.stringify(preview.items));
  const result = await confirmProductImport(businessId, input, preview.mapping, preview.unitMapping, preview.digest, { finance: true, authUserId: "auth" });
  assert.equal(result.templatesCreated, 1);
  assert.match(state.templates[0].code, /^TMP-\d{4}-\d{4}$/);
});

test("existing SKU updates prices and unit instead of duplicating", async () => {
  const templateId = randomUUID();
  state.templates.push({
    id: templateId,
    businessId,
    code: "KEM-001",
    name: "Kem đánh răng",
    categoryId: null,
    unitOfMeasure: "Tuýp",
    hasLotTracking: true,
    isActive: true,
  });
  const variant = {
    id: randomUUID(),
    businessId,
    templateId,
    sku: "KEM-001-A",
    barcode: "8930000000004",
    basePrice: new Prisma.Decimal("50000"),
    costPrice: new Prisma.Decimal("30000"),
    safetyStockQty: 1,
    isActive: true,
  };
  state.variants.push(variant);
  state.balances.push({
    id: randomUUID(),
    businessId,
    variantId: variant.id,
    lotItemId: null,
    quantityOnHand: 7,
    damagedQuantity: 0,
  });
  const unit = { id: randomUUID(), businessId, templateId, name: "Thùng", factor: 12, isBase: false, sortOrder: 1, isActive: true };
  state.productUnits.push(unit);

  const input = await workbookFile([productRow({ "Tồn kho": "" })], [["KEM-001-A", "Thùng", 24, "8930000000011", 1400000, "Có"]]);
  const preview = await previewProductImport(businessId, input);
  assert.equal(preview.items[0].action, "update");
  assert.equal(preview.summary.newTemplates, 0);

  const result = await confirmProductImport(businessId, input, preview.mapping, preview.unitMapping, preview.digest, { finance: true, authUserId: "auth" });
  assert.equal(result.templatesCreated, 0);
  assert.equal(result.variantsUpdated, 1);
  assert.equal(result.unitsUpdated, 1);
  assert.equal(state.variants.length, 1);
  assert.equal(state.variants[0].costPrice.toFixed(2), "30000.00");
  assert.equal(state.ledger.length, 0);
  assert.equal(state.variants[0].basePrice.toFixed(2), "65000.00");
  assert.equal(state.balances[0].quantityOnHand, 7);
  assert.equal(state.productUnits.find((row) => row.name === "Thùng").factor, 24);
  assert.equal(state.variantUnits[0].barcode, "8930000000011");
});

test("barcode conflicts, stale digest and invalid files block confirmation", async () => {
  const templateId = randomUUID();
  state.templates.push({
    id: templateId,
    businessId,
    code: "OLD-001",
    name: "Sản phẩm cũ",
    categoryId: null,
    unitOfMeasure: "Cái",
    hasLotTracking: false,
    isActive: true,
  });
  state.variants.push({
    id: randomUUID(),
    businessId,
    templateId,
    sku: "OLD-001-A",
    barcode: "8930000000099",
    basePrice: new Prisma.Decimal("1000"),
    costPrice: new Prisma.Decimal("500"),
    safetyStockQty: 0,
    isActive: true,
  });

  const conflict = await workbookFile([productRow({ "Mã vạch": "8930000000099" })]);
  const preview = await previewProductImport(businessId, conflict);
  assert.equal(preview.valid, false);
  assert.match(preview.items[0].error, /đã được dùng/);
  await assert.rejects(
    confirmProductImport(businessId, conflict, preview.mapping, preview.unitMapping, preview.digest, { finance: true, authUserId: "auth" }),
    (error) => error.statusCode === 400,
  );

  const validFile = await workbookFile([productRow()]);
  const good = await previewProductImport(businessId, validFile);
  assert.equal(good.valid, true);
  const changed = await workbookFile([productRow({ "Giá bán": 70000 })]);
  await assert.rejects(
    confirmProductImport(businessId, changed, good.mapping, good.unitMapping, good.digest, { finance: true, authUserId: "auth" }),
    (error) => error.statusCode === 409,
  );

  const duplicate = await workbookFile([productRow(), productRow()]);
  const badPreview = await previewProductImport(businessId, duplicate);
  assert.equal(badPreview.valid, false);
  await assert.rejects(
    confirmProductImport(businessId, duplicate, badPreview.mapping, badPreview.unitMapping, badPreview.digest, { finance: true, authUserId: "auth" }),
    (error) => error.statusCode === 400,
  );
});


test("Excel refuses stock without finance permission, explicit cost, or required lot identity", async () => {
  for (const [row, finance, status] of [
    [productRow({ "Theo dõi lô": "Không" }), false, 403],
    [productRow({ "Theo dõi lô": "Không", "Giá vốn": "" }), true, 400],
    [productRow(), true, 400],
  ]) {
    const input = await workbookFile([row]);
    const preview = await previewProductImport(businessId, input);
    await assert.rejects(confirmProductImport(businessId, input, preview.mapping, preview.unitMapping, preview.digest, { finance, authUserId: "auth" }), error => error.statusCode === status);
    assert.equal(state.variants.length, 0);
    assert.equal(state.ledger.length, 0);
  }
});

test("reimporting opening quantities cannot overwrite or duplicate live stock and cost", async () => {
  const input = await workbookFile([productRow({ "Theo dõi lô": "Không" })]);
  const preview = await previewProductImport(businessId, input);
  await confirmProductImport(businessId, input, preview.mapping, preview.unitMapping, preview.digest, { finance: true, authUserId: "auth" });
  const before = JSON.stringify(state);
  const again = await previewProductImport(businessId, input);
  await assert.rejects(confirmProductImport(businessId, input, again.mapping, again.unitMapping, again.digest, { finance: true, authUserId: "auth" }), error => error.statusCode === 409);
  assert.equal(JSON.stringify(state), before);
});

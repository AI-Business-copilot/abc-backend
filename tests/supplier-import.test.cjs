const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const ExcelJS = require("exceljs");
const { Prisma } = require("@prisma/client");
const { randomUUID } = require("node:crypto");
const businessId = "11111111-1111-4111-8111-111111111111";
const supplierId = "22222222-2222-4222-8222-222222222222";
let supplier; let variants; let templates; let writes; let calls; let catalogError; let sellingPriceError;
const db = {
  supplier: { findFirst: async args => { calls.push("supplier.read"); assert.deepEqual(args.where, { businessId, id: supplierId }); return supplier; } },
  productVariant: {
    findMany: async args => {
      calls.push("variants.read");
      assert.equal(args.where.businessId, businessId);
      return variants.filter(row => args.where.sku.in.includes(row.sku))
        .map(row => ({ ...row, basePrice: new Prisma.Decimal(row.basePrice ?? 0) }));
    },
    createManyAndReturn: async args => {
      calls.push("variants.write"); writes.push(["variants", args]);
      const rows = args.data.map(data => ({ ...data, basePrice: typeof data.basePrice === "string" ? new Prisma.Decimal(data.basePrice) : data.basePrice, id: randomUUID(), isActive: true,
        template: templates.find(row => row.id === data.templateId), supplierProducts: [] }));
      variants.push(...rows);
      return rows.map(({ id, sku }) => ({ id, sku })).reverse();
    },
  },
  productTemplate: {
    findMany: async args => { calls.push("templates.read"); assert.equal(args.where.businessId, businessId); return templates.filter(row => args.where.name.in.includes(row.name)); },
    createManyAndReturn: async args => {
      calls.push("templates.write"); writes.push(["templates", args]);
      const rows = args.data.map(data => ({ ...data, id: randomUUID(), isActive: true, hasLotTracking: false }));
      assert.equal(new Set([...templates, ...rows].map(row => row.name)).size, templates.length + rows.length);
      templates.push(...rows);
      return [...rows].reverse();
    },
  },
  $queryRaw: async (strings, ...parameters) => {
    const query = strings.join('?');
    if (query.includes('FOR UPDATE')) {
      calls.push('variants.lock');
      assert.match(query, /FROM product_variants WHERE business_id = \?::uuid AND id = \?::uuid FOR UPDATE/);
      assert.equal(parameters[0], businessId);
      const variant = variants.find(row => row.id === parameters[1]);
      assert.ok(variant, 'Only existing SKUs in this tenant may be locked');
      return [{ id: variant.id }];
    }
    if (query.includes('to_regclass')) {
      calls.push('priceSchema.read');
      return [{ ready: true }];
    }
    assert.match(query, /FROM (product|business)_selling_price_policies/);
    assert.equal(parameters[0], businessId);
    calls.push('pricePolicies.read');
    // Existing import fixtures exercise the default behavior with no saved policies.
    return [];
  },
  $executeRaw: async (strings, ...parameters) => {
    if (strings.join("?").includes("UPDATE product_variants")) {
      calls.push("sellingPrices.write");
      assert.equal(parameters[1], businessId);
      const data = JSON.parse(parameters[0]);
      writes.push(["sellingPrices", { businessId: parameters[1], data, query: strings.join("?") }]);
      if (sellingPriceError) throw sellingPriceError;
      for (const line of data) {
        const variant = variants.find(row => row.id === line.variantId);
        assert.ok(variant);
        variant.basePrice = new Prisma.Decimal(line.price);
      }
      return data.length;
    }
    calls.push("catalog.write");
    assert.equal(parameters[0], businessId); assert.equal(parameters[1], supplierId);
    const data = JSON.parse(parameters[2]);
    writes.push(["catalog", { businessId: parameters[0], supplierId: parameters[1], data, query: strings.join("?") }]);
    if (catalogError) {
      const error = catalogError;
      if (error.code === "P2034") catalogError = undefined;
      throw error;
    }
    for (const line of data) {
      const variant = variants.find(row => row.id === line.variantId);
      assert.ok(variant, "Each catalog line must reference its matching SKU, even when RETURNING order changes");
      variant.supplierProducts = [{ ...variant.supplierProducts[0], supplyPrice: new Prisma.Decimal(line.price), purchaseUnit: line.purchaseUnit, unitsPerPurchase: line.unitsPerPurchase,
        purchasePrice: line.purchasePrice == null ? null : new Prisma.Decimal(line.purchasePrice), updatedAt: new Date() }];
    }
    return data.length;
  },
  $transaction: async (operation, options) => {
    assert.equal(options.isolationLevel, "Serializable");
    const oldTemplates = [...templates];
    const oldVariants = variants.map(row => ({ ...row, supplierProducts: [...row.supplierProducts] }));
    try { return await operation(db); }
    catch (error) { templates = oldTemplates; variants = oldVariants; throw error; }
  },
};
const dbPath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { prisma: db } };
const { parseSupplierFile } = require("../src/modules/purchases/supplier-import.parser.ts");
const { previewSupplierImport, confirmSupplierImport } = require("../src/modules/purchases/supplier-import.service.ts");
const csv = (value) => ({ originalname: "supplier.csv", buffer: Buffer.from(value) });
const file = () => csv("SKU,Tên sản phẩm,Giá chào,Đơn vị tính\n0001,Sữa,12500,Hộp");
beforeEach(() => { supplier = { isActive: true }; variants = []; templates = []; writes = []; calls = []; catalogError = undefined; sellingPriceError = undefined; });

test("CSV preserves leading-zero SKU and detects Vietnamese columns", async () => {
  const result = await parseSupplierFile(file());
  assert.deepEqual(result.mapping, { sku: 1, name: 2, price: 3, unit: 4 });
  assert.equal(result.items[0].sku, "0001"); assert.equal(result.items[0].price, "12500.00");
  assert.equal(result.items[0].unit, "Hộp"); assert.equal(result.items[0].error, undefined);
});

test("retail price column is optional, preserves zero and validates exact money", async () => {
  const batch = csv("SKU,Tên sản phẩm,Giá chào,Giá bán đề xuất của NCC\nA,Sữa,10,25.50\nB,Trà,20,0\nC,Nước,30,");
  const parsed = await parseSupplierFile(batch);
  assert.equal(parsed.mapping.suggestedRetailPrice, 4);
  assert.deepEqual(parsed.items.map(line => line.suggestedRetailPrice), ["25.50", "0.00", ""]);
  assert.ok(parsed.items.every(line => !line.error));
  for (const value of ["-1", "1.001", "10000000000", "1e3", "abc"]) {
    const invalid = await previewSupplierImport(businessId, supplierId, csv(`SKU,Name,Price,suggestedRetailPrice\nA,Milk,10,${value}`));
    assert.equal(invalid.valid, false);
    assert.match(invalid.items[0].error, /Giá bán đề xuất của NCC/);
  }
  const custom = await parseSupplierFile(csv("A;B;C;D\n001;Milk;10;15"), { sku: 1, name: 2, price: 3, suggestedRetailPrice: 4 });
  assert.equal(custom.items[0].suggestedRetailPrice, "15.00");
  assert.equal(writes.length, 0);
});

test("XLSX retail prices use one product even when the purchase quote is per package", async () => {
  const book = new ExcelJS.Workbook(); const sheet = book.addWorksheet("Nhap du lieu");
  sheet.addRow(["SKU nội bộ", "Tên sản phẩm", "Giá chào", "Mã hàng NCC", "Đơn vị tính", "Số sản phẩm mỗi lô", "Đơn vị mua", "Giá bán đề xuất của NCC"]);
  sheet.addRow(["001", "Milk", 100, "NCC-1", "Chai", 7, "Thùng", 25.5]);
  const batch = { originalname: "products.xlsx", buffer: Buffer.from(await book.xlsx.writeBuffer()) };
  const preview = await previewSupplierImport(businessId, supplierId, batch, undefined, "purchase");
  assert.equal(preview.valid, true);
  assert.equal(preview.mapping.suggestedRetailPrice, 8);
  assert.equal(preview.items[0].basePrice, "14.29");
  assert.equal(preview.items[0].suggestedRetailPrice, "25.50");
  await confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest, "purchase");
  assert.equal(variants[0].basePrice.toFixed(2), "25.50");
  assert.equal(variants[0].supplierProducts[0].purchasePrice.toFixed(2), "100.00");
  sheet.getCell('H2').value = { formula: '10+15', result: 25 };
  const bad = await parseSupplierFile({ originalname: "formula.xlsx", buffer: Buffer.from(await book.xlsx.writeBuffer()) });
  assert.match(bad.items[0].error, /công thức/);
});

test("mixed imports apply suggested selling prices to new and existing SKUs and preserve blank prices", async () => {
  variants = [
    { id: randomUUID(), sku: "LINK", basePrice: new Prisma.Decimal("7.50"), costPrice: 3, isActive: true, template: { name: "Original name", isActive: true }, supplierProducts: [] },
    { id: randomUUID(), sku: "KEEP", basePrice: new Prisma.Decimal("99.99"), isActive: true, template: { name: "Keep", isActive: true }, supplierProducts: [] },
    { id: randomUUID(), sku: "ZERO", basePrice: new Prisma.Decimal("12"), isActive: true, template: { name: "Zero", isActive: true }, supplierProducts: [] },
  ];
  const batch = csv("SKU,Name,Price,Giá bán đề xuất của NCC\nNEW,New,10,20\nLINK,Supplier name,11,22.25\nKEEP,Keep,12,\nZERO,Zero,13,0\nEMPTY,No recommendation,14,");
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  assert.equal(writes.length, 0);
  assert.equal(preview.items[1].currentSellingPrice, "7.50");
  assert.equal(preview.items[2].suggestedRetailPrice, null);
  assert.deepEqual(await confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest), { created: 2, linked: 3, updated: 0, total: 5, sellingPricesApplied: 3, sellingPricesPending: 0 });
  assert.equal(variants.find(v => v.sku === "NEW").basePrice.toFixed(2), "20.00");
  assert.equal(variants[0].basePrice.toFixed(2), "22.25");
  assert.equal(variants[0].template.name, "Original name");
  assert.equal(variants[0].costPrice, 3);
  assert.equal(variants[1].basePrice.toFixed(2), "99.99");
  assert.equal(variants[2].basePrice.toFixed(2), "0.00");
  assert.equal(variants.find(v => v.sku === "EMPTY").basePrice, 0);
  const saved = writes.find(([key]) => key === "sellingPrices")[1];
  assert.equal(saved.data.length, 2);
  assert.match(saved.query, /variant\.business_id = \?::uuid AND variant\.id = item\."variantId"/);
  assert.equal(saved.query.includes("22.25"), false);
  const reimport = await previewSupplierImport(businessId, supplierId, batch);
  await confirmSupplierImport(businessId, supplierId, batch, reimport.mapping, reimport.digest);
  assert.equal(variants.length, 5);
  assert.equal(variants.find(v => v.sku === "NEW").basePrice.toFixed(2), "20.00");
});

test("retail prices reject a conflicting inventory unit and infer the saved unit when omitted", async () => {
  variants = [{ id: randomUUID(), sku: "0001", basePrice: new Prisma.Decimal(20), isActive: true,
    template: { name: "Milk", isActive: true, unitOfMeasure: "Chai" }, supplierProducts: [] }];
  const wrongUnit = csv("SKU,Name,Price,Unit,Giá bán đề xuất của NCC\n0001,Milk,10,Thùng,25");
  const invalid = await previewSupplierImport(businessId, supplierId, wrongUnit);
  assert.equal(invalid.valid, false);
  assert.match(invalid.items[0].error, /Đơn vị tồn kho.*Chai/);
  await assert.rejects(confirmSupplierImport(businessId, supplierId, wrongUnit, invalid.mapping, invalid.digest), e => e.statusCode === 400);
  assert.equal(writes.length, 0);
  const batch = csv("SKU,Name,Price,Giá bán đề xuất của NCC\n0001,Milk,10,25");
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  assert.equal(preview.items[0].unit, "Chai");
  await confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest);
  assert.equal(variants[0].basePrice.toFixed(2), "25.00");
});

test("manual price edits invalidate preview and a fresh reimport applies the supplied price again", async () => {
  variants = [{ id: randomUUID(), sku: "0001", basePrice: new Prisma.Decimal(20), isActive: true, template: { name: "Sữa", isActive: true }, supplierProducts: [] }];
  const batch = csv("SKU,Name,Price,Giá bán đề xuất của NCC\n0001,Sữa,10,30");
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  variants[0].basePrice = new Prisma.Decimal(25);
  await assert.rejects(confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest), e => e.statusCode === 409);
  assert.equal(writes.length, 0);
  const fresh = await previewSupplierImport(businessId, supplierId, batch);
  await confirmSupplierImport(businessId, supplierId, batch, fresh.mapping, fresh.digest);
  assert.equal(variants[0].basePrice.toFixed(2), "30.00");
  variants[0].basePrice = new Prisma.Decimal(35);
  const legacy = await previewSupplierImport(businessId, supplierId, file());
  await confirmSupplierImport(businessId, supplierId, file(), legacy.mapping, legacy.digest);
  assert.equal(variants[0].basePrice.toFixed(2), "35.00");
});

test("failure updating selling prices rolls back products, catalog and existing selling prices", async () => {
  variants = [{ id: randomUUID(), sku: "EXIST", basePrice: new Prisma.Decimal(20), isActive: true, template: { name: "Existing", isActive: true }, supplierProducts: [] }];
  const batch = csv("SKU,Name,Price,Giá bán đề xuất của NCC\nNEW,New,10,30\nEXIST,Existing,12,40");
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  sellingPriceError = new Error("Selling price update failed");
  await assert.rejects(confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest), e => e === sellingPriceError);
  assert.equal(templates.length, 0);
  assert.equal(variants.length, 1);
  assert.equal(variants[0].basePrice.toFixed(2), "20.00");
  assert.deepEqual(variants[0].supplierProducts, []);
});

test("500 existing SKU selling prices update in one tenant-scoped statement", async () => {
  variants = Array.from({ length: 500 }, (_, i) => ({ id: randomUUID(), sku: `SKU-${i}`, basePrice: new Prisma.Decimal(1), isActive: true, template: { name: `Product ${i}`, isActive: true }, supplierProducts: [] }));
  const batch = csv("SKU,Name,Price,Giá bán đề xuất của NCC\n" + variants.map((v, i) => `${v.sku},${v.template.name},10,${i + 1}.25`).join("\n"));
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  calls = [];
  await confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest);
  assert.equal(calls.filter(call => call !== 'variants.lock').length, 10);
  assert.equal(calls.filter(call => call === 'variants.lock').length, 500);
  assert.equal(calls.filter(call => call === "sellingPrices.write").length, 1);
  for (let i = 0; i < 500; i++) assert.equal(variants[i].basePrice.toFixed(2), `${i + 1}.25`);
});
test("custom columns, semicolon CSV, invalid mapping, duplicate SKU and invalid prices", async () => {
  const custom = csv("A;B;C\n001;Milk;10.50");
  assert.equal((await parseSupplierFile(custom)).issues.length, 3);
  assert.equal((await parseSupplierFile(custom, { sku: 1, name: 2, price: 3 })).items[0].price, "10.50");
  await assert.rejects(parseSupplierFile(custom, { sku: 1, name: 1, price: 3 }), e => e.statusCode === 400);
  for (const price of ["-1", "1.001", "10000000000", "1e3"]) {
    const parsed = await parseSupplierFile(csv(`SKU,Name,Price\nA,Milk,${price}`));
    assert.ok(parsed.items[0].error);
  }
  const repeated = await parseSupplierFile(csv("SKU,Name,Price\nA,Milk,10\nA,Milk,20"));
  assert.match(repeated.items[1].error, /lặp/);
});
test("XLSX accepts numeric prices and rejects formula cells", async () => {
  const book = new ExcelJS.Workbook(); const sheet = book.addWorksheet("Products");
  sheet.addRow(["SKU", "Name", "Price"]); sheet.addRow(["001", "Milk", 12.5]);
  sheet.addRow(["002", "Tea", { formula: "1+1", result: 2 }]);
  const parsed = await parseSupplierFile({ originalname: "products.xlsx", buffer: Buffer.from(await book.xlsx.writeBuffer()) });
  assert.equal(parsed.items[0].price, "12.50"); assert.match(parsed.items[1].error, /công thức/);
});
test("500-row limit and unsupported files are rejected", async () => {
  await assert.rejects(parseSupplierFile(csv("SKU,Name,Price\n" + Array.from({ length: 501 }, (_, i) => `S${i},Milk,10`).join("\n"))), e => e.statusCode === 400);
  await assert.rejects(parseSupplierFile({ originalname: "bad.xlsx", buffer: Buffer.from("bad") }), e => e.statusCode === 400);
});
test("preview writes nothing; confirmation creates a product and tenant-scoped catalog without stock", async () => {
  const preview = await previewSupplierImport(businessId, supplierId, file());
  assert.equal(preview.valid, true); assert.equal(preview.items[0].action, "create"); assert.equal(writes.length, 0);
  const result = await confirmSupplierImport(businessId, supplierId, file(), preview.mapping, preview.digest);
  assert.deepEqual(result, { created: 1, linked: 0, updated: 0, total: 1, sellingPricesApplied: 0, sellingPricesPending: 0 });
  assert.equal(writes.find(([key]) => key === "variants")[1].data[0].basePrice, 0);
  const catalog = writes.find(([key]) => key === "catalog")[1];
  assert.equal(catalog.businessId, businessId); assert.equal(catalog.supplierId, supplierId);
  assert.equal(catalog.data[0].variantId, variants[0].id);
});
test("existing SKU updates supplier price without changing store price or name", async () => {
  variants = [{ id: "existing", sku: "0001", isActive: true, template: { name: "Internal name", isActive: true }, supplierProducts: [{ supplyPrice: new Prisma.Decimal(10), updatedAt: new Date("2026-01-01") }] }];
  const preview = await previewSupplierImport(businessId, supplierId, file());
  assert.equal(preview.items[0].action, "update"); assert.equal(preview.items[0].currentName, "Internal name");
  const result = await confirmSupplierImport(businessId, supplierId, file(), preview.mapping, preview.digest);
  assert.equal(result.updated, 1); assert.deepEqual(writes.map(([key]) => key), ["catalog"]);
});
test("changed file or catalog, row errors, missing supplier and retired supplier block writes", async () => {
  const preview = await previewSupplierImport(businessId, supplierId, file());
  await assert.rejects(confirmSupplierImport(businessId, supplierId, csv("SKU,Name,Price,Unit\n0001,Milk,99,Hộp"), preview.mapping, preview.digest), e => e.statusCode === 409);
  variants = [{ id: "existing", sku: "0001", isActive: true, template: { name: "Milk", isActive: true }, supplierProducts: [] }];
  await assert.rejects(confirmSupplierImport(businessId, supplierId, file(), preview.mapping, preview.digest), e => e.statusCode === 409);
  const invalid = csv("SKU,Name,Price\nA,Milk,-10"); const bad = await previewSupplierImport(businessId, supplierId, invalid);
  await assert.rejects(confirmSupplierImport(businessId, supplierId, invalid, bad.mapping, bad.digest), e => e.statusCode === 400);
  supplier = null; await assert.rejects(previewSupplierImport(businessId, supplierId, file()), e => e.statusCode === 404);
  supplier = { isActive: false }; await assert.rejects(previewSupplierImport(businessId, supplierId, file()), e => e.statusCode === 409);
  assert.equal(writes.length, 0);
});

for (const count of [50, 500]) test(`${count} new SKUs use a bounded number of database calls and keep prices matched to SKUs`, async () => {
  const batch = csv("SKU,Name,Price\n" + Array.from({ length: count }, (_, i) => `SKU-${i},Product ${i},${i + 1}.25`).join("\n"));
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  calls = [];
  const result = await confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest);
  assert.deepEqual(result, { created: count, linked: 0, updated: 0, total: count, sellingPricesApplied: 0, sellingPricesPending: 0 });
  assert.equal(calls.length, 7, "Service database operations must not grow per imported row");
  assert.equal(templates.length, count); assert.equal(variants.length, count);
  for (let i = 0; i < count; i++) {
    const variant = variants.find(row => row.sku === `SKU-${i}`);
    assert.equal(variant.template.name, `Product ${i}`);
    assert.equal(variant.supplierProducts[0].supplyPrice.toFixed(2), `${i + 1}.25`);
    assert.equal(variant.basePrice, 0); assert.equal(variant.costPrice, 0);
    assert.equal(variant.businessId, businessId);
  }
  const catalog = writes.find(([key]) => key === "catalog")[1];
  assert.match(catalog.query, /ON CONFLICT \(business_id, supplier_id, variant_id\)/);
  assert.equal(catalog.query.includes("Product 0"), false, "Untrusted text belongs in bound parameters");
});

test("new SKUs share one template per name and reuse compatible existing templates", async () => {
  const existingTemplate = { id: randomUUID(), businessId, name: "Existing product", unitOfMeasure: "Cái", isActive: true, hasLotTracking: false };
  templates = [existingTemplate];
  const batch = csv("SKU,Name,Price\nA,New product,10\nB,New product,20\nC,Existing product,30");
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  await confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest);
  assert.equal(templates.length, 2);
  assert.equal(variants[0].templateId, variants[1].templateId);
  assert.equal(variants[2].templateId, existingTemplate.id);
  assert.equal(writes.find(([key]) => key === "templates")[1].data.length, 1);
});

test("mixed imports count creates, links and updates correctly; reimports create no duplicates", async () => {
  variants = [
    { id: randomUUID(), sku: "LINK", isActive: true, template: { name: "Original linked name", isActive: true }, supplierProducts: [] },
    { id: randomUUID(), sku: "UPDATE", isActive: true, template: { name: "Original updated name", isActive: true },
      supplierProducts: [{ supplyPrice: new Prisma.Decimal(10), updatedAt: new Date("2026-01-01"), note: "Keep note", minOrderQty: 12 }] },
  ];
  const batch = csv("SKU,Name,Price,Ma hang NCC\nNEW,New product,10.10,N-1\nLINK,Supplier linked name,20.20,L-1\nUPDATE,Supplier updated name,30.30,U-1");
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  assert.deepEqual(await confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest), { created: 1, linked: 1, updated: 1, total: 3, sellingPricesApplied: 0, sellingPricesPending: 0 });
  assert.equal(variants[0].template.name, "Original linked name");
  assert.equal(variants[1].supplierProducts[0].note, "Keep note");
  assert.equal(variants[1].supplierProducts[0].minOrderQty, 12);
  const second = await previewSupplierImport(businessId, supplierId, batch);
  calls = []; writes = [];
  assert.deepEqual(await confirmSupplierImport(businessId, supplierId, batch, second.mapping, second.digest), { created: 0, linked: 0, updated: 3, total: 3, sellingPricesApplied: 0, sellingPricesPending: 0 });
  assert.equal(variants.length, 3); assert.equal(templates.length, 1);
  assert.deepEqual(writes.map(([key]) => key), ["catalog"]);
  assert.equal(calls.filter(call => call !== 'variants.lock').length, 9);
  assert.equal(calls.filter(call => call === 'variants.lock').length, 3);
});

test("catalog failure rolls back newly created templates and variants", async () => {
  const preview = await previewSupplierImport(businessId, supplierId, file());
  catalogError = new Error("Catalog write failed");
  await assert.rejects(confirmSupplierImport(businessId, supplierId, file(), preview.mapping, preview.digest), error => error === catalogError);
  assert.equal(templates.length, 0); assert.equal(variants.length, 0);
});

test("serialization conflicts retry the whole batch without leaving duplicate products", async () => {
  const preview = await previewSupplierImport(businessId, supplierId, file());
  catalogError = Object.assign(new Error("Serialization conflict"), { code: "P2034" });
  assert.deepEqual(await confirmSupplierImport(businessId, supplierId, file(), preview.mapping, preview.digest), { created: 1, linked: 0, updated: 0, total: 1, sellingPricesApplied: 0, sellingPricesPending: 0 });
  assert.equal(templates.length, 1); assert.equal(variants.length, 1);
  assert.equal(calls.filter(call => call === "catalog.write").length, 2);
});

test("incompatible or changed templates prevent the entire batch from being written", async () => {
  for (const change of [{ isActive: false }, { hasLotTracking: true }, { unitOfMeasure: "Chai" }]) {
    templates = [{ id: randomUUID(), businessId, name: "Sữa", unitOfMeasure: "Hộp", isActive: true, hasLotTracking: false, ...change }];
    const bad = await previewSupplierImport(businessId, supplierId, file());
    assert.equal(bad.valid, false);
    await assert.rejects(confirmSupplierImport(businessId, supplierId, file(), bad.mapping, bad.digest), error => error.statusCode === 400);
  }
  templates = [];
  const preview = await previewSupplierImport(businessId, supplierId, file());
  templates = [{ id: randomUUID(), businessId, name: "Sữa", unitOfMeasure: "Chai", isActive: true, hasLotTracking: false }];
  await assert.rejects(confirmSupplierImport(businessId, supplierId, file(), preview.mapping, preview.digest), error => error.statusCode === 409);
  assert.equal(writes.length, 0);
});

test("CSV packaging imports the whole-package quote and its rounded base price", async () => {
  const batch = csv("SKU,Tên sản phẩm,Giá chào,Đơn vị tính,Đơn vị mua,Số sản phẩm mỗi đơn vị mua\nPACK,Sữa,100,Hộp,Thùng,7");
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  assert.equal(preview.valid, true);
  assert.equal(preview.mapping.purchaseUnit, 5);
  assert.equal(preview.mapping.unitsPerPurchase, 6);
  assert.equal(preview.items[0].basePrice, "14.29");
  assert.equal(preview.items[0].purchasePrice, "100.00");
  await confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest);
  const line = writes.find(([key]) => key === "catalog")[1].data[0];
  assert.equal(line.purchaseUnit, "Thùng");
  assert.equal(line.unitsPerPurchase, 7);
  assert.equal(line.price, "14.29");
  assert.equal(line.purchasePrice, "100.00");
});

test("XLSX detects packaging columns and accepts numeric conversion factors", async () => {
  const book = new ExcelJS.Workbook(); const sheet = book.addWorksheet("Products");
  sheet.addRow(["SKU", "Name", "Price", "Unit", "purchaseUnit", "unitsPerPurchase"]);
  sheet.addRow(["PACK", "Milk", 1500000, "Chai", "Thùng", 12]);
  const batch = { originalname: "pack.xlsx", buffer: Buffer.from(await book.xlsx.writeBuffer()) };
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  assert.equal(preview.valid, true);
  assert.equal(preview.items[0].basePrice, "125000.00");
});

test("missing, fractional, zero and overflowing packaging block the whole import", async () => {
  for (const [unit, factor] of [["Thùng", ""], ["", "12"], ["Thùng", "1.5"], ["Thùng", "0"], ["Thùng", "2147483648"]]) {
    const batch = csv(`SKU,Name,Price,purchaseUnit,unitsPerPurchase\nPACK,Milk,100,${unit},${factor}`);
    const preview = await previewSupplierImport(businessId, supplierId, batch);
    assert.equal(preview.valid, false);
    assert.ok(preview.items[0].error);
    await assert.rejects(confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest), error => error.statusCode === 400);
  }
  assert.equal(writes.length, 0);
});

test("legacy files retain packaging, explicit blank columns clear it, and changed packaging invalidates preview", async () => {
  const catalog = { supplyPrice: new Prisma.Decimal(10), purchaseUnit: "Thùng", unitsPerPurchase: 12, purchasePrice: new Prisma.Decimal(120), updatedAt: new Date("2026-01-01") };
  variants = [{ id: "existing", sku: "0001", isActive: true, template: { name: "Sữa", isActive: true }, supplierProducts: [catalog] }];
  const preview = await previewSupplierImport(businessId, supplierId, file());
  assert.equal(preview.items[0].purchasePrice, "150000.00");
  catalog.unitsPerPurchase = 24;
  await assert.rejects(confirmSupplierImport(businessId, supplierId, file(), preview.mapping, preview.digest), error => error.statusCode === 409);
  catalog.unitsPerPurchase = 12;
  await confirmSupplierImport(businessId, supplierId, file(), preview.mapping, preview.digest);
  assert.equal(variants[0].supplierProducts[0].unitsPerPurchase, 12);
  const loose = csv("SKU,Name,Price,purchaseUnit,unitsPerPurchase\n0001,Sữa,12500,,");
  const next = await previewSupplierImport(businessId, supplierId, loose);
  assert.equal(next.items[0].purchaseUnit, null);
  await confirmSupplierImport(businessId, supplierId, loose, next.mapping, next.digest);
  assert.equal(variants[0].supplierProducts[0].unitsPerPurchase, null);
});

test("packaging uses the existing SKU's base unit and rejects a conflicting unit", async () => {
  variants = [{ id: "existing", sku: "PACK", isActive: true, template: { name: "Milk", isActive: true, unitOfMeasure: "Chai" }, supplierProducts: [] }];
  const batch = csv("SKU,Name,Price,purchaseUnit,unitsPerPurchase\nPACK,Milk,120,Thùng,12");
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  assert.equal(preview.valid, true);
  assert.equal(preview.items[0].unit, "Chai");
  const bad = await previewSupplierImport(businessId, supplierId, csv("SKU,Name,Price,Unit,purchaseUnit,unitsPerPurchase\nPACK,Milk,120,Hộp,Thùng,12"));
  assert.equal(bad.valid, false);
  assert.match(bad.items[0].error, /Chai/);
  const incomplete = await previewSupplierImport(businessId, supplierId, csv("SKU,Name,Price,purchaseUnit\nPACK,Milk,120,"));
  assert.equal(incomplete.valid, false);
  assert.ok(incomplete.issues.length);
});

test("legacy SKUs missing their product template produce an import error without writes", async () => {
  variants = [{ id: "existing", sku: "0001", isActive: true, template: null, supplierProducts: [] }];
  const preview = await previewSupplierImport(businessId, supplierId, file());
  assert.equal(preview.valid, false);
  assert.match(preview.items[0].error, /hồ sơ/);
  assert.equal(writes.length, 0);
});

test("a single lot-size column keeps per-product prices and defaults the shipment name", async () => {
  const batch = csv("SKU,Name,Price,Unit,Số sản phẩm mỗi lô\nPACK,Dầu tẩy trang,135000,Chai,20");
  const preview = await previewSupplierImport(businessId, supplierId, batch);
  assert.equal(preview.valid, true);
  assert.equal(preview.priceBasis, "base");
  assert.equal(preview.items[0].purchaseUnit, "Lô");
  assert.equal(preview.items[0].unitsPerPurchase, 20);
  assert.equal(preview.items[0].basePrice, "135000.00");
  assert.equal(preview.items[0].purchasePrice, "2700000.00");
  await confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest, preview.priceBasis);
  assert.equal(writes.find(([key]) => key === "catalog")[1].data[0].purchasePrice, "2700000.00");
});

test("file price basis is explicit and part of the checked preview", async () => {
  const batch = csv("SKU,Name,Price,Unit,purchaseUnit,unitsPerPurchase\nPACK,Milk,135000,Chai,Thùng,20");
  const preview = await previewSupplierImport(businessId, supplierId, batch, undefined, "base");
  assert.equal(preview.items[0].purchasePrice, "2700000.00");
  await assert.rejects(confirmSupplierImport(businessId, supplierId, batch, preview.mapping, preview.digest, "purchase"), error => error.statusCode === 409);
  assert.equal(writes.length, 0);
  await assert.rejects(previewSupplierImport(businessId, supplierId, batch, undefined, "average"), error => error.statusCode === 400);
});

test("a package-price file without a lot-size column requires an existing saved packaging", async () => {
  const batch = csv("SKU,Name,Price\nPACK,Milk,2700000");
  const missing = await previewSupplierImport(businessId, supplierId, batch, undefined, "purchase");
  assert.equal(missing.valid, false);
  variants = [{ id: "existing", sku: "PACK", isActive: true, template: { name: "Milk", isActive: true, unitOfMeasure: "Chai" },
    supplierProducts: [{ supplyPrice: new Prisma.Decimal(135000), purchaseUnit: "Lô", unitsPerPurchase: 20, purchasePrice: new Prisma.Decimal(2700000), updatedAt: new Date() }] }];
  const preview = await previewSupplierImport(businessId, supplierId, batch, undefined, "purchase");
  assert.equal(preview.valid, true);
  assert.equal(preview.items[0].basePrice, "135000.00");
});

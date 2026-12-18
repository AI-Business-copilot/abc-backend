import { randomUUID } from "node:crypto";
import { assertOpeningStockAllowed, lockCostVariants, postInventoryCost } from "../../inventory/inventory-cost";
import { actor } from "../../purchases/purchases-transaction";
import { createHash } from "node:crypto";

import { Prisma, StockTransactionType } from "@prisma/client";

import { HttpError } from "../../../shared/http/http-error";
import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import { atomic } from "../../purchases/purchases-transaction";
import { generateUnitBarcode } from "./unit-code";
import { ProductUnitsService } from "./product-units.service";
import {
  parseProductWorkbook,
  type ProductImportLine,
  type ProductWorkbook,
  type UnitImportLine,
} from "./product-excel.parser";

type PlannedItem = ProductImportLine & {
  action: "create" | "update";
  templateAction: "create" | "reuse";
  templateKey: string;
  templateId: string | null;
  templateCode: string;
  categoryId: string | null;
  variantId: string | null;
  baseUnit: string;
};

type PlannedUnit = UnitImportLine & {
  action: "create" | "update";
  templateId: string | null;
  templateKey: string;
  variantId: string;
  unitId: string | null;
  variantUnitId: string | null;
};

const unitsService = new ProductUnitsService();

const normalize = (value: string) =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .trim();

const money = (value: string) => new Prisma.Decimal(value);

async function nextTemplateCodes(tx: Prisma.TransactionClient, businessId: string, count: number) {
  const prefix = `TMP-${new Date().getFullYear()}-`;
  const last = await tx.productTemplate.findFirst({
    where: { businessId, code: { startsWith: prefix } },
    orderBy: { code: "desc" },
    select: { code: true },
  });
  const start = last?.code ? Number(last.code.slice(prefix.length)) : 0;
  const base = Number.isFinite(start) ? start : 0;
  return Array.from({ length: count }, (_, index) => `${prefix}${String(base + index + 1).padStart(4, "0")}`);
}

/**
 * Doc file va dung ke hoach nhap. Khong ghi du lieu nao o buoc nay — nho vay nguoi dung
 * xem truoc duoc tung dong tao moi / cap nhat truoc khi bam xac nhan.
 */
async function plan(tx: Prisma.TransactionClient, businessId: string, parsed: ProductWorkbook) {
  const issues = [...parsed.issues];

  const templates = await tx.productTemplate.findMany({
    where: { businessId },
    select: { id: true, name: true, code: true, unitOfMeasure: true, hasLotTracking: true, categoryId: true },
  });
  const templatesByCode = new Map<string, (typeof templates)[number]>();
  const templatesByName = new Map<string, (typeof templates)[number]>();
  const usedCodes = new Set<string>();
  for (const template of templates) {
    if (template.code) {
      templatesByCode.set(template.code.trim().toLowerCase(), template);
      usedCodes.add(template.code.trim().toUpperCase());
    }
    templatesByName.set(normalize(template.name), template);
  }

  const categories = await tx.category.findMany({ where: { businessId }, select: { id: true, name: true } });
  const categoriesByName = new Map(categories.map((category) => [normalize(category.name), category]));

  const skus = parsed.items.map((item) => item.sku);
  const variants = await tx.productVariant.findMany({
    where: { businessId, sku: { in: [...new Set([...skus, ...skus.map((sku) => sku.toLowerCase())])] } },
    select: {
      id: true,
      sku: true,
      barcode: true,
      templateId: true,
      basePrice: true,
      costPrice: true,
      safetyStockQty: true,
      isActive: true,
      template: {
        select: { id: true, name: true, code: true, unitOfMeasure: true, hasLotTracking: true, categoryId: true },
      },
    },
  });
  const variantsBySku = new Map(variants.map((variant) => [variant.sku.toLowerCase(), variant]));

  // Doc truoc moi ma vach dang dung de bao trung ngay trong man hinh xem truoc.
  const barcodes = [
    ...parsed.items.map((item) => item.barcode),
    ...parsed.units.map((unit) => unit.barcode),
  ].filter(Boolean);
  const barcodeOwners = new Map<string, string>();
  if (barcodes.length) {
    const [variantHits, unitHits, lotHits] = await Promise.all([
      tx.productVariant.findMany({
        where: { businessId, barcode: { in: barcodes } },
        select: { id: true, barcode: true, sku: true },
      }),
      tx.productVariantUnit.findMany({
        where: { businessId, barcode: { in: barcodes } },
        select: { id: true, barcode: true, variantId: true },
      }),
      tx.productLotItem.findMany({
        where: { businessId, barcode: { in: barcodes } },
        select: { id: true, barcode: true },
      }),
    ]);
    for (const hit of variantHits) barcodeOwners.set(hit.barcode!, `variant:${hit.id}`);
    for (const hit of unitHits) barcodeOwners.set(hit.barcode!, `unit:${hit.id}:${hit.variantId}`);
    for (const hit of lotHits) barcodeOwners.set(hit.barcode!, `lot:${hit.id}`);
  }

  const newGroups = new Map<
    string,
    { name: string; baseUnit: string; categoryId: string | null; hasLotTracking: boolean; code: string; row: number }
  >();
  const fileBarcodes = new Map<string, number>();

  const items: PlannedItem[] = parsed.items.map((item) => {
    const planned: PlannedItem = {
      ...item,
      action: "create",
      templateAction: "create",
      templateKey: normalize(item.productName || item.templateCode),
      templateId: null,
      templateCode: item.templateCode,
      categoryId: null,
      variantId: null,
      baseUnit: item.baseUnit || "Cái",
    };
    if (item.error) return planned;

    try {
      if (item.barcode) {
        if (fileBarcodes.has(item.barcode)) {
          throw new Error(`Mã vạch "${item.barcode}" trùng với dòng ${fileBarcodes.get(item.barcode)} trong file.`);
        }
        fileBarcodes.set(item.barcode, item.row);
      }

      const existing = variantsBySku.get(item.sku.toLowerCase());
      if (existing) {
        planned.action = "update";
        planned.templateAction = "reuse";
        planned.variantId = existing.id;
        planned.templateId = existing.template.id;
        planned.templateKey = normalize(existing.template.name);
        planned.templateCode = existing.template.code || item.templateCode;
        planned.baseUnit = existing.template.unitOfMeasure || "Cái";
        planned.categoryId = existing.template.categoryId;
        planned.hasLotTracking = Boolean(existing.template.hasLotTracking);
        if (item.productName && normalize(item.productName) !== normalize(existing.template.name)) {
          throw new Error(`SKU "${item.sku}" đang thuộc sản phẩm "${existing.template.name}", không khớp tên trong file.`);
        }
        if (item.templateCode && existing.template.code && item.templateCode !== existing.template.code.toUpperCase()) {
          throw new Error(`SKU "${item.sku}" đang thuộc mã sản phẩm "${existing.template.code}".`);
        }
        if (item.baseUnit && normalize(item.baseUnit) !== normalize(planned.baseUnit)) {
          throw new Error(`Đơn vị cơ bản của SKU "${item.sku}" là "${planned.baseUnit}", không khớp file.`);
        }
        if (item.barcode) {
          const owner = barcodeOwners.get(item.barcode);
          if (owner && owner !== `variant:${existing.id}`) {
            throw new Error(`Mã vạch "${item.barcode}" đã được dùng cho hàng hóa khác.`);
          }
        }
        return planned;
      }

      const byCode = item.templateCode ? templatesByCode.get(item.templateCode.toLowerCase()) : undefined;
      const byName = item.productName ? templatesByName.get(normalize(item.productName)) : undefined;
      const template = byCode ?? byName;
      if (template) {
        planned.templateAction = "reuse";
        planned.templateId = template.id;
        planned.templateKey = normalize(template.name);
        planned.templateCode = template.code || item.templateCode;
        planned.baseUnit = template.unitOfMeasure || "Cái";
        planned.categoryId = template.categoryId;
        planned.hasLotTracking = Boolean(template.hasLotTracking);
        if (item.productName && normalize(item.productName) !== normalize(template.name)) {
          throw new Error(`Mã sản phẩm "${item.templateCode}" đã thuộc sản phẩm "${template.name}", không khớp tên trong file.`);
        }
        if (item.baseUnit && normalize(item.baseUnit) !== normalize(planned.baseUnit)) {
          throw new Error(`Đơn vị cơ bản của sản phẩm "${template.name}" là "${planned.baseUnit}", không khớp file.`);
        }
      } else {
        if (!item.productName) {
          throw new Error(`Chưa có sản phẩm với mã "${item.templateCode}". Cần nhập tên sản phẩm để tạo mới.`);
        }
        const category = item.category ? categoriesByName.get(normalize(item.category)) : undefined;
        if (item.category && !category) {
          throw new Error(`Danh mục "${item.category}" chưa tồn tại. Hãy tạo danh mục trước khi nhập.`);
        }
        const key = normalize(item.productName);
        const group = newGroups.get(key);
        if (group) {
          if (normalize(group.baseUnit) !== normalize(planned.baseUnit)) {
            throw new Error(`Sản phẩm "${item.productName}" có đơn vị cơ bản khác nhau giữa các dòng.`);
          }
          if ((group.categoryId || null) !== (category?.id || null)) {
            throw new Error(`Sản phẩm "${item.productName}" có danh mục khác nhau giữa các dòng.`);
          }
          if (group.hasLotTracking !== item.hasLotTracking) {
            throw new Error(`Sản phẩm "${item.productName}" có thiết lập theo dõi lô khác nhau giữa các dòng.`);
          }
          planned.templateCode = group.code;
        } else {
          const code = item.templateCode;
          if (code && usedCodes.has(code)) {
            throw new Error(`Mã sản phẩm "${code}" đã tồn tại trong cửa hàng.`);
          }
          if (code) usedCodes.add(code);
          newGroups.set(key, {
            name: item.productName,
            baseUnit: planned.baseUnit,
            categoryId: category?.id || null,
            hasLotTracking: item.hasLotTracking,
            code,
            row: item.row,
          });
          planned.templateCode = code;
        }
        planned.categoryId = category?.id || null;
        planned.hasLotTracking = item.hasLotTracking;
      }

      if (item.barcode) {
        const owner = barcodeOwners.get(item.barcode);
        if (owner) throw new Error(`Mã vạch "${item.barcode}" đã được dùng cho hàng hóa khác.`);
      }
    } catch (error) {
      planned.error = error instanceof Error ? error.message : "Dữ liệu không hợp lệ.";
    }
    return planned;
  });

  // Don vi quy doi: can biet bien the (cu hay moi) va mau san pham de gan don vi lon.
  const plannedBySku = new Map(items.filter((item) => item.sku).map((item) => [item.sku.toLowerCase(), item]));
  const templateIds = [...new Set(items.map((item) => item.templateId).filter(Boolean))] as string[];
  const existingUnits = templateIds.length
    ? await tx.productUnit.findMany({
        where: { businessId, templateId: { in: templateIds } },
        select: {
          id: true,
          templateId: true,
          name: true,
          factor: true,
          variantUnits: { select: { id: true, variantId: true, barcode: true } },
        },
      })
    : [];
  const unitKey = (templateId: string, name: string) => `${templateId}|${normalize(name)}`;
  const unitsByKey = new Map(existingUnits.map((unit) => [unitKey(unit.templateId, unit.name), unit]));

  const units: PlannedUnit[] = parsed.units.map((unit) => {
    const planned: PlannedUnit = {
      ...unit,
      action: "create",
      templateId: null,
      templateKey: "",
      variantId: "",
      unitId: null,
      variantUnitId: null,
    };
    if (unit.error) return planned;

    try {
      const variant = plannedBySku.get(unit.sku.toLowerCase());
      if (!variant) throw new Error(`SKU "${unit.sku}" không có trong file và chưa tồn tại trong cửa hàng.`);
      if (variant.error) throw new Error(`SKU "${unit.sku}" đang lỗi ở sheet sản phẩm nên chưa thể gán đơn vị.`);
      planned.templateId = variant.templateId;
      planned.templateKey = variant.templateKey;
      planned.variantId = variant.variantId || `sku:${unit.sku.toLowerCase()}`;
      if (normalize(unit.unitName) === normalize(variant.baseUnit)) {
        throw new Error(`Đơn vị "${unit.unitName}" trùng đơn vị cơ bản. Quy đổi phải từ 2 đơn vị cơ bản trở lên.`);
      }

      // Tim dong don vi hien co cua dung bien the nay (neu bien the da ton tai).
      if (variant.templateId) {
        const existingUnit = unitsByKey.get(unitKey(variant.templateId, unit.unitName));
        if (existingUnit) {
          planned.unitId = existingUnit.id;
          if (existingUnit.factor !== unit.factor) planned.action = "update";
          const row = existingUnit.variantUnits.find((item) => item.variantId === variant.variantId);
          if (row) {
            planned.variantUnitId = row.id;
            planned.action = "update";
          }
        }
      }

      if (unit.barcode) {
        if (fileBarcodes.has(unit.barcode)) {
          throw new Error(`Mã vạch "${unit.barcode}" trùng với dòng ${fileBarcodes.get(unit.barcode)} trong file.`);
        }
        fileBarcodes.set(unit.barcode, unit.row);
        const owner = barcodeOwners.get(unit.barcode);
        if (owner) {
          if (owner.startsWith("lot:")) {
            throw new Error(`Mã vạch "${unit.barcode}" đã được dùng cho lô hàng khác.`);
          }
          if (owner.startsWith("variant:")) {
            if (!variant.variantId || owner !== `variant:${variant.variantId}`) {
              throw new Error(`Mã vạch "${unit.barcode}" đã được dùng cho hàng hóa khác.`);
            }
          }
          if (owner.startsWith("unit:")) {
            const [, ownerRowId] = owner.split(":");
            if (!planned.variantUnitId || ownerRowId !== planned.variantUnitId) {
              throw new Error(`Mã vạch "${unit.barcode}" đã được dùng cho đơn vị khác.`);
            }
          }
        }
      }
    } catch (error) {
      planned.error = error instanceof Error ? error.message : "Dữ liệu không hợp lệ.";
    }
    return planned;
  });

  const valid =
    issues.length === 0 &&
    (items.length > 0 || units.length > 0) &&
    items.every((item) => !item.error) &&
    units.every((unit) => !unit.error);

  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        businessId,
        productMapping: parsed.mapping,
        unitMapping: parsed.unitMapping,
        items,
        units,
        issues,
      }),
    )
    .digest("hex");

  const summary = {
    products: items.length,
    createProducts: items.filter((item) => item.action === "create").length,
    updateProducts: items.filter((item) => item.action === "update").length,
    newTemplates: new Set(items.filter((item) => item.templateAction === "create" && !item.error).map((item) => item.templateKey)).size,
    units: units.length,
    createUnits: units.filter((unit) => unit.action === "create").length,
    updateUnits: units.filter((unit) => unit.action === "update").length,
    skipped: parsed.skipped.length,
  };

  return { issues, items, units, digest, valid, summary, skipped: parsed.skipped };
}

export async function previewProductImport(
  businessId: string,
  file: { originalname: string; buffer: Buffer },
  productMapping?: unknown,
  unitMapping?: unknown,
) {
  const parsed = await parseProductWorkbook(file, productMapping, unitMapping);
  return atomic(async (tx) => {
    const planned = await plan(tx, businessId, parsed);
    return {
      headers: parsed.headers,
      mapping: parsed.mapping,
      unitHeaders: parsed.unitHeaders,
      unitMapping: parsed.unitMapping,
      ...planned,
    };
  });
}

async function syncAttributes(
  tx: Prisma.TransactionClient,
  businessId: string,
  variantId: string,
  attributes: { name: string; value: string }[],
) {
  if (attributes.length === 0) return;
  await tx.variantAttributeValue.deleteMany({ where: { variantId } });
  for (const attribute of attributes) {
    let record = await tx.attribute.findFirst({ where: { businessId, name: attribute.name } });
    if (!record) record = await tx.attribute.create({ data: { businessId, name: attribute.name } });
    let value = await tx.attributeValue.findFirst({
      where: { businessId, attributeId: record.id, value: attribute.value },
    });
    if (!value) value = await tx.attributeValue.create({ data: { businessId, attributeId: record.id, value: attribute.value } });
    await tx.variantAttributeValue.upsert({
      where: { variantId_attributeId: { variantId, attributeId: record.id } },
      create: { variantId, attributeId: record.id, attributeValueId: value.id },
      update: { attributeValueId: value.id },
    });
  }
}

export async function confirmProductImport(
  businessId: string,
  file: { originalname: string; buffer: Buffer },
  productMapping: unknown,
  unitMapping: unknown,
  expectedDigest: unknown,
  options: { finance: boolean; authUserId?: string },
) {
  if (typeof expectedDigest !== "string" || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
    throw new HttpError(400, "Hãy xem trước file trước khi nhập.");
  }
  const parsed = await parseProductWorkbook(file, productMapping, unitMapping);

  return atomic(async (tx) => {
    const planned = await plan(tx, businessId, parsed);
    if (planned.digest !== expectedDigest) throw new HttpError(409, "Dữ liệu đã thay đổi. Vui lòng xem trước lại.");
    if (!planned.valid) throw new HttpError(400, "Vui lòng sửa toàn bộ lỗi trong file trước khi nhập.");

    await lockCostVariants(tx, businessId, planned.items.flatMap(item => item.variantId ? [item.variantId] : []));
    const opening = new Map<string, { quantity: number; unitCost: Prisma.Decimal }>();
    const collectOpening = (variantId: string, quantity: number, unitCost: string, provided: boolean, hasLotTracking: boolean) => {
      if (!quantity) return;
      if (!provided) throw new HttpError(400, "Nhập tồn đầu cần có đơn giá tồn đầu rõ ràng (có thể bằng 0 cho hàng miễn phí).");
      if (hasLotTracking) throw new HttpError(400, "SKU quản lý lô cần nạp tồn qua phiếu tồn đầu có mã lô và hạn sử dụng.");
      if (!options.finance) throw new HttpError(403, "Nhập tồn đầu qua Excel cần quyền xem và xác nhận giá vốn.");
      const current = opening.get(variantId);
      opening.set(variantId, { quantity: (current?.quantity ?? 0) + quantity, unitCost: money(unitCost) });
    };
    // 1) Tao cac mau san pham moi, moi mau kem don vi co so.
    const newGroups = new Map<string, { name: string; baseUnit: string; categoryId: string | null; hasLotTracking: boolean; code: string }>();
    for (const item of planned.items) {
      if (item.templateAction !== "create" || item.error) continue;
      if (!newGroups.has(item.templateKey)) {
        newGroups.set(item.templateKey, {
          name: item.productName,
          baseUnit: item.baseUnit,
          categoryId: item.categoryId,
          hasLotTracking: item.hasLotTracking,
          code: item.templateCode,
        });
      }
    }
    const missingCodes = [...newGroups.values()].filter((group) => !group.code).length;
    const generatedCodes = missingCodes ? await nextTemplateCodes(tx, businessId, missingCodes) : [];
    let codeIndex = 0;
    const templateIdByKey = new Map<string, string>();
    for (const [key, group] of newGroups) {
      const code = group.code || generatedCodes[codeIndex++];
      const template = await tx.productTemplate.create({
        data: {
          businessId,
          code,
          name: group.name,
          categoryId: group.categoryId,
          unitOfMeasure: group.baseUnit,
          hasLotTracking: group.hasLotTracking,
          isActive: true,
        },
        select: { id: true },
      });
      await unitsService.ensureBaseUnit(tx, businessId, template.id, group.baseUnit);
      templateIdByKey.set(key, template.id);
    }

    const resolveTemplateId = (item: PlannedItem | PlannedUnit) =>
      item.templateId || (item.templateKey ? templateIdByKey.get(item.templateKey) : undefined) || null;

    // 2) Tao / cap nhat bien the va dong ton kho.
    const variantIdBySku = new Map<string, string>();
    let variantsCreated = 0;
    let variantsUpdated = 0;
    for (const item of planned.items) {
      if (item.error) continue;
      const templateId = resolveTemplateId(item);
      if (!templateId) throw new HttpError(409, "Sản phẩm cha đã thay đổi. Vui lòng xem trước lại.");

      if (item.variantId) {
        await tx.productVariant.update({
          where: { id: item.variantId },
          data: {
            barcode: item.barcode || undefined,
            basePrice: money(item.basePrice),
            safetyStockQty: item.safetyStockQty,
            isActive: item.isActive,
            updatedAt: new Date(),
          },
        });
        await syncAttributes(tx, businessId, item.variantId, item.attributes);
        // Ton kho trong file la tong theo don vi co so; ap dung sau khi cap nhat thuoc tinh.
        collectOpening(item.variantId, item.stockQuantity ?? 0, item.costPrice, item.costPriceProvided, item.hasLotTracking);
        variantIdBySku.set(item.sku.toLowerCase(), item.variantId);
        variantsUpdated++;
        continue;
      }

      const barcode = item.barcode || (await generateUnitBarcode(businessId, tx));
      const variant = await tx.productVariant.create({
        data: {
          businessId,
          templateId,
          sku: item.sku,
          barcode,
          basePrice: money(item.basePrice),
          costPrice: new Prisma.Decimal(0),
          safetyStockQty: item.safetyStockQty,
          isActive: item.isActive,
        },
        select: { id: true },
      });
      await syncAttributes(tx, businessId, variant.id, item.attributes);
      await tx.inventoryBalance.create({
        data: {
          businessId,
          variantId: variant.id,
          lotItemId: null,
          quantityOnHand: 0,
          damagedQuantity: 0,
        },
      });
      await unitsService.ensureVariantUnits(tx, businessId, templateId, [variant.id]);
      collectOpening(variant.id, item.stockQuantity ?? 0, item.costPrice, item.costPriceProvided, item.hasLotTracking);
      variantIdBySku.set(item.sku.toLowerCase(), variant.id);
      variantsCreated++;
    }

    // 3) Gan don vi quy doi (thung/hop) cho tung bien the.
    let unitsCreated = 0;
    let unitsUpdated = 0;
    let openingStockApplied = 0;
    const warnings: string[] = [];
    // SKU da co cot "Ton kho" (tong theo don vi co so) thi cot "Ton ban dau" theo
    // don vi khong duoc cong them, tranh dem hai lan.
    const explicitStockSkus = new Set(
      planned.items
        .filter((item) => item.stockQuantity !== null)
        .map((item) => item.sku.toLowerCase()),
    );
    for (const unit of planned.units) {
      if (unit.error) continue;
      // Dem theo ke hoach da hien trong man hinh xem truoc de so lieu khop nhau.
      if (unit.action === "update") unitsUpdated++;
      else unitsCreated++;
      const templateId = resolveTemplateId(unit);
      const variantId = variantIdBySku.get(unit.sku.toLowerCase()) || unit.variantId;
      if (!templateId || !variantId) throw new HttpError(409, "Đơn vị quy đổi tham chiếu SKU không còn tồn tại. Vui lòng xem trước lại.");

      const last = await tx.productUnit.findFirst({
        where: { businessId, templateId },
        orderBy: { sortOrder: "desc" },
        select: { sortOrder: true },
      });
      const productUnit = await tx.productUnit.upsert({
        where: { templateId_name: { templateId, name: unit.unitName } },
        create: {
          businessId,
          templateId,
          name: unit.unitName,
          factor: unit.factor,
          isBase: false,
          salePrice: unit.salePrice ? money(unit.salePrice) : null,
          sortOrder: (last?.sortOrder ?? 0) + 1,
          isActive: true,
        },
        update: { factor: unit.factor, updatedAt: new Date() },
        select: { id: true },
      });

      const existing = await tx.productVariantUnit.findFirst({
        where: { businessId, variantId, unitId: productUnit.id },
        select: { id: true, barcode: true },
      });
      if (existing) {
        await tx.productVariantUnit.update({
          where: { id: existing.id },
          data: {
            barcode: unit.barcode || existing.barcode || (await generateUnitBarcode(businessId, tx)),
            salePrice: unit.salePrice ? money(unit.salePrice) : undefined,
            isActive: unit.isActive,
            updatedAt: new Date(),
          },
        });
        if (unit.initialQuantity && unit.initialQuantity > 0) {
          warnings.push(
            `Dòng ${unit.row}: đơn vị "${unit.unitName}" của SKU ${unit.sku} đã tồn tại nên "Tồn ban đầu" được bỏ qua. Dùng cột "Tồn kho" để đặt lại tổng tồn.`,
          );
        }
        continue;
      }

      await tx.productVariantUnit.create({
        data: {
          businessId,
          variantId,
          unitId: productUnit.id,
          barcode: unit.barcode || (await generateUnitBarcode(businessId, tx)),
          salePrice: unit.salePrice ? money(unit.salePrice) : null,
          isActive: unit.isActive,
        },
      });

      // "Ton ban dau" theo don vi chi cong khi don vi vua duoc tao va SKU khong dat
      // tong ton tuyet doi o sheet san pham.
      if (unit.initialQuantity && unit.initialQuantity > 0) {
        if (explicitStockSkus.has(unit.sku.toLowerCase())) {
          warnings.push(
            `Dòng ${unit.row}: SKU ${unit.sku} đã có cột "Tồn kho" nên "Tồn ban đầu" của đơn vị "${unit.unitName}" được bỏ qua.`,
          );
        } else {
          const source = planned.items.find(item => item.sku.toLowerCase() === unit.sku.toLowerCase());
          if (!source) throw new HttpError(400, "SKU nhập tồn đầu cần có dòng sản phẩm và đơn giá tồn đầu tương ứng.");
          collectOpening(variantId, unit.initialQuantity * unit.factor, source.costPrice, source.costPriceProvided, source.hasLotTracking);
          openingStockApplied++;
        }
      }
    }

    let openingSheetId: string | null = null;
    if (opening.size) {
      const createdBy = await actor(tx, options.authUserId ?? "");
      await lockCostVariants(tx, businessId, [...opening.keys()]);
      for (const variantId of opening.keys()) {
        await assertOpeningStockAllowed(tx, businessId, variantId);
        if (await tx.inventoryLedger.findFirst({ where: { businessId, variantId }, select: { id: true } })) {
          throw new HttpError(409, "Excel chỉ nạp tồn đầu cho SKU chưa có biến động kho. Hãy để trống cột tồn khi cập nhật danh mục.");
        }
        const balance = await tx.inventoryBalance.aggregate({ where: { businessId, variantId }, _sum: { quantityOnHand: true, damagedQuantity: true, heldQuantity: true } });
        if ((balance._sum.quantityOnHand ?? 0) + (balance._sum.damagedQuantity ?? 0) + (balance._sum.heldQuantity ?? 0)) throw new HttpError(409, "SKU đã có tồn. Hãy dùng chứng từ điều chỉnh thay vì nhập đè từ Excel.");
      }
      openingSheetId = randomUUID();
      await tx.openingStockSheet.create({ data: { id: openingSheetId, businessId, createdBy,
        code: `EXCEL-${openingSheetId.slice(0, 12)}`, note: `Tồn đầu từ Excel: ${file.originalname}`, status: "APPLIED", appliedAt: new Date(),
        openingStockItems: { create: [...opening].map(([variantId, row]) => ({ variantId, quantity: row.quantity, unitCost: row.unitCost })) } } });
      for (const [variantId, row] of [...opening].sort(([a], [b]) => a.localeCompare(b))) {
        const valuation = await postInventoryCost(tx, { businessId, variantId, quantityChanged: row.quantity, valueChanged: row.unitCost.mul(row.quantity),
          referenceDocType: "OPENING_STOCK_SHEET", referenceDocId: openingSheetId, createdBy });
        const balance = await tx.inventoryBalance.findFirst({ where: { businessId, variantId, lotItemId: null } });
        if (balance) await tx.inventoryBalance.update({ where: { id: balance.id }, data: { quantityOnHand: { increment: row.quantity }, updatedAt: new Date() } });
        else await tx.inventoryBalance.create({ data: { businessId, variantId, lotItemId: null, quantityOnHand: row.quantity } });
        await tx.inventoryLedger.create({ data: { businessId, variantId, transactionType: StockTransactionType.OPENING_STOCK,
          quantityChanged: row.quantity, balanceAfter: valuation.quantityAfter, unitCost: row.unitCost, totalCostValue: valuation.valueChanged,
          referenceDocType: "OPENING_STOCK_SHEET", referenceDocId: openingSheetId, createdBy } });
      }
    }
    if (planned.items.some(item => item.variantId)) warnings.push("Giá vốn SKU hiện có được giữ nguyên; cột đơn giá chỉ dùng cho chứng từ tồn đầu.");
    // Bien the mới luôn có sẵn dòng đơn vị do ensureVariantUnits sinh; dòng vừa cập nhật ở trên
    // đã ghi đè đúng barcode/giá/trạng thái của file.

    return {
      openingSheetId,
      templatesCreated: newGroups.size,
      variantsCreated,
      variantsUpdated,
      unitsCreated,
      unitsUpdated,
      openingStockApplied,
      warnings,
      skipped: planned.skipped.length,
      total: planned.items.length + planned.units.length,
    };
  });
}

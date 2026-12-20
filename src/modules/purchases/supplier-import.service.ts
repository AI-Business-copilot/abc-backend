import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";
import { uuid } from "./purchases.query";
import { actor, atomic } from "./purchases-transaction";
import { lockCostVariants } from "../inventory/inventory-cost";
import { sellingPricePolicies, proposeSellingPrice, recordSellingPrice } from "../products/selling-price.service";
import { parseSupplierFile } from "./supplier-import.parser";
import { updateImportedSellingPrices, upsertImportedCatalog } from "./supplier-import-catalog";
import { supplierPricing } from "./supplier-pricing";
import { money } from "./purchases.input";

type File = { originalname: string; buffer: Buffer };
const templateSelect = { id: true, name: true, isActive: true, hasLotTracking: true, unitOfMeasure: true } as const;
async function plan(tx: Prisma.TransactionClient, businessId: string, supplierId: string, parsed: Awaited<ReturnType<typeof parseSupplierFile>>) {
  const supplier = await tx.supplier.findFirst({ where: { businessId, id: supplierId }, select: { isActive: true } });
  if (!supplier) throw new HttpError(404, "Không tìm thấy nhà cung cấp.");
  if (!supplier.isActive) throw new HttpError(409, "Nhà cung cấp đã ngừng hợp tác.");
  const variants = await tx.productVariant.findMany({
    where: { businessId, sku: { in: parsed.items.map(item => item.sku) } },
    select: {
      id: true, sku: true, isActive: true, basePrice: true, updatedAt: true,
      template: { select: { name: true, isActive: true, unitOfMeasure: true } },
      supplierProducts: { where: { businessId, supplierId }, select: { supplyPrice: true, updatedAt: true, purchaseUnit: true, unitsPerPurchase: true, purchasePrice: true } },
    },
  });
  const templates = await tx.productTemplate.findMany({
    where: { businessId, name: { in: [...new Set(parsed.items.map(item => item.name))] } }, select: templateSelect,
  });
  const variantsBySku = new Map(variants.map(variant => [variant.sku, variant]));
  const templatesByName = new Map(templates.map(template => [template.name, template]));
  const newUnits = new Map<string, string>();
  const pricePolicies = await sellingPricePolicies(tx, businessId, variants.map(variant => variant.id));
  const items = parsed.items.map(line => {
    const existing = variantsBySku.get(line.sku);
    const catalog = existing?.supplierProducts[0];
    const template = templatesByName.get(line.name);
    const baseUnit = existing?.template?.unitOfMeasure || line.unit;
    const unitConflict = line.unitProvided && (!!line.unitsPerPurchase || !!line.suggestedRetailPrice) && line.unit.toLocaleLowerCase("vi") !== baseUnit.toLocaleLowerCase("vi");
    const conflict = !existing && ((template && (!template.isActive || template.hasLotTracking || template.unitOfMeasure !== line.unit)) || (newUnits.has(line.name) && newUnits.get(line.name) !== line.unit));
    if (!existing) newUnits.set(line.name, line.unit);
    let pricing: ReturnType<typeof supplierPricing> | undefined;
    let pricingError: string | undefined;
    try {
      if (line.purchaseUnit || line.unitsPerPurchase) {
        if (!/^\d+$/.test(line.unitsPerPurchase || "")) throw new Error("Số sản phẩm mỗi đơn vị mua phải là số nguyên dương.");
        const unitsPerPurchase = Number(line.unitsPerPurchase);
        const purchaseUnit = line.purchaseUnit || (!parsed.mapping.purchaseUnit ? "Lô" : "");
        if (parsed.priceBasis === "base") {
          const supplyPrice = money(line.price, "Giá mỗi sản phẩm");
          const purchasePrice = catalog?.unitsPerPurchase === unitsPerPurchase && catalog.supplyPrice.equals(supplyPrice) && catalog.purchasePrice != null
            ? catalog.purchasePrice : supplyPrice.mul(unitsPerPurchase);
          pricing = supplierPricing({ purchaseUnit, unitsPerPurchase, purchasePrice: purchasePrice.toFixed(2), supplyPrice: line.price });
        } else pricing = supplierPricing({ purchaseUnit, unitsPerPurchase, purchasePrice: line.price });
      } else {
        const explicit = line.purchaseUnit !== undefined || line.unitsPerPurchase !== undefined;
        if (!explicit && parsed.priceBasis === "purchase") {
          if (!catalog?.purchaseUnit || !catalog.unitsPerPurchase) throw new Error("Cần khai báo số sản phẩm mỗi thùng/lô để dùng giá cả thùng/lô.");
          pricing = supplierPricing({ purchaseUnit: catalog.purchaseUnit, unitsPerPurchase: catalog.unitsPerPurchase, purchasePrice: line.price });
        } else pricing = supplierPricing({ supplyPrice: line.price, ...(explicit ? { purchaseUnit: null, unitsPerPurchase: null, purchasePrice: null } : {}) }, catalog);
      }
    } catch (error) { pricingError = error instanceof Error ? error.message : "Quy cách mua không hợp lệ."; }
    const error = line.error || pricingError || (unitConflict ? `Đơn vị tồn kho của SKU hiện có là ${baseUnit}. Hãy khai báo quy cách theo đơn vị này.` : undefined) || (existing && (!existing.isActive || !existing.template?.isActive) ? "SKU đã ngừng kinh doanh hoặc thiếu hồ sơ sản phẩm." : undefined)
      || (conflict ? "Tên sản phẩm đã có thiết lập khác. Hãy dùng SKU hiện có hoặc tên khác." : undefined);
    const pricePolicy = existing ? pricePolicies.get(existing.id) : undefined;
    // A quote is not a receipt: calculate only a fresh supplier-recommended price here, never a receipt-cost fallback.
    const sellingPriceProposal = existing && pricePolicy && line.suggestedRetailPrice != null
      ? proposeSellingPrice(existing, pricePolicy, pricing?.supplyPrice ?? "0", 0, supplierId, line.suggestedRetailPrice) : null;
    const acceptsRecommendation = !pricePolicy || (pricePolicy.config.mode === "SUPPLIER" && pricePolicy.config.supplierId === supplierId);
    const supplierProposal = sellingPriceProposal && acceptsRecommendation ? sellingPriceProposal : null;
    const plannedSellingPrice = pricePolicy
      ? supplierProposal?.action === "AUTO" ? supplierProposal.price : existing!.basePrice.toFixed(2)
      : line.suggestedRetailPrice ?? existing?.basePrice.toFixed(2) ?? "0";
    const pricingNotice = pricePolicy
      ? !acceptsRecommendation ? "Giữ giá theo chính sách của chủ; không áp giá NCC này."
        : !supplierProposal ? "Không có giá đề xuất mới; giữ giá. Công thức chỉ chạy khi nhận hàng."
        : supplierProposal.action === "AUTO" ? "Áp dụng giá NCC theo chính sách tự động."
        : "Lưu đề xuất chờ chủ xác nhận tại Chính sách giá bán; giữ giá hiện tại."
      : line.suggestedRetailPrice != null ? "Áp dụng giá NCC đề xuất theo thiết lập hiện tại." : "Giữ giá bán hiện tại.";
    return { ...line, suggestedRetailPrice: line.suggestedRetailPrice || null, plannedSellingPrice, pricingNotice,
      sellingPriceProposal: supplierProposal, sellingPricePolicyVersion: pricePolicy?.version ?? 0,
      sellingPricePolicy: pricePolicy?.config ?? null, variantUpdatedAt: existing?.updatedAt ?? null,
      currentSellingPrice: existing?.basePrice?.toFixed(2) ?? null,
      unit: baseUnit, error, basePrice: pricing?.supplyPrice.toFixed(2) ?? null,
      purchaseUnit: pricing?.purchaseUnit ?? null, unitsPerPurchase: pricing?.unitsPerPurchase ?? null, purchasePrice: pricing?.purchasePrice?.toFixed(2) ?? null,
      variantId: existing?.id ?? null, action: existing ? (catalog ? "update" : "link") : "create", currentName: existing?.template?.name ?? null,
      // Include current state so a changed catalog requires a fresh preview.
      currentPrice: catalog?.supplyPrice.toFixed(2) ?? null, currentPurchaseUnit: catalog?.purchaseUnit ?? null,
      currentUnitsPerPurchase: catalog?.unitsPerPurchase ?? null, currentPurchasePrice: catalog?.purchasePrice?.toFixed(2) ?? null,
      currentUpdatedAt: catalog?.updatedAt ?? null };
  });
  const digest = createHash("sha256").update(JSON.stringify({ businessId, supplierId, mapping: parsed.mapping, priceBasis: parsed.priceBasis, items, issues: parsed.issues })).digest("hex");
  return {
    preview: { ...parsed, items, digest, valid: !parsed.issues.length && !!items.length && items.every(item => !item.error) },
    templatesByName,
  };
}

export async function previewSupplierImport(businessId: string, id: string, file: File, mapping?: unknown, priceBasis?: unknown) {
  const supplierId = uuid(id, "supplierId");
  const parsed = await parseSupplierFile(file, mapping, priceBasis);
  return atomic(async tx => (await plan(tx, businessId, supplierId, parsed)).preview);
}

export async function confirmSupplierImport(businessId: string, id: string, file: File, mapping: unknown, expectedDigest: unknown, priceBasis?: unknown, authUserId?: string) {
  const supplierId = uuid(id, "supplierId");
  if (typeof expectedDigest !== "string" || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new HttpError(400, "Hãy xem trước file trước khi nhập.");
  const parsed = await parseSupplierFile(file, mapping, priceBasis);
  return atomic(async tx => {
    const existing = await tx.productVariant.findMany({ where: { businessId, sku: { in: parsed.items.map(item => item.sku) } }, select: { id: true } });
    await lockCostVariants(tx, businessId, existing.map(item => item.id));
    const { preview, templatesByName } = await plan(tx, businessId, supplierId, parsed);
    if (preview.digest !== expectedDigest) throw new HttpError(409, "Dữ liệu đã thay đổi. Vui lòng xem trước lại.");
    if (!preview.valid) throw new HttpError(400, "Vui lòng sửa toàn bộ lỗi trong file trước khi nhập.");
    const newLines = preview.items.filter(line => !line.variantId);
    const missingTemplates = new Map(newLines.filter(line => !templatesByName.has(line.name)).map(line => [line.name, line]));
    if (missingTemplates.size) {
      const createdTemplates = await tx.productTemplate.createManyAndReturn({
        data: [...missingTemplates.values()].map(line => ({ businessId, name: line.name, unitOfMeasure: line.unit })),
        select: templateSelect,
      });
      for (const template of createdTemplates) templatesByName.set(template.name, template);
    }
    const variantIdsBySku = new Map(preview.items.filter(line => line.variantId).map(line => [line.sku, line.variantId!]));
    if (newLines.length) {
      const createdVariants = await tx.productVariant.createManyAndReturn({
        data: newLines.map(line => {
          const template = templatesByName.get(line.name);
          if (!template || !template.isActive || template.hasLotTracking || template.unitOfMeasure !== line.unit) {
            throw new HttpError(409, `Dòng ${line.row}: tên sản phẩm đã có thiết lập khác. Hãy xem trước lại.`);
          }
          return { businessId, templateId: template.id, sku: line.sku, basePrice: line.suggestedRetailPrice ?? 0, costPrice: 0 };
        }),
        select: { id: true, sku: true },
      });
      // RETURNING order is not guaranteed; associate IDs by SKU, never by index.
      for (const variant of createdVariants) variantIdsBySku.set(variant.sku, variant.id);
    }
    await upsertImportedCatalog(tx, businessId, supplierId, preview.items.map(line => {
      const variantId = variantIdsBySku.get(line.sku);
      if (!variantId) throw new HttpError(409, "Danh mục đã thay đổi. Vui lòng xem trước lại.");
      return { variantId, supplierSku: line.supplierSku, name: line.name, price: line.basePrice!,
        purchaseUnit: line.purchaseUnit, unitsPerPurchase: line.unitsPerPurchase, purchasePrice: line.purchasePrice };
    }));
    const sellingPrices = preview.items.flatMap(line => line.variantId && !line.sellingPricePolicy && line.suggestedRetailPrice != null
      ? [{ variantId: line.variantId, price: line.suggestedRetailPrice }] : []);
    const updatedSellingPrices = await updateImportedSellingPrices(tx, businessId, sellingPrices);
    if (updatedSellingPrices !== sellingPrices.length) throw new HttpError(409, "Danh mục đã thay đổi. Vui lòng xem trước lại.");
    let sellingPricesApplied = updatedSellingPrices + newLines.filter(line => line.suggestedRetailPrice != null).length;
    let sellingPricesPending = 0;
    const createdBy = authUserId ? await actor(tx, authUserId) : null;
    for (const line of preview.items) {
      if (!line.sellingPriceProposal) continue;
      const result = await recordSellingPrice(tx, businessId, line.sellingPriceProposal, "SUPPLIER_IMPORT", `${supplierId}:${preview.digest}`, createdBy);
      if (result.applied) sellingPricesApplied++;
      if (result.pending) sellingPricesPending++;
    }
    return {
      sellingPricesApplied, sellingPricesPending,
      created: newLines.length,
      linked: preview.items.filter(line => line.action === "link").length,
      updated: preview.items.filter(line => line.action === "update").length,
      total: preview.items.length,
    };
  });
}

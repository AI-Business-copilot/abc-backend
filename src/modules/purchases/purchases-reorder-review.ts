import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";
import { object } from "./purchases.input";
import { uuid } from "./purchases.query";

export const REORDER_STATUSES = ["ORDERED", "PARTIALLY_RECEIVED", "COMPLETED", "CLOSED_SHORT"];
const OPEN_STATUSES = ["ORDERED", "PARTIALLY_RECEIVED"];
const REVIEW_LIST_LIMIT = 20;

/** Shared by preview and creation, so acknowledgements refer to the same business data. */
export async function prepareReorder(tx: Prisma.TransactionClient, businessId: string, orderId: string) {
  const source = await tx.purchaseOrder.findFirst({
    where: { id: orderId, businessId },
    select: {
      id: true, poCode: true, status: true, orderDate: true, supplier: true,
      purchaseOrderItems: { orderBy: { id: "asc" }, include: { variant: { include: {
        template: true,
        inventoryBalances: { where: { businessId }, select: { quantityOnHand: true } },
      } } } },
    },
  });
  if (!source) throw new HttpError(404, "Không tìm thấy đơn mua trong cửa hàng.");
  if (!REORDER_STATUSES.includes(source.status)) throw new HttpError(409, "Chỉ đặt lại từ đơn đã duyệt và chưa bị hủy.");
  if (!source.supplier.isActive || source.supplier.businessId !== businessId) throw new HttpError(409, "NCC đã ngừng hợp tác, không thể đặt lại.");

  const variantIds = source.purchaseOrderItems.map(item => item.variantId);
  const catalog = await tx.supplierProduct.findMany({ where: {
    businessId, supplierId: source.supplier.id, isActive: true, variantId: { in: variantIds },
  }, orderBy: { variantId: "asc" } });
  // Waiting quantities include every supplier, but only approved orders still open for receiving.
  const incoming = await tx.purchaseOrderItem.groupBy({
    by: ["variantId"],
    where: { variantId: { in: variantIds }, po: { businessId, status: { in: OPEN_STATUSES } } },
    _sum: { orderedQty: true, receivedQty: true },
    orderBy: { variantId: "asc" },
  });
  const incomingByVariant = new Map(incoming.map(row => [row.variantId,
    Math.max(0, (row._sum.orderedQty ?? 0) - (row._sum.receivedQty ?? 0)),
  ]));
  const openWhere: Prisma.PurchaseOrderWhereInput = {
    businessId, supplierId: source.supplier.id, status: { in: OPEN_STATUSES },
  };
  const openRows = await tx.purchaseOrder.findMany({
    where: openWhere, take: REVIEW_LIST_LIMIT,
    orderBy: [{ orderDate: "desc" }, { id: "desc" }],
    select: { id: true, poCode: true, orderDate: true, purchaseOrderItems: { select: { orderedQty: true, receivedQty: true } } },
  });
  const openOrders = openRows.map(({ purchaseOrderItems, ...order }) => ({
    ...order, remainingQty: purchaseOrderItems.reduce((sum, item) => sum + Math.max(0, item.orderedQty - item.receivedQty), 0),
  }));
  const openOrderCount = await tx.purchaseOrder.count({ where: openWhere });
  const draftWhere: Prisma.PurchaseOrderWhereInput = {
    businessId, supplierId: source.supplier.id, status: "DRAFT",
    lifecycleHistory: { array_contains: [{ sourceOrderId: source.id }] },
  };
  const existingDrafts = await tx.purchaseOrder.findMany({
    where: draftWhere, take: REVIEW_LIST_LIMIT,
    orderBy: [{ createdAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
    select: { id: true, poCode: true, orderDate: true },
  });
  const existingDraftCount = await tx.purchaseOrder.count({ where: draftWhere });
  const byVariant = new Map(catalog.map(product => [product.variantId, product]));
  const excluded: { variantId: string; sku: string; reason: string }[] = [];
  const warnings: string[] = [];
  const items = source.purchaseOrderItems.flatMap(item => {
    const product = byVariant.get(item.variantId);
    const variant = item.variant;
    if (!variant.isActive || variant.businessId !== businessId || !variant.template?.isActive || variant.template.businessId !== businessId || !product) {
      excluded.push({ variantId: item.variantId, sku: variant.sku,
        reason: !product ? "NCC không còn cung cấp SKU này." : "Sản phẩm đã ngừng kinh doanh." });
      return [];
    }
    const packaged = item.purchaseQty != null && item.unitsPerPurchase != null;
    const catalogPackaged = !!product.purchaseUnit && !!product.unitsPerPurchase && product.purchasePrice != null;
    const packagingChanged = packaged !== catalogPackaged || (packaged && (
      item.purchaseUnit !== product.purchaseUnit || item.unitsPerPurchase !== product.unitsPerPurchase
    ));
    // A different pack (or a mixed-SKU pack) needs its own agreed price; never scale another quote into it.
    const requiresPriceReview = packagingChanged || !!item.purchaseGroup;
    const purchasePrice = !requiresPriceReview && packaged ? product.purchasePrice : null;
    const unitPrice = requiresPriceReview ? null : purchasePrice != null
      ? purchasePrice.div(item.unitsPerPurchase!).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : product.supplyPrice;
    if (item.orderedQty < product.minOrderQty || item.orderedQty % product.orderMultiple !== 0) {
      warnings.push(`${variant.sku}: số lượng cũ ${item.orderedQty}; hiện cần tối thiểu ${product.minOrderQty} và là bội số của ${product.orderMultiple}. Vui lòng chỉnh trước khi lưu.`);
    }
    if (requiresPriceReview) warnings.push(`${variant.sku}: ${packagingChanged ? "quy cách khác danh mục NCC" : "thuộc kiện trộn nhiều SKU"}. Cần nhập hoặc chọn lại giá và xác nhận quy cách cho lần mua này.`);
    return [{
      variantId: item.variantId, sku: variant.sku, name: variant.template.name, baseUnit: variant.template.unitOfMeasure,
      orderedQty: item.orderedQty, sourceReceivedQty: item.receivedQty,
      onHand: variant.inventoryBalances.reduce((sum, balance) => sum + balance.quantityOnHand, 0),
      incomingQty: incomingByVariant.get(item.variantId) ?? 0,
      unitPrice: unitPrice?.toFixed(2) ?? null, loosePrice: product.supplyPrice.toFixed(2),
      purchaseUnit: packaged ? item.purchaseUnit : null, purchaseQty: packaged ? item.purchaseQty : null,
      unitsPerPurchase: packaged ? item.unitsPerPurchase : null, purchasePrice: purchasePrice?.toFixed(2) ?? null,
      purchaseGroup: item.purchaseGroup, extraQty: item.extraQty,
      extraPrice: item.extraQty ? product.supplyPrice.toFixed(2) : null,
      previousPrice: (item.purchasePrice ?? item.unitPrice).toFixed(2), previousExtraPrice: item.extraPrice?.toFixed(2) ?? null,
      priceChanged: !requiresPriceReview && (!(purchasePrice ?? unitPrice)!.eq(item.purchasePrice ?? item.unitPrice)
        || (!!item.extraQty && !product.supplyPrice.eq(item.extraPrice ?? item.unitPrice))),
      packagingChanged, requiresPriceReview, priceUpdatedAt: product.priceUpdatedAt,
      catalogQuote: { purchaseUnit: product.purchaseUnit, unitsPerPurchase: product.unitsPerPurchase,
        purchasePrice: product.purchasePrice?.toFixed(2) ?? null, supplyPrice: product.supplyPrice.toFixed(2) },
      minOrderQty: product.minOrderQty, orderMultiple: product.orderMultiple,
      defaultPurchase: catalogPackaged ? {
        purchaseUnit: product.purchaseUnit!, unitsPerPurchase: product.unitsPerPurchase!, price: product.purchasePrice!.toFixed(2),
      } : null,
    }];
  });
  const sourceSummary = {
    id: source.id, poCode: source.poCode, orderDate: source.orderDate, status: source.status,
    itemCount: source.purchaseOrderItems.length,
    orderedQty: source.purchaseOrderItems.reduce((sum, item) => sum + item.orderedQty, 0),
    remainingQty: OPEN_STATUSES.includes(source.status)
      ? source.purchaseOrderItems.reduce((sum, item) => sum + Math.max(0, item.orderedQty - item.receivedQty), 0) : 0,
  };
  // Sales can change on-hand while the form is open. Keep stock informative; refresh review only for purchasing changes.
  const reviewFingerprint = createHash("sha256").update(JSON.stringify({
    source: sourceSummary, supplierId: source.supplier.id, excluded,
    items: items.map(({ onHand: _onHand, ...item }) => item),
    openOrderCount, openOrders, existingDraftCount, existingDrafts,
  })).digest("hex");
  return { source: sourceSummary, supplier: source.supplier, items, excluded, warnings,
    openOrderCount, openOrders, existingDraftCount, existingDrafts, reviewFingerprint };
}

export async function validateReorderReview(tx: Prisma.TransactionClient, businessId: string, sourceOrderId: string,
  input: { supplierId: string; items: { variantId: string }[] }, value: unknown) {
  const preview = await prepareReorder(tx, businessId, sourceOrderId);
  if (preview.supplier.id !== input.supplierId) throw new HttpError(409, "Đơn đặt lại phải cùng NCC với đơn gốc.");
  if (!preview.items.length) throw new HttpError(409, "Đơn gốc không còn SKU hợp lệ. Vui lòng tạo đơn mua mới.");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Vui lòng đối chiếu thông tin đặt lại trước khi lưu.");
  const review = object(value);
  if (review.reviewFingerprint !== preview.reviewFingerprint) throw new HttpError(409, "Thông tin giá, danh mục, hàng chờ nhập hoặc bản nháp đã thay đổi. Bấm Cập nhật thông tin đối chiếu, kiểm tra và xác nhận lại trước khi lưu.");
  if (preview.excluded.length && review.acknowledgeExcluded !== true) throw new HttpError(400, "Cần xác nhận các SKU bị bỏ khỏi đơn đặt lại.");
  if (preview.openOrderCount && review.acknowledgeOpenOrders !== true) throw new HttpError(400, "NCC còn đơn chờ giao. Cần xác nhận bạn vẫn muốn mua thêm.");
  if (preview.existingDraftCount && review.allowAdditionalDraft !== true) throw new HttpError(409, "Đã có bản nháp từ đơn này. Mở bản nháp hoặc xác nhận chủ động tạo thêm.");
  if (review.reviewedPrices !== true) throw new HttpError(400, "Cần xác nhận đã đối chiếu giá cho lần mua này với NCC.");
  if (!Array.isArray(review.reviewedVariantIds) || review.reviewedVariantIds.length > 500) throw new HttpError(400, "Danh sách xác nhận giá/quy cách không hợp lệ.");
  const reviewed = new Set(review.reviewedVariantIds.map(id => uuid(id, "reviewedVariantIds")));
  const wanted = new Set(input.items.map(item => item.variantId));
  for (const item of preview.items) {
    if (wanted.has(item.variantId) && item.requiresPriceReview && !reviewed.has(item.variantId)) throw new HttpError(400, `${item.sku}: cần xác nhận giá và quy cách sau khi chỉnh.`);
  }
  return { preview, audit: JSON.stringify({
    reviewFingerprint: preview.reviewFingerprint, reviewedPrices: true,
    acknowledgeExcluded: review.acknowledgeExcluded === true, acknowledgeOpenOrders: review.acknowledgeOpenOrders === true,
    allowAdditionalDraft: review.allowAdditionalDraft === true, reviewedVariantIds: [...reviewed],
    excluded: preview.excluded, openOrderCount: preview.openOrderCount, existingDraftCount: preview.existingDraftCount,
  }) };
}

import { createHash } from "node:crypto";
import { receiptLimitOf } from "./purchase-receiving-policy";
import type { PurchaseOrder, PurchaseOrderItem } from "@prisma/client";

type OrderSnapshot = Pick<PurchaseOrder, "id" | "supplierId" | "poCode" | "status" | "orderDate" | "expectedDeliveryDate"> & Partial<Pick<PurchaseOrder, "paymentPolicy" | "maxPayments" | "lifecycleHistory">> & {
  purchaseOrderItems: (Pick<PurchaseOrderItem, "id" | "variantId" | "orderedQty" | "receivedQty" | "unitPrice"> & Partial<PurchaseOrderItem>)[];
};

export function orderFingerprint(order: OrderSnapshot) {
  return createHash("sha256").update(JSON.stringify({
    id: order.id, supplierId: order.supplierId, poCode: order.poCode,
    status: order.status, orderDate: order.orderDate, expectedDeliveryDate: order.expectedDeliveryDate,
    paymentPolicy: order.paymentPolicy ?? null, maxPayments: order.maxPayments ?? null,
    maxReceipts: receiptLimitOf(order.lifecycleHistory),
    items: [...order.purchaseOrderItems].sort((a, b) => a.id.localeCompare(b.id)).map((item) => [item.id, item.variantId, item.orderedQty, item.receivedQty, item.unitPrice.toFixed(2),
      item.purchaseUnit ?? null, item.purchaseQty ?? null, item.unitsPerPurchase ?? null, item.purchasePrice?.toFixed(2) ?? null, item.purchaseGroup ?? null, item.extraQty ?? null, item.extraPrice?.toFixed(2) ?? null]),
  })).digest("hex");
}

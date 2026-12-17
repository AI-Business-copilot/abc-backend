import type { Prisma } from "@prisma/client";
import type { ReceiptPhoto } from "./receipt-photos";

export const receiptDocumentInclude = {
  business: { select: { name: true, address: true, phone: true } },
  supplier: { select: { id: true, name: true, supplierCode: true, address: true, phone: true, taxCode: true, contactPerson: true } },
  createdByUser: { select: { id: true, fullName: true } },
  po: { select: { id: true, poCode: true, status: true, paymentTerms: true, paymentDueDate: true, paymentPolicy: true, maxPayments: true } },
  purchaseReceiptItems: {
    orderBy: { id: "asc" }, include: {
      variant: { select: { id: true, sku: true, barcode: true, template: { select: { name: true, unitOfMeasure: true, hasLotTracking: true } } } },
      lotItem: { select: { id: true, manufacturingDate: true, expirationDate: true, lot: { select: { lotNumber: true } } } },
      poItem: { select: { id: true, orderedQty: true, receivedQty: true, unitPrice: true } },
    },
  },
} satisfies Prisma.PurchaseReceiptInclude;

// Read-only compatibility while the policy migration is awaiting deployment.
export const legacyReceiptDocumentInclude = {
  ...receiptDocumentInclude,
  po: { select: { id: true, poCode: true, status: true, paymentTerms: true, paymentDueDate: true } },
} satisfies Prisma.PurchaseReceiptInclude;

// Keep printed names, units and lot dates independent of later catalog/profile edits.
// Approved corrections and payments still use the current persisted receipt amounts.
export function receiptDocumentSnapshot(row: Prisma.PurchaseReceiptGetPayload<{ include: typeof receiptDocumentInclude }>, evidencePhotos: ReceiptPhoto[] = []) {
  return {
    version: 1,
    ...(evidencePhotos.length ? { evidencePhotos } : {}),
    business: row.business,
    supplier: row.supplier,
    creatorName: row.createdByUser.fullName,
    poCode: row.po?.poCode ?? null,
    items: row.purchaseReceiptItems.map(item => ({
      receiptItemId: item.id,
      sku: item.variant.sku,
      barcode: item.variant.barcode,
      name: item.variant.template.name,
      unit: item.variant.template.unitOfMeasure,
      lotNumber: item.lotItem?.lot.lotNumber ?? null,
      manufacturingDate: item.lotItem?.manufacturingDate?.toISOString() ?? null,
      expirationDate: item.lotItem?.expirationDate.toISOString() ?? null,
    })),
  };
}

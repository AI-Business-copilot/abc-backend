import { activeFilter } from "./suppliers.input";
import { Prisma } from "@prisma/client";

import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { filters, pagination, text, uuid, type PurchaseQuery } from "./purchases.query";
import { receiptDocumentInclude, legacyReceiptDocumentInclude } from "./receipt-document";
import { purchasePolicySchemaReady, purchasePolicySchemaState } from "./purchase-policy-schema";
import { purchaseAmount } from "./purchases.input";
import { listPolicies } from "./return-policy";
import { orderFingerprint } from "./purchases-fingerprint";

const ORDER_STATUSES = ["DRAFT", "ORDERED", "PARTIALLY_RECEIVED", "COMPLETED", "CLOSED_SHORT", "CANCELLED"];
const RECEIPT_STATUSES = ["RECEIVED", "CANCELLED"];
const creator = { select: { id: true, fullName: true } } as const;
const supplier = { select: { id: true, name: true, phone: true, contactPerson: true, paymentTerms: true, paymentDueDays: true, paymentPolicy: true, maxPayments: true } } as const;
const variant = {
  select: {
    id: true, sku: true, barcode: true,
    template: { select: { name: true, unitOfMeasure: true, hasLotTracking: true } },
  },
} as const;
const receiptInclude = { supplier, createdByUser: creator } as const;
const legacySupplier = { select: { id: true, name: true, phone: true, contactPerson: true, paymentTerms: true, paymentDueDays: true } } as const;
const legacyReceiptInclude = { supplier: legacySupplier, createdByUser: creator } as const;
const orderInclude = {
  supplier, createdByUser: creator,
  purchaseOrderItems: { orderBy: { id: "asc" }, include: { variant } },
  purchaseReceipts: { orderBy: [{ receivedAt: "asc" }, { id: "asc" }], include: receiptInclude },
} satisfies Prisma.PurchaseOrderInclude;
const legacyOrderInclude = {
  ...orderInclude, supplier: legacySupplier,
  purchaseReceipts: { ...orderInclude.purchaseReceipts, omit: { paymentCount: true }, include: legacyReceiptInclude },
} satisfies Prisma.PurchaseOrderInclude;

const orderSummarySelect = {
  id: true, poCode: true, supplierId: true, status: true, orderDate: true, expectedDeliveryDate: true,
  supplier: { select: { id: true, name: true } },
  purchaseOrderItems: { select: {
    orderedQty: true, receivedQty: true, unitPrice: true,
    purchaseQty: true, purchasePrice: true, extraQty: true, extraPrice: true,
  } },
  purchaseReceipts: { select: { status: true, totalAmount: true, paidAmount: true } },
} satisfies Prisma.PurchaseOrderSelect;

type OrderTotalsSource = Pick<Prisma.PurchaseOrderGetPayload<{ select: typeof orderSummarySelect }>, "purchaseOrderItems" | "purchaseReceipts">;

function orderTotals(row: OrderTotalsSource) {
  // Cancelled deliveries stay visible in history but do not contribute to payment totals.
  const receipts = row.purchaseReceipts.filter((receipt) => receipt.status === "RECEIVED");
  const sum = (field: "totalAmount" | "paidAmount") => receipts.reduce((total, receipt) => total.plus(receipt[field]), new Prisma.Decimal(0));
  const totalReceivedAmount = sum("totalAmount");
  const paidAmount = sum("paidAmount");
  return {
    orderedQty: row.purchaseOrderItems.reduce((sum, item) => sum + item.orderedQty, 0),
    receivedQty: row.purchaseOrderItems.reduce((sum, item) => sum + item.receivedQty, 0),
    orderedAmount: row.purchaseOrderItems.reduce((sum, item) => sum.plus(purchaseAmount(item, item.orderedQty, item.unitPrice)), new Prisma.Decimal(0)).toFixed(2),
    receivedAmount: totalReceivedAmount.toFixed(2),
    paidAmount: paidAmount.toFixed(2),
    debtAmount: totalReceivedAmount.minus(paidAmount).toFixed(2),
  };
}

function orderResult(row: Prisma.PurchaseOrderGetPayload<{ include: typeof orderInclude }>, ready = true) {
  return {
    ...row,
    ...purchasePolicySchemaState(ready),
    ...(!ready ? { paymentPolicy: null, maxPayments: null } : {}),
    supplier: { ...row.supplier, ...(!ready ? { paymentPolicy: null, maxPayments: null } : {}) },
    approvalFingerprint: orderFingerprint(row),
    purchaseOrderItems: row.purchaseOrderItems.map((item) => ({
      ...item,
      subtotal: purchaseAmount(item, item.orderedQty, item.unitPrice).toFixed(2),
      remainingQty: Math.max(0, item.orderedQty - item.receivedQty),
    })),
    purchaseReceipts: row.purchaseReceipts.map(receipt => ({ ...receiptResult(receipt), ...(!ready ? { paymentCount: null } : {}) })),
    totals: orderTotals(row),
  };
}

function receiptResult<T extends { totalAmount: Prisma.Decimal; paidAmount: Prisma.Decimal }>(row: T) {
  return { ...row, debtAmount: row.totalAmount.minus(row.paidAmount).toFixed(2) };
}

export class PurchasesService {
  async listOrders(businessId: string, query: PurchaseQuery) {
    const f = filters(query, ORDER_STATUSES);
    const view = text(query.view, "view");
    if (view !== undefined && view !== "summary") throw new HttpError(400, "Invalid order list view.");
    const where: Prisma.PurchaseOrderWhereInput = {
      businessId, supplierId: f.supplierId, status: f.status, orderDate: f.dateRange,
      ...(f.ids ? { id: { in: f.ids } } : {}),
      ...(f.search ? { OR: [
        { poCode: { contains: f.search, mode: "insensitive" } },
        { supplier: { name: { contains: f.search, mode: "insensitive" } } },
        { purchaseOrderItems: { some: { variant: { sku: { contains: f.search, mode: "insensitive" } } } } },
      ] } : {}),
    };
    // Newest first: within a day the order created last comes first. Rows from before the creation time was kept sort last.
    if (view === "summary") {
      const [rows, total] = await prisma.$transaction([
        prisma.purchaseOrder.findMany({
          where, select: orderSummarySelect, relationLoadStrategy: "join",
          orderBy: [{ orderDate: "desc" }, { createdAt: { sort: "desc", nulls: "last" } }, { id: "desc" }], skip: f.skip, take: f.pageSize,
        }),
        prisma.purchaseOrder.count({ where }),
      ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      return {
        items: rows.map(({ purchaseOrderItems, purchaseReceipts, ...row }) => ({
          ...row, totals: orderTotals({ purchaseOrderItems, purchaseReceipts }),
        })),
        pagination: pagination(f.page, f.pageSize, total),
      };
    }
    const ready = await purchasePolicySchemaReady();
    const [rows, total] = await prisma.$transaction([
      prisma.purchaseOrder.findMany({ where, omit: ready ? undefined : { paymentPolicy: true, maxPayments: true }, include: ready ? orderInclude : legacyOrderInclude, orderBy: [{ orderDate: "desc" }, { createdAt: { sort: "desc", nulls: "last" } }, { id: "desc" }], skip: f.skip, take: f.pageSize }),
      prisma.purchaseOrder.count({ where }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return { items: rows.map(row => orderResult(row as Prisma.PurchaseOrderGetPayload<{ include: typeof orderInclude }>, ready)), pagination: pagination(f.page, f.pageSize, total), ...purchasePolicySchemaState(ready) };
  }

  async getOrder(businessId: string, id: string) {
    const orderId = uuid(id, "id");
    const ready = await purchasePolicySchemaReady();
    const row = await prisma.purchaseOrder.findFirst({ where: { id: orderId, businessId }, omit: ready ? undefined : { paymentPolicy: true, maxPayments: true }, include: ready ? orderInclude : legacyOrderInclude });
    if (!row) throw new HttpError(404, "Purchase order not found.");
    // The compatibility query retains all existing business data, and only omits the five not-yet-deployed fields.
    return orderResult(row as Prisma.PurchaseOrderGetPayload<{ include: typeof orderInclude }>, ready);
  }

  async listReceipts(businessId: string, query: PurchaseQuery) {
    const f = filters(query, RECEIPT_STATUSES);
    const ready = await purchasePolicySchemaReady();
    const where: Prisma.PurchaseReceiptWhereInput = {
      businessId, supplierId: f.supplierId, poId: f.poId, status: f.status, receivedAt: f.dateRange,
      ...(f.search ? { OR: [
        { receiptCode: { contains: f.search, mode: "insensitive" } },
        { supplier: { name: { contains: f.search, mode: "insensitive" } } },
        { po: { poCode: { contains: f.search, mode: "insensitive" } } },
        { purchaseReceiptItems: { some: { variant: { sku: { contains: f.search, mode: "insensitive" } } } } },
      ] } : {}),
    };
    const [rows, total] = await prisma.$transaction([
      prisma.purchaseReceipt.findMany({
        where, omit: ready ? undefined : { paymentCount: true }, include: { ...(ready ? receiptInclude : legacyReceiptInclude), po: { select: { id: true, poCode: true } } },
        orderBy: [{ receivedAt: "desc" }, { id: "desc" }], skip: f.skip, take: f.pageSize,
      }),
      prisma.purchaseReceipt.count({ where }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return { items: rows.map(row => ({ ...receiptResult(row), ...purchasePolicySchemaState(ready), ...(!ready ? { paymentCount: null } : {}) })), pagination: pagination(f.page, f.pageSize, total), ...purchasePolicySchemaState(ready) };
  }

  async getReceipt(businessId: string, id: string) {
    const receiptId = uuid(id, "id");
    const ready = await purchasePolicySchemaReady();
    return prisma.$transaction(async (tx) => {
      const row = await tx.purchaseReceipt.findFirst({
        where: { id: receiptId, businessId },
        omit: ready ? undefined : { paymentCount: true }, include: ready ? receiptDocumentInclude : legacyReceiptDocumentInclude,
      });
      if (!row) throw new HttpError(404, "Purchase receipt not found.");
      const ledger = await tx.inventoryLedger.findMany({
        where: { businessId, referenceDocId: receiptId, OR: [
          { transactionType: "PURCHASE_RECEIPT" }, { referenceDocType: "PURCHASE_RECEIPT_CORRECTION" },
        ] },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      const vendorReturns = typeof (tx as any).vendorReturn?.findMany === "function"
        ? await tx.vendorReturn.findMany({
            where: { businessId, receiptId },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            include: {
              createdByUser: { select: { id: true, fullName: true } },
              vendorReturnItems: {
                include: {
                  variant: { select: { id: true, sku: true, template: { select: { name: true } } } },
                  lotItem: { select: { lot: { select: { lotNumber: true } } } },
                },
              },
            },
          })
        : [];
      return {
        ...receiptResult(row),
        ...purchasePolicySchemaState(ready),
        ...(!ready ? { paymentCount: null, po: row.po ? { ...row.po, paymentPolicy: null, maxPayments: null } : null } : {}),
        payableAmount: Prisma.Decimal.max(0, row.totalAmount.minus(row.paidAmount).minus(vendorReturns.filter(vr => vr.status === "COMPLETED").reduce((sum, vr) => sum.plus(vr.totalReturnValue), new Prisma.Decimal(0)))).toFixed(2),
        purchaseReceiptItems: row.purchaseReceiptItems.map((item) => ({
          ...item,
          lot: item.lotItem ? {
            id: item.lotItem.id,
            lotNumber: item.lotItem.lot?.lotNumber,
            manufacturingDate: item.lotItem.manufacturingDate,
            expirationDate: item.lotItem.expirationDate,
          } : null,
          subtotal: purchaseAmount(item, item.receivedQty, item.actualCost).toFixed(2),
        })),
        inventoryLedger: ledger,
        vendorReturns: vendorReturns.map((vr) => ({
          id: vr.id,
          returnCode: vr.returnCode,
          createdAt: vr.createdAt,
          status: vr.status,
          totalReturnValue: Math.round(Number(vr.totalReturnValue)),
          createdByUser: vr.createdByUser,
          items: vr.vendorReturnItems.map((vi) => ({
            id: vi.id,
            returnQty: vi.returnQty,
            returnUnitPrice: Math.round(Number(vi.returnUnitPrice)),
            sku: vi.variant?.sku || "",
            productName: vi.variant?.template?.name || "",
            lotNumber: vi.lotItem?.lot?.lotNumber || null,
          })),
        })),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async listSuppliers(businessId: string, query: PurchaseQuery) {
    const f = filters(query, []);
    const ready = await purchasePolicySchemaReady();
    // ?focus=<supplier id>: open the list on the page that holds that supplier (a link from a lot alert points at it).
    const focusId = query.focus === undefined || query.focus === "" ? undefined : uuid(query.focus, "focus");
    let focus: { supplierId: string; found: boolean; page?: number } | undefined;
    if (focusId) {
      const target = await prisma.supplier.findFirst({ where: { id: focusId, businessId, isActive: activeFilter(query.isActive) }, select: { id: true, name: true } });
      focus = { supplierId: focusId, found: Boolean(target) && !f.search };
      if (target && !f.search) {
        const before = await prisma.supplier.count({ where: { businessId, isActive: activeFilter(query.isActive), OR: [{ name: { lt: target.name } }, { name: target.name, id: { lt: target.id } }] } });
        f.page = Math.floor(before / f.pageSize) + 1;
        f.skip = (f.page - 1) * f.pageSize;
        focus.page = f.page;
      }
    }
    const where: Prisma.SupplierWhereInput = {
      businessId, isActive: activeFilter(query.isActive),
      ...(f.search ? { OR: [
        { supplierCode: { contains: f.search, mode: "insensitive" } },
        { email: { contains: f.search, mode: "insensitive" } },
        { name: { contains: f.search, mode: "insensitive" } },
        { phone: { contains: f.search, mode: "insensitive" } },
        { contactPerson: { contains: f.search, mode: "insensitive" } },
      ] } : {}),
    };
    const [items, total] = await prisma.$transaction([
      prisma.supplier.findMany({
        where, orderBy: [{ name: "asc" }, { id: "asc" }], skip: f.skip, take: f.pageSize,
        omit: ready ? undefined : { paymentPolicy: true, maxPayments: true },
        // How many near-expiry return policies the supplier has, so the list can say whether they were entered.
        include: { _count: { select: { returnPolicies: true } } },
      }),
      prisma.supplier.count({ where }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return {
      items: items.map(({ _count, ...item }) => ({ ...item, ...purchasePolicySchemaState(ready), ...(!ready ? { paymentPolicy: null, maxPayments: null } : {}), returnPolicyCount: _count.returnPolicies })),
      ...purchasePolicySchemaState(ready),
      pagination: pagination(f.page, f.pageSize, total),
      ...(focus ? { focus } : {}),
    };
  }

  /** The near-expiry return policies of a supplier: its default row first, then one row per SKU. */
  async returnPolicies(businessId: string, id: string) {
    const supplierId = uuid(id, "supplierId");
    const found = await prisma.supplier.findFirst({ where: { id: supplierId, businessId }, select: { id: true } });
    if (!found) throw new HttpError(404, "Supplier not found.");
    return { policies: await listPolicies(businessId, supplierId) };
  }
}

export const purchasesService = new PurchasesService();

import type { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";

export const MAX_RECEIPT_ROUNDS = 12;

export function parseReceiptLimit(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_RECEIPT_ROUNDS) {
    throw new HttpError(400, `Số đợt nhận hàng phải là số nguyên từ 1 đến ${MAX_RECEIPT_ROUNDS}; chọn không giới hạn nếu chưa chốt số đợt.`);
  }
  return value;
}

/** The approval/extension event persists the receiving agreement, independently of payment policy. */
export function receiptLimitOf(history: unknown): number | null {
  if (!Array.isArray(history)) return null;
  for (let index = history.length - 1; index >= 0; index--) {
    const event = history[index];
    if (!event || typeof event !== "object" || !["CONFIRMED", "RECEIVING_LIMIT_EXTENDED"].includes(event.action)
      || !Object.prototype.hasOwnProperty.call(event, "maxReceipts")) continue;
    if (event.maxReceipts === null) return null;
    const value = typeof event.maxReceipts === "string" && /^\d+$/.test(event.maxReceipts)
      ? Number(event.maxReceipts) : event.maxReceipts;
    return parseReceiptLimit(value);
  }
  // Historical approvals did not limit receipt rounds. Never infer a receiving limit from maxPayments.
  return null;
}

type ReceivingOrder = {
  status: string; lifecycleHistory?: unknown;
  purchaseOrderItems: { orderedQty: number; receivedQty: number }[];
  purchaseReceipts: { status: string }[];
};

export function receivingProgress(order: ReceivingOrder) {
  const maxReceipts = receiptLimitOf(order.lifecycleHistory);
  const receiptCount = order.purchaseReceipts.filter(receipt => receipt.status === "RECEIVED").length;
  const remainingQty = order.purchaseOrderItems.reduce((sum, item) => sum + Math.max(0, item.orderedQty - item.receivedQty), 0);
  return {
    maxReceipts,
    receiving: {
      maxReceipts, receiptCount, remainingQty,
      remainingReceipts: maxReceipts == null ? null : Math.max(0, maxReceipts - receiptCount),
      limitReached: ["ORDERED", "PARTIALLY_RECEIVED"].includes(order.status) && remainingQty > 0
        && maxReceipts != null && receiptCount >= maxReceipts,
    },
  };
}

export async function assertCanReceive(tx: Pick<Prisma.TransactionClient, "purchaseReceipt">, businessId: string,
  order: { id: string; lifecycleHistory?: unknown; purchaseOrderItems: { orderedQty: number; receivedQty: number }[] }) {
  const limit = receiptLimitOf(order.lifecycleHistory);
  if (limit == null) return;
  const count = await tx.purchaseReceipt.count({ where: { businessId, poId: order.id, status: "RECEIVED" } });
  if (count >= limit) {
    const remaining = order.purchaseOrderItems.reduce((sum, item) => sum + Math.max(0, item.orderedQty - item.receivedQty), 0);
    throw new HttpError(409, `Đã hết ${limit} đợt nhận hàng, còn thiếu ${remaining} sản phẩm. Chủ cửa hàng cần cho phép nhận thêm đợt hoặc đóng phần giao thiếu.`);
  }
}

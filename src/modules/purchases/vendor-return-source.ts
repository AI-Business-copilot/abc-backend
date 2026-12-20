import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";

/** Cumulative quantities by SKU/lot, including duplicate lines in the same request. */
export async function validateReturnSource(tx: Prisma.TransactionClient, businessId: string, supplierId: string, receiptId: string, lines: { variantId: string; lotItemId: string | null; returnQty: number }[], excludeReturnId?: string) {
  const receipt = await tx.purchaseReceipt.findFirst({ where: { id: receiptId, businessId, supplierId, status: "RECEIVED" }, include: { purchaseReceiptItems: true } });
  if (!receipt) throw new HttpError(400, "Chọn phiếu nhận gốc còn hiệu lực, thuộc đúng NCC/cửa hàng.");
  const prior = await tx.vendorReturn.findMany({ where: { businessId, receiptId, status: "COMPLETED", ...(excludeReturnId ? { id: { not: excludeReturnId } } : {}) }, include: { vendorReturnItems: true } });
  const key = (line: { variantId: string; lotItemId: string | null }) => `${line.variantId}:${line.lotItemId ?? ""}`;
  const quantities = new Map<string, number>();
  for (const line of receipt.purchaseReceiptItems) quantities.set(key(line), (quantities.get(key(line)) ?? 0) + line.receivedQty);
  for (const line of [...prior.flatMap(r => r.vendorReturnItems), ...lines]) {
    const remaining = (quantities.get(key(line)) ?? 0) - line.returnQty;
    if (remaining < 0) throw new HttpError(400, "Hàng trả sai SKU/lô nguồn hoặc vượt lượng đã nhận còn được trả.");
    quantities.set(key(line), remaining);
  }
  return receipt;
}

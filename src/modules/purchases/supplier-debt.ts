import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";

type Db = Prisma.TransactionClient;
export async function lockSupplier(tx: Db, businessId: string, supplierId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM suppliers WHERE id = ${supplierId}::uuid AND business_id = ${businessId}::uuid FOR UPDATE`;
  if (!rows.length) throw new HttpError(404, "Không tìm thấy NCC trong cửa hàng.");
}

export function receiptBalance(total: Prisma.Decimal.Value, paid: Prisma.Decimal.Value, returned: Prisma.Decimal.Value = 0, creditIn: Prisma.Decimal.Value = 0, creditOut: Prisma.Decimal.Value = 0) {
  const net = new Prisma.Decimal(total).minus(paid).minus(returned).minus(creditIn).plus(creditOut);
  return { debtAmount: Prisma.Decimal.max(0, net).toFixed(2), payableAmount: Prisma.Decimal.max(0, net).toFixed(2),
    creditAmount: Prisma.Decimal.max(0, net.negated()).toFixed(2), netDebtAmount: net.toFixed(2),
    returnCreditAmount: new Prisma.Decimal(returned).toFixed(2), creditAppliedAmount: new Prisma.Decimal(creditIn).toFixed(2), creditTransferredAmount: new Prisma.Decimal(creditOut).toFixed(2) };
}

let cached: { value: boolean; until: number } | undefined;
export async function supplierLedgerReady() {
  if (cached && cached.until > Date.now()) return cached.value;
  const rows = await prisma.$queryRaw<{ table_name: string }[]>`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('supplier_payments', 'supplier_credit_transfers', 'supplier_debt_audits')`;
  const names = new Set(rows.map(row => row.table_name));
  const value = ["supplier_payments", "supplier_credit_transfers", "supplier_debt_audits"].every(name => names.has(name));
  cached = { value, until: Date.now() + (value ? 30000 : 3000) };
  return value;
}
export async function requireSupplierLedger() {
  if (!await supplierLedgerReady()) throw new HttpError(503, "Cần áp dụng migration công nợ và minh chứng NCC trước khi ghi giao dịch.");
}

/** Same signed balance for receipt, PO, supplier, payment and printed documents. */
export async function receiptBalances(tx: Db, businessId: string, rows: { id: string; status?: string; totalAmount: Prisma.Decimal; paidAmount: Prisma.Decimal }[], withTransfers = true) {
  const ids = rows.map(row => row.id);
  if (!ids.length) return new Map<string, ReturnType<typeof receiptBalance>>();
  const returns = await tx.vendorReturn.findMany({ where: { businessId, receiptId: { in: ids }, status: "COMPLETED" }, select: { receiptId: true, totalReturnValue: true } });
  const transfers = withTransfers ? await tx.supplierCreditTransfer.findMany({ where: { businessId, OR: [{ sourceReceiptId: { in: ids } }, { targetReceiptId: { in: ids } }] } }) : [];
  const returned = new Map<string, Prisma.Decimal>(), incoming = new Map<string, Prisma.Decimal>(), outgoing = new Map<string, Prisma.Decimal>();
  const add = (map: Map<string, Prisma.Decimal>, id: string, amount: Prisma.Decimal) => map.set(id, (map.get(id) ?? new Prisma.Decimal(0)).plus(amount));
  for (const row of returns) if (row.receiptId) add(returned, row.receiptId, row.totalReturnValue);
  for (const row of transfers) { add(incoming, row.targetReceiptId, row.amount); add(outgoing, row.sourceReceiptId, row.amount); }
  return new Map(rows.map(row => {
    return [row.id, row.status === "CANCELLED" ? receiptBalance(0, 0) : receiptBalance(row.totalAmount, row.paidAmount, returned.get(row.id) ?? 0, incoming.get(row.id) ?? 0, outgoing.get(row.id) ?? 0)];
  }));
}

export async function assertNoUnlinkedReturns(tx: Db, businessId: string, supplierId: string) {
  if (await tx.vendorReturn.count({ where: { businessId, supplierId, receiptId: null, status: "COMPLETED" } })) {
    throw new HttpError(409, "NCC có phiếu trả cũ chưa gắn phiếu nhận. Đối chiếu và liên kết nguồn trước khi thanh toán/bù trừ.");
  }
}

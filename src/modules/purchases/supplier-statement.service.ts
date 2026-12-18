import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { actor, atomic, ownerActor, supplierInBusiness } from "./purchases-transaction";
import { lockSupplier, receiptBalances, assertNoUnlinkedReturns, supplierLedgerReady } from "./supplier-debt";
import { money, object } from "./purchases.input";
import { requiredText } from "./purchase-evidence";
import { uuid } from "./purchases.query";
import { validateReturnSource } from "./vendor-return-source";

export async function supplierStatement(tx: Prisma.TransactionClient, businessId: string, supplierId: string, ledgerReady = true) {
  const supplier = await supplierInBusiness(tx, businessId, supplierId);
  const receipts = await tx.purchaseReceipt.findMany({ where: { businessId, supplierId, status: "RECEIVED" },
    include: { po: { select: { id: true, poCode: true } } }, orderBy: [{ receivedAt: "desc" }, { id: "desc" }] });
  const balances = await receiptBalances(tx, businessId, receipts, ledgerReady);
  const unlinkedReturns = await tx.vendorReturn.findMany({ where: { businessId, supplierId, receiptId: null, status: "COMPLETED" }, select: { id: true, returnCode: true, totalReturnValue: true, createdAt: true } });
  const sum = (values: Prisma.Decimal.Value[]) => values.reduce<Prisma.Decimal>((a, b) => a.plus(b), new Prisma.Decimal(0));
  const items = receipts.map(r => ({ id: r.id, receiptCode: r.receiptCode, po: r.po, receivedAt: r.receivedAt, totalAmount: r.totalAmount.toFixed(2), paidAmount: r.paidAmount.toFixed(2), ...balances.get(r.id)! }));
  const receiptDebt = sum(receipts.map(r => r.totalAmount.minus(r.paidAmount)));
  const linkedCredit = sum(items.map(r => r.returnCreditAmount));
  const unlinkedCredit = sum(unlinkedReturns.map(r => r.totalReturnValue));
  const net = sum(items.map(r => r.netDebtAmount)).minus(unlinkedCredit);
  const transfers = ledgerReady ? await tx.supplierCreditTransfer.findMany({ where: { businessId, supplierId }, orderBy: { createdAt: "desc" } }) : [];
  const audits = ledgerReady ? await tx.supplierDebtAudit.findMany({ where: { businessId, supplierId }, orderBy: { createdAt: "desc" }, take: 100 }) : [];
  const userIds = [...new Set([...transfers, ...audits].map(r => r.createdBy))];
  const users = userIds.length ? await tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true } }) : [];
  return { supplierId, supplierName: supplier.name, items, unlinkedReturns, supplierLedgerAvailable: ledgerReady, applied: false,
    transfers: transfers.map(r => ({ ...r, createdByName: users.find(u => u.id === r.createdBy)?.fullName ?? "Chưa rõ" })), audits: audits.map(r => ({ ...r, createdByName: users.find(u => u.id === r.createdBy)?.fullName ?? "Chưa rõ" })),
    payableAmount: sum(items.map(r => r.payableAmount)).toFixed(2), creditAmount: sum(items.map(r => r.creditAmount)).toFixed(2),
    unallocatedCreditAmount: unlinkedCredit.toFixed(2), storedDebtAmount: new Prisma.Decimal(supplier.debtAmount ?? 0).toFixed(2),
    receiptDebtAmount: receiptDebt.toFixed(2), vendorReturnCreditAmount: linkedCredit.plus(unlinkedCredit).toFixed(2),
    calculatedDebtAmount: net.toFixed(2), difference: net.minus(supplier.debtAmount ?? 0).toFixed(2),
    basis: "Received receipts minus posted payments and completed returns; credit transfers are explicit and net to zero. No opening debt or external adjustments.",
  };
}

export class SupplierStatementService {
  async linkReturn(businessId: string, authUserId: string, supplierId: string, value: unknown) {
    const supplier = uuid(supplierId, "supplierId"), body = object(value), returnId = uuid(body.returnId, "returnId"), receiptId = uuid(body.receiptId, "receiptId");
    const reason = requiredText(body.reason, "reason", 1000);
    return atomic(async tx => {
      const userId = await ownerActor(tx, businessId, authUserId);
      await lockSupplier(tx, businessId, supplier);
      const row = await tx.vendorReturn.findFirst({ where: { id: returnId, businessId, supplierId: supplier, status: "COMPLETED" }, include: { vendorReturnItems: true } });
      if (!row) throw new HttpError(404, "Không tìm thấy phiếu trả.");
      if (row.receiptId) {
        if (row.receiptId === receiptId) return { id: row.id, repeated: true };
        throw new HttpError(409, "Phiếu trả đã có nguồn; không thay liên kết của chứng từ đã ghi sổ.");
      }
      await validateReturnSource(tx, businessId, supplier, receiptId, row.vendorReturnItems, row.id);
      await tx.vendorReturn.update({ where: { id: row.id }, data: { receiptId } });
      await tx.supplierDebtAudit.create({ data: { businessId, supplierId: supplier, action: "LINK_LEGACY_RETURN", detail: { returnId, receiptId, reason }, createdBy: userId } });
      return { id: row.id, linked: true };
    });
  }
  async get(businessId: string, supplierId: string) {
    const id = uuid(supplierId, "supplierId"), ready = await supplierLedgerReady();
    return prisma.$transaction(tx => supplierStatement(tx, businessId, id, ready), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async transfer(businessId: string, authUserId: string, supplierId: string, value: unknown) {
    const id = uuid(supplierId, "supplierId"), body = object(value);
    const requestId = uuid(body.requestId, "requestId"), sourceReceiptId = uuid(body.sourceReceiptId, "sourceReceiptId"), targetReceiptId = uuid(body.targetReceiptId, "targetReceiptId");
    const amount = money(body.amount, "amount", 14), reason = requiredText(body.reason, "reason", 1000);
    if (sourceReceiptId === targetReceiptId || amount.lte(0)) throw new HttpError(400, "Chọn hai phiếu khác nhau và số bù trừ dương.");
    return atomic(async tx => {
      const userId = await ownerActor(tx, businessId, authUserId);
      await lockSupplier(tx, businessId, id);
      const prior = await tx.supplierCreditTransfer.findUnique({ where: { id: requestId } });
      if (prior) {
        if (prior.businessId !== businessId || prior.supplierId !== id || prior.sourceReceiptId !== sourceReceiptId || prior.targetReceiptId !== targetReceiptId || !prior.amount.eq(amount) || prior.reason !== reason || prior.createdBy !== userId) throw new HttpError(409, "Mã bù trừ đã được dùng cho nội dung khác.");
        return { ...prior, repeated: true };
      }
      await assertNoUnlinkedReturns(tx, businessId, id);
      const rows = await tx.purchaseReceipt.findMany({ where: { businessId, supplierId: id, id: { in: [sourceReceiptId, targetReceiptId] }, status: "RECEIVED" } });
      if (rows.length !== 2) throw new HttpError(400, "Hai phiếu phải cùng NCC, cửa hàng và còn hiệu lực.");
      const balances = await receiptBalances(tx, businessId, rows);
      if (body.expectedSourceCreditAmount !== balances.get(sourceReceiptId)!.creditAmount || body.expectedTargetPayableAmount !== balances.get(targetReceiptId)!.payableAmount) throw new HttpError(409, "Số dư nguồn/đích thay đổi sau khi xem. Tải lại đối chiếu trước khi bù trừ.");
      if (amount.gt(balances.get(sourceReceiptId)!.creditAmount) || amount.gt(balances.get(targetReceiptId)!.payableAmount)) throw new HttpError(409, "Số dư đã thay đổi hoặc bù trừ vượt tín dụng/nợ phiếu. Tải lại đối chiếu.");
      return tx.supplierCreditTransfer.create({ data: { id: requestId, businessId, supplierId: id, sourceReceiptId, targetReceiptId, amount, reason, createdBy: userId } });
    });
  }

  async reconcile(businessId: string, authUserId: string, supplierId: string, value?: unknown) {
    const id = uuid(supplierId, "supplierId"), body = value === undefined ? null : object(value);
    const ready = await supplierLedgerReady();
    return atomic(async tx => {
      const userId = body ? await ownerActor(tx, businessId, authUserId) : await actor(tx, authUserId);
      if (body) await lockSupplier(tx, businessId, id);
      const statement = await supplierStatement(tx, businessId, id, ready);
      if (body) {
        if (!ready) throw new HttpError(503, "Cần cập nhật CSDL công nợ.");
        const reason = requiredText(body.reason, "reason", 1000);
        if (body.apply !== true || body.expectedDebtAmount !== statement.storedDebtAmount || body.expectedCalculatedDebtAmount !== statement.calculatedDebtAmount) throw new HttpError(409, "Số dư/chứng từ thay đổi sau khi xem trước. Đối chiếu lại.");
        await assertNoUnlinkedReturns(tx, businessId, id);
        if (new Prisma.Decimal(statement.calculatedDebtAmount).abs().gte("1000000000000")) throw new HttpError(400, "Số dư NCC vượt độ chính xác được hỗ trợ.");
        await tx.supplierDebtAudit.create({ data: { businessId, supplierId: id, createdBy: userId, action: "RECONCILE", detail: { before: statement.storedDebtAmount, after: statement.calculatedDebtAmount, reason } } });
        await tx.supplier.update({ where: { id }, data: { debtAmount: new Prisma.Decimal(statement.calculatedDebtAmount) } });
      }
      return { ...statement, applied: Boolean(body) };
    });
  }
}
export const supplierStatementService = new SupplierStatementService();

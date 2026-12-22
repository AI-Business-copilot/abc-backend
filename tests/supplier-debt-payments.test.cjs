const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
const { randomUUID } = require("node:crypto");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const D = v => new Prisma.Decimal(v);
const businessId = randomUUID(), supplierId = randomUUID(), userId = randomUUID(), receiptId = randomUUID(), otherReceiptId = randomUUID(), variantId = randomUUID(), lotId = randomUUID(), shiftId = randomUUID();
let state;
function clone(v) {
  if (Prisma.Decimal.isDecimal(v)) return D(v);
  if (v instanceof Date) return new Date(v);
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v;
}
function matches(row, where = {}) {
  return Object.entries(where).every(([k, v]) => {
    if (v === undefined) return true;
    if (k === "OR") return v.some(w => matches(row, w));
    if (v && typeof v === "object") {
      if (v.in) return v.in.includes(row[k]);
      if ("not" in v) return row[k] !== v.not;
    }
    return row[k] === v;
  });
}
const tx = {
  $queryRaw: async (parts) => String(parts).includes("information_schema") ? ["supplier_payments", "supplier_credit_transfers", "supplier_debt_audits"].map(table_name => ({ table_name })) : [{ id: supplierId }],
  user: { findUnique: async () => ({ id: userId, status: "ACTIVE" }), findMany: async () => [{ id: userId, fullName: "Owner" }] },
  businessMembership: { findFirst: async () => state.owner ? { id: userId } : null },
  supplier: { findFirst: async ({ where }) => matches(state.supplier, where) ? clone(state.supplier) : null, update: async ({ data }) => Object.assign(state.supplier, data) },
  purchaseReceipt: {
    findFirst: async ({ where }) => clone(state.receipts.find(r => matches(r, where)) ?? null),
    findMany: async ({ where }) => clone(state.receipts.filter(r => matches(r, where))),
    update: async ({ where, data }) => Object.assign(state.receipts.find(r => r.id === where.id), data),
  },
  vendorReturn: {
    create: async ({ data }) => { const row = { id: randomUUID(), ...data, vendorReturnItems: [] }; state.returns.push(row); return row; },
    findFirst: async ({ where }) => clone(state.returns.find(r => matches(r, where)) ?? null),
    findMany: async ({ where }) => clone(state.returns.filter(r => matches(r, where))),
    count: async ({ where }) => state.returns.filter(r => matches(r, where)).length,
    update: async ({ where, data }) => Object.assign(state.returns.find(r => r.id === where.id), data),
  },
  supplierCreditTransfer: {
    findUnique: async ({ where }) => clone(state.transfers.find(r => r.id === where.id) ?? null),
    findMany: async ({ where }) => clone(state.transfers.filter(r => matches(r, where))),
    count: async ({ where }) => state.transfers.filter(r => matches(r, where)).length,
    create: async ({ data }) => { const row = { createdAt: new Date(), ...data }; state.transfers.push(row); return row; },
  },
  supplierDebtAudit: { findFirst: async ({ where }) => clone(state.audits.find(a => matches(a, where)) ?? null), findMany: async () => clone(state.audits), create: async ({ data }) => { state.audits.push(data); return data; } },
  supplierPayment: {
    findFirst: async ({ where }) => clone(state.payments.find(p => matches(p, where)) ?? null),
    findMany: async ({ where }) => clone(state.payments.filter(p => matches(p, where))),
    create: async ({ data }) => { const row = { id: randomUUID(), status: "POSTED", createdAt: new Date(), ...data }; state.payments.push(row); return row; },
    update: async ({ where, data }) => Object.assign(state.payments.find(p => p.id === where.id), data),
  },
  cashShift: { findFirst: async () => state.shiftOpen ? { id: shiftId, openingCash: state.cash, openedAt: new Date(Date.now() - 3600000) } : null },
  cashTransaction: {
    findFirst: async ({ where }) => clone(state.cashTransactions.find(p => matches(p, where)) ?? null),
    findMany: async ({ where }) => clone(state.cashTransactions.filter(p => matches(p, where))),
    create: async ({ data }) => { const row = { id: randomUUID(), ...data }; state.cashTransactions.push(row); return row; },
  },
  cashVoucher: { create: async ({ data }) => { const row = { id: randomUUID(), status: "COMPLETED", ...data }; state.vouchers.push(row); return row; }, update: async ({ where, data }) => Object.assign(state.vouchers.find(v => v.id === where.id), data) },
  vendorReturnItem: { create: async ({ data }) => { state.returns.find(r => r.id === data.returnId).vendorReturnItems.push(data); return data; } },
  purchaseReceiptItem: { findFirst: async () => ({ actualCost: D(100) }) },
  inventoryCostEvent: { create: async ({ data }) => { (state.costEvents ??= []).push(data); return data; } },
  productVariant: { update: async ({ data }) => { state.costPrice = data.costPrice; return data; }, findFirst: async () => ({ id: variantId, costPrice: state.costPrice ?? D(100), isLockedForAudit: false }) },
  productLotItem: { findFirst: async () => ({ id: lotId, isLockedForAudit: false }), findUnique: async () => null },
  inventoryBalance: { aggregate: async () => ({ _sum: { quantityOnHand: state.stock, damagedQuantity: 0, heldQuantity: 0 } }), findFirst: async () => ({ id: "balance", quantityOnHand: state.stock, damagedQuantity: 0 }), update: async ({ data }) => { if (typeof data.quantityOnHand === "number") state.stock = data.quantityOnHand; } },
  inventoryLedger: { create: async ({ data }) => { state.ledger.push(data); return data; } },
};
const db = { ...tx, $transaction: async (work) => { const before = clone(state); try { return await work(tx); } catch (e) { state = before; throw e; } } };
const path = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[path] = { id: path, filename: path, loaded: true, exports: { prisma: db } };
const { receiptBalance, receiptBalances } = require("../src/modules/purchases/supplier-debt.ts");
const { PurchasesWriteService } = require("../src/modules/purchases/purchases-write.service.ts");
const { PurchasesPaymentsService } = require("../src/modules/purchases/purchases-payments.service.ts");
const { SupplierStatementService } = require("../src/modules/purchases/supplier-statement.service.ts");
const { validateReturnSource } = require("../src/modules/purchases/vendor-return-source.ts");
const { VendorReturnsService } = require("../src/modules/vendor-returns/vendor-returns.service.ts");
const write = new PurchasesWriteService(), payments = new PurchasesPaymentsService(), statements = new SupplierStatementService();
const evidence = [{ id: randomUUID(), name: "proof.png", size: 100, sha256: "a".repeat(64), mimeType: "image/png", uploadedAt: new Date().toISOString(), storagePath: "private-proof" }];
const body = (amount = "300000", method = "BANK_TRANSFER") => ({ paidAmount: String(400000 + Number(amount)), expectedPaidAmount: "400000", paymentRequestId: randomUUID(), paidAt: new Date().toISOString(), paymentMethod: method, paymentReference: "TX-001", recipient: "Supplier representative", ...(method === "BANK_TRANSFER" ? { bankSource: "Bank · 1234" } : {}) });
beforeEach(() => {
  state = { owner: true, supplier: { id: supplierId, businessId, name: "Supplier A", debtAmount: D(300000) },
    receipts: [{ id: receiptId, supplierId, businessId, status: "RECEIVED", receiptCode: "PR-01", po: { id: randomUUID(), poCode: "PO-01" }, receivedAt: new Date(Date.now() - 7200000), totalAmount: D(1000000), paidAmount: D(400000), paymentCount: 1,
      purchaseReceiptItems: [{ variantId, lotItemId: lotId, receivedQty: 10 }] }],
    returns: [{ id: randomUUID(), businessId, supplierId, receiptId, status: "COMPLETED", totalReturnValue: D(300000), vendorReturnItems: [{ variantId, lotItemId: lotId, returnQty: 3 }] }],
    transfers: [], audits: [], payments: [], cashTransactions: [], vouchers: [], ledger: [], stock: 10, cash: D(1000000), shiftOpen: true };
});
test("shared balances preserve cents, completed returns, excess credits and transfer conservation", async () => {
  assert.equal(receiptBalance("1.01", ".40", ".30").payableAmount, "0.31");
  assert.equal(receiptBalance(100, 100, 30).creditAmount, "30.00");
  state.returns.push({ businessId, receiptId, status: "CANCELLED", totalReturnValue: D(100000) });
  assert.equal((await receiptBalances(tx, businessId, state.receipts)).get(receiptId).debtAmount, "300000.00");
  const data = await statements.get(businessId, supplierId);
  assert.equal(data.calculatedDebtAmount, "300000.00"); assert.equal(data.items[0].debtAmount, data.payableAmount);
});
test("bank payment without a named recipient requires evidence and retries record once without a cash shift", async () => {
  state.shiftOpen = false;
  const request = body();
  delete request.recipient;
  await assert.rejects(write.updatePayment(businessId, "auth", receiptId, request), e => e.statusCode === 400);
  assert.equal(state.payments.length, 0);
  await write.updatePayment(businessId, "auth", receiptId, request, evidence);
  await write.updatePayment(businessId, "auth", receiptId, request, evidence);
  assert.equal(state.cashTransactions.length, 0); assert.equal(state.vouchers.length, 1); assert.equal(state.vouchers[0].fundType, "BANK");
  assert.equal(state.payments.length, 1); assert.equal(state.receipts[0].paidAmount.toFixed(2), "700000.00"); assert.equal(state.supplier.debtAmount.toFixed(2), "0.00");
  assert.equal(state.payments[0].recipient, null); assert.equal(state.vouchers[0].recipientOrPayer, null);
  const history = await payments.history(businessId, receiptId);
  assert.equal(history.items[0].evidenceCount, 1); assert.equal("evidence" in history.items[0], false);
  assert.equal(history.items[0].recipient, null);
  assert.equal(history.untrackedPaidAmount, "400000.00"); // No invented old payment/evidence.
});
test("cash insufficiency rolls back receipt, canonical payment and both projections", async () => {
  const request = body("300000", "CASH");
  delete request.recipient;
  state.cash = D(100);
  await assert.rejects(write.updatePayment(businessId, "auth", receiptId, request), e => e.statusCode === 409);
  assert.equal(state.receipts[0].paidAmount.toFixed(2), "400000.00"); assert.equal(state.payments.length + state.cashTransactions.length + state.vouchers.length, 0);
  state.cash = D(300000);
  await write.updatePayment(businessId, "auth", receiptId, request);
  await write.updatePayment(businessId, "auth", receiptId, request);
  assert.equal(state.cashTransactions.length, 1); assert.equal(state.vouchers.length, 1); assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].recipient, null); assert.equal(state.cashTransactions[0].recipientOrPayer, null);
});

test("cash outside a shift pays once without opening or debiting a register and reverses without touching it", async () => {
  state.shiftOpen = false; state.cash = D(0);
  const request = { ...body("300000", "CASH"), cashSource: "OUTSIDE_SHIFT" };
  await assert.rejects(write.updatePayment(businessId, "auth", receiptId, { ...request, cashSource: "INVALID" }), e => e.statusCode === 400);
  await write.updatePayment(businessId, "auth", receiptId, request);
  await write.updatePayment(businessId, "auth", receiptId, request);
  assert.equal(state.payments.length, 1); assert.equal(state.vouchers.length, 1);
  assert.equal(state.payments[0].cashTransactionId, null);
  assert.equal("cashSource" in state.payments[0], false);
  assert.equal(state.vouchers[0].fundType, "CASH");
  assert.match(state.vouchers[0].notes, /ngoài ca/);
  assert.equal(state.cashTransactions.length, 0); assert.equal(state.cash.toFixed(2), "0.00");
  assert.equal(state.supplier.debtAmount.toFixed(2), "0.00");
  assert.equal((await payments.history(businessId, receiptId)).items[0].cashSource, "OUTSIDE_SHIFT");
  await assert.rejects(write.updatePayment(businessId, "auth", receiptId, { ...request, cashSource: "SHIFT" }), e => e.statusCode === 409);
  await payments.reverse(businessId, "auth", state.payments[0].id, { reason: "Wrong amount recorded" });
  await payments.reverse(businessId, "auth", state.payments[0].id, { reason: "Wrong amount recorded" });
  assert.equal(state.cashTransactions.length, 0); assert.equal(state.vouchers[0].status, "CANCELLED");
  assert.equal(state.supplier.debtAmount.toFixed(2), "300000.00");
});
test("net debt, unresolved returns, foreign business and persisted owner membership are enforced", async () => {
  await assert.rejects(write.updatePayment(businessId, "auth", receiptId, body("300001", "CASH")), e => e.statusCode === 400);
  state.returns.push({ businessId, supplierId, receiptId: null, status: "COMPLETED", totalReturnValue: D(1) });
  await assert.rejects(write.updatePayment(businessId, "auth", receiptId, body("1", "CASH")), e => e.statusCode === 409);
  state.owner = false;
  await assert.rejects(write.updatePayment(businessId, "auth", receiptId, body("1", "CASH")), e => e.statusCode === 403);
  state.owner = true;
  await assert.rejects(write.updatePayment(randomUUID(), "auth", receiptId, body("1", "CASH")), e => e.statusCode === 404);
});
test("bank reversal keeps original evidence, restores debt and cancels its projection once", async () => {
  await write.updatePayment(businessId, "auth", receiptId, body(), evidence);
  const p = state.payments[0];
  await payments.reverse(businessId, "auth", p.id, { reason: "Recorded against wrong receipt" });
  await payments.reverse(businessId, "auth", p.id, { reason: "Recorded against wrong receipt" });
  assert.equal(state.payments[0].status, "REVERSED"); assert.equal(state.payments[0].evidence.length, 1);
  assert.equal(state.payments[0].recipient, "Supplier representative");
  assert.equal(state.vouchers[0].status, "CANCELLED"); assert.equal(state.receipts[0].paidAmount.toFixed(2), "400000.00"); assert.equal(state.supplier.debtAmount.toFixed(2), "300000.00");
  assert.equal(state.receipts[0].paymentCount, 1);
});
test("cash reversal requires the original open shift and retains one linked correction", async () => {
  const request = body("300000", "CASH");
  await write.updatePayment(businessId, "auth", receiptId, request);
  state.shiftOpen = false;
  await assert.rejects(payments.reverse(businessId, "auth", state.payments[0].id, { reason: "Wrong amount" }), e => e.statusCode === 409);
  state.shiftOpen = true;
  await payments.reverse(businessId, "auth", state.payments[0].id, { reason: "Wrong amount" });
  assert.equal(state.cashTransactions.length, 2); assert.equal(state.cashTransactions[1].transactionType, "IN");
  await write.updatePayment(businessId, "auth", receiptId, request);
  assert.equal(state.cashTransactions.length, 2); assert.equal(state.receipts[0].paidAmount.toFixed(2), "400000.00");
});
test("explicit credit transfer moves available credit to another receipt without moving money or net supplier debt", async () => {
  state.receipts[0].paidAmount = D(1000000); state.receipts.push({ ...clone(state.receipts[0]), id: otherReceiptId, receiptCode: "PR-02", totalAmount: D(500000), paidAmount: D(0) });
  const request = { requestId: randomUUID(), sourceReceiptId: receiptId, targetReceiptId: otherReceiptId, amount: "200000", expectedSourceCreditAmount: "300000.00", expectedTargetPayableAmount: "500000.00", reason: "Owner agrees to offset credit" };
  const before = await statements.get(businessId, supplierId);
  await statements.transfer(businessId, "auth", supplierId, request); await statements.transfer(businessId, "auth", supplierId, request);
  const after = await statements.get(businessId, supplierId);
  assert.equal(after.calculatedDebtAmount, before.calculatedDebtAmount); assert.equal(after.items.find(r => r.id === receiptId).creditAmount, "100000.00");
  assert.equal(after.items.find(r => r.id === otherReceiptId).debtAmount, "300000.00"); assert.equal(state.transfers.length, 1); assert.equal(state.vouchers.length, 0);
  await assert.rejects(statements.transfer(businessId, "auth", supplierId, { ...request, requestId: randomUUID(), amount: "100001" }), e => e.statusCode === 409);
});
test("source validation rejects wrong SKU/lot and combined quantities above unreturned receipt quantity", async () => {
  await validateReturnSource(tx, businessId, supplierId, receiptId, [{ variantId, lotItemId: lotId, returnQty: 7 }]);
  for (const lines of [[{ variantId: randomUUID(), lotItemId: lotId, returnQty: 1 }], [{ variantId, lotItemId: randomUUID(), returnQty: 1 }], [{ variantId, lotItemId: lotId, returnQty: 4 }, { variantId, lotItemId: lotId, returnQty: 4 }]]) {
    await assert.rejects(validateReturnSource(tx, businessId, supplierId, receiptId, lines), e => e.statusCode === 400);
  }
});
test("linking a legacy return preserves net debt and writes an audit instead of inventing a source", async () => {
  state.returns[0].receiptId = null;
  const before = await statements.get(businessId, supplierId);
  assert.equal(before.unlinkedReturns.length, 1);
  await statements.linkReturn(businessId, "auth", supplierId, { returnId: state.returns[0].id, receiptId, reason: "Checked delivery slip" });
  const after = await statements.get(businessId, supplierId);
  assert.equal(after.calculatedDebtAmount, before.calculatedDebtAmount); assert.equal(after.unlinkedReturns.length, 0); assert.equal(state.audits[0].action, "LINK_LEGACY_RETURN");
});
test("a vendor-return retry reduces stock and supplier/receipt debt once, with exact cents", async () => {
  state.supplier.isActive = true;
  const service = new VendorReturnsService();
  const input = { requestId: randomUUID(), supplierId, receiptId, items: [{ variantId, lotItemId: lotId, returnQty: 2, returnUnitPrice: 0.31 }] };
  await service.createReturn(businessId, userId, input);
  const repeated = await service.createReturn(businessId, userId, input);
  assert.equal(repeated.repeated, true); assert.equal(state.stock, 8); assert.equal(state.ledger.length, 1);
  assert.equal(state.ledger[0].totalCostValue.toFixed(2), "-200.00");
  assert.equal(state.costEvents.length, 1);
  assert.equal(state.supplier.debtAmount.toFixed(2), "299999.38");
  assert.equal((await receiptBalances(tx, businessId, state.receipts)).get(receiptId).debtAmount, "299999.38");
  await assert.rejects(service.createReturn(businessId, userId, { ...input, items: [{ ...input.items[0], returnQty: 1 }] }), e => e.statusCode === 409);
});

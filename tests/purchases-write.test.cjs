const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const { orderInput, receiptInput, purchaseAmount } = require("../src/modules/purchases/purchases.input.ts");
const D = (v) => new Prisma.Decimal(v);
// Lot dates must be in the future relative to the clock, since receiving rejects expired lots.
const FUTURE_LOT_DATE = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const businessId = "11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";
const variantId = "33333333-3333-4333-8333-333333333333";
const itemId = "44444444-4444-4444-8444-444444444444";
const supplierId = "55555555-5555-4555-8555-555555555555";
const calls = [];
let state;
let conflicts;
function clone(value) {
  if (Prisma.Decimal.isDecimal(value)) return D(value);
  if (value instanceof Date) return new Date(value);
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)]));
  return value;
}
const tx = {
  businessMembership: { findFirst: async () => state.owner === false ? null : { id } },
  $queryRaw: async () => [{ id: "44444444-4444-4444-8444-444444444444" }],
  cashShift: { findFirst: async () => state.shift },
  supplierCreditTransfer: { findMany: async () => state.transfers ?? [] },
  supplierPayment: { findFirst: async ({ where }) => state.payments.find(p => p.paymentRequestId === where.paymentRequestId) ?? null, create: async ({ data }) => { const p = { id: require("node:crypto").randomUUID(), status: "POSTED", ...data }; state.payments.push(p); return p; } },
  cashVoucher: { create: async ({ data }) => { const v = { id: require("node:crypto").randomUUID(), ...data }; state.vouchers.push(v); return v; } },
  vendorReturn: { count: async () => state.unlinkedReturns ?? 0, findMany: async () => state.returnCredit ? [{ receiptId: state.receipt.id, totalReturnValue: state.returnCredit }] : [], aggregate: async () => ({ _sum: { totalReturnValue: state.returnCredit ?? D(0) } }) },
  cashTransaction: { findMany: async () => state.cashPayments, findFirst: async ({ where }) => state.payments.find(p => p.paymentRequestId === where.paymentRequestId) ?? null, create: async ({ data }) => { const p = { id: require("node:crypto").randomUUID(), ...data }; state.cashPayments.push(p); return p; } },
  user: { findUnique: async () => ({ id: "actor", status: "ACTIVE" }) },
  supplier: {
    findFirst: async ({ where }) => { calls.push(["supplierScope", where]); return state.supplier; },
    update: async ({ data }) => Object.assign(state.supplier, data),
    create: async ({ data }) => ({ id: supplierId, ...data }),
  },
  supplierProduct: { findMany: async () => [{ variantId, minOrderQty: 1, orderMultiple: 1, isActive: true }] },
  supplierReturnPolicy: { findMany: async () => state.policies ?? [] },
  inventoryCostEvent: { create: async ({ data }) => { (state.costEvents ??= []).push(data); return data; } },
  productVariant: {
    findFirst: async () => state.variant,
    findMany: async ({ where }) => { calls.push(["variantScope", where]); return [state.variant]; },
    update: async ({ data }) => Object.assign(state.variant, data),
  },
  purchaseOrder: {
    findFirst: async ({ where }) => { calls.push(["orderScope", where]); return clone(state.order); },
    create: async ({ data }) => ({ id, ...data }),
    update: async ({ data }) => Object.assign(state.order, data),
  },
  purchaseOrderItem: { update: async ({ data }) => { state.order.purchaseOrderItems[0].receivedQty += data.receivedQty.increment; } },
  purchaseReceipt: {
    create: async ({ data }) => {
      if (state.codes.includes(data.receiptCode)) throw Object.assign(new Error("duplicate"), { code: "P2002" });
      state.codes.push(data.receiptCode);
      state.receipt = { id, ...data };
      return state.receipt;
    },
    findFirst: async ({ where, include }) => { calls.push(["receiptScope", where]); return include?.po && state.receipt ? { ...state.receipt, po: clone(state.order), purchaseReceiptItems: clone(state.items) } : state.receipt; },
    findUniqueOrThrow: async () => ({ ...state.receipt,
      business: { name: "Cửa hàng A", address: "Địa chỉ cửa hàng", phone: "0901234567" },
      supplier: clone(state.supplier), createdByUser: { fullName: "Người nhận" }, po: { poCode: "PO-001" },
      purchaseReceiptItems: state.items.filter(item => item.receiptId === state.receipt.id).map((item, index) => ({
        id: `receipt-item-${index}`, ...clone(item), variant: clone(state.variant),
        lotItem: item.lotItemId ? { ...state.lotItem, lot: state.lot } : null,
      })),
    }),
    update: async ({ data }) => Object.assign(state.receipt, data),
  },
  productLot: {
    findUnique: async () => state.lot,
    create: async ({ data }) => (state.lot = { id: "lot", ...data }),
  },
  productLotItem: {
    // generateLotItemBarcode hỏi mã lớn nhất đang có để cấp số kế tiếp.
    findFirst: async () => state.lotItem?.barcode ? { barcode: state.lotItem.barcode } : null,
    findUnique: async () => state.lotItem,
    findFirst: async () => null,
    create: async ({ data }) => (state.lotItem = { id: "lot-item", ...data }),
  },
  inventoryBalance: {
    aggregate: async () => ({ _sum: { quantityOnHand: state.quantity } }),
    findFirst: async () => state.balance,
    create: async ({ data }) => { state.balance = { id: "balance", ...data }; state.quantity += data.quantityOnHand; },
    update: async ({ data }) => { state.quantity += data.quantityOnHand.increment; state.balance.quantityOnHand += data.quantityOnHand.increment; },
  },
  purchaseReceiptItem: { create: async ({ data }) => state.items.push(data) },
  inventoryLedger: { create: async ({ data }) => state.ledger.push(data) },
};
const db = {
  supplier: tx.supplier,
  $transaction: async (work, options) => {
    assert.equal(options.isolationLevel, "Serializable");
    const snapshot = clone(state);
    try {
      const result = await work(tx);
      if (conflicts-- > 0) throw Object.assign(new Error("conflict"), { code: "P2034" });
      return result;
    } catch (err) { state = snapshot; throw err; }
  },
};
const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: db } };
const { PurchasesWriteService } = require("../src/modules/purchases/purchases-write.service.ts");
const service = new PurchasesWriteService();
const payment = (paidAmount, expectedPaidAmount = "0", paymentRequestId = require("node:crypto").randomUUID()) => ({ paidAmount, expectedPaidAmount, paymentRequestId, paidAt: new Date().toISOString(), paymentMethod: "CASH", recipient: "Receiver", paymentReference: "BR-001" });
const units = (purchaseQty = 2, unitsPerPurchase = 7, purchasePrice = "100") => ({ purchaseUnit: "Thùng", purchaseQty, unitsPerPurchase, purchasePrice });
const receive = (extra = {}) => ({ initialPayment: { paidAt: new Date().toISOString(), paymentReference: "BR-INITIAL" }, deliveryReference: "Delivery test evidence", receiptCode: "PR-001", paidAmount: "10.00", items: [{ poItemId: itemId, receivedQty: 2, actualCost: "20.00" }], ...extra });

test("photo-only receiving persists verified metadata atomically and rejects JSON-only pretend attachments", async () => {
  const photo = { name: "delivery.png", size: 100, sha256: "a".repeat(64), id, storagePath: `purchase-receipts/${businessId}/${id}/photo.png`, mimeType: "image/png", uploadedAt: new Date().toISOString() };
  const payload = receive({ deliveryReference: null, photoManifest: [{ name: photo.name, size: photo.size, sha256: photo.sha256 }], initialPayment: { paidAt: new Date().toISOString(), evidencePhotoHashes: [photo.sha256] } });
  await assert.rejects(service.receiveOrder(businessId, "auth", id, payload), error => error.statusCode === 400);
  assert.equal(state.receipt, null);
  conflicts = 1;
  await service.receiveOrder(businessId, "auth", id, payload, undefined, [photo]);
  assert.deepEqual(state.receipt.documentSnapshot.evidencePhotos, [photo]);
  assert.equal(state.receipt.deliveryReference, null);
  assert.equal(state.quantity, 12);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].recipient, null);
  assert.equal(state.payments[0].paymentReference, null);
  assert.equal(state.payments[0].evidence[0].sha256, photo.sha256);
});
test("a full-on-receipt bank payment commits verified proof and stock together without a cash shift", async () => {
  state.order.paymentPolicy = "FULL_ON_RECEIPT"; state.order.maxPayments = null; state.shift = null;
  const photo = { name: "bank.png", size: 100, sha256: "b".repeat(64), id, storagePath: `purchase-receipts/${businessId}/${id}/bank.png`, mimeType: "image/png", uploadedAt: new Date().toISOString() };
  const input = receive({ paidAmount: "40", photoManifest: [{ name: photo.name, size: photo.size, sha256: photo.sha256 }], initialPayment: { paidAt: new Date().toISOString(), paymentMethod: "BANK_TRANSFER", paymentReference: "TX-INITIAL", bankSource: "Bank 1234", evidencePhotoHashes: [photo.sha256] } });
  await assert.rejects(service.receiveOrder(businessId, "auth", id, input), e => e.statusCode === 400);
  await service.receiveOrder(businessId, "auth", id, input, undefined, [photo]);
  assert.equal(state.quantity, 12); assert.equal(state.cashPayments.length, 0); assert.equal(state.vouchers[0].fundType, "BANK");
  assert.equal(state.payments[0].recipient, null);
  assert.equal(state.payments[0].evidence[0].storagePath, photo.storagePath); assert.equal(state.supplier.debtAmount.toFixed(2), "0.00");
});
beforeEach(() => {
  calls.length = 0; conflicts = 0;
  state = {
    supplier: { id: supplierId, name: "NCC ban đầu", supplierCode: "NCC-1", phone: "0909999999", address: "Địa chỉ NCC", taxCode: null, contactPerson: "Người giao", isActive: true, debtAmount: D(0) },
    order: { id, supplierId, status: "ORDERED", purchaseOrderItems: [{ id: itemId, variantId, orderedQty: 5, receivedQty: 0, unitPrice: D(20) }] },
    variant: { id: variantId, sku: "SKU-1", barcode: null, isActive: true, costPrice: D(10), template: { name: "Sản phẩm ban đầu", unitOfMeasure: "Hộp", hasLotTracking: false } },
    quantity: 10, balance: { id: "balance", quantityOnHand: 10 }, lot: null, receipt: null, items: [], ledger: [], codes: [],
    shift: { id, openingCash: D("9999999999.99") }, payments: [], cashPayments: [], vouchers: [],
  };
});

test("one SKU orders and receives two packages plus loose units with exact totals", async () => {
  const item = { variantId, ...units(2, 20, "2700000"), extraQty: 3, extraPrice: "135000" };
  const created = await service.createOrder(businessId, "auth", { poCode: "PO-MIXED", supplierId, expectedDeliveryDate: "2099-12-31", items: [item] });
  const saved = created.purchaseOrderItems.create[0];
  assert.equal(saved.orderedQty, 43);
  assert.equal(saved.extraQty, 3);
  assert.equal(purchaseAmount(saved, saved.orderedQty, saved.unitPrice).toFixed(2), "5805000.00");
  assert.equal(state.quantity, 10);
  Object.assign(state.order.purchaseOrderItems[0], saved);
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "0", items: [
    { poItemId: itemId, ...units(2, 20, "2700000") },
    { poItemId: itemId, receivedQty: 3, actualCost: "135000" },
  ] }));
  assert.equal(state.quantity, 53);
  assert.equal(state.order.purchaseOrderItems[0].receivedQty, 43);
  assert.equal(state.order.status, "COMPLETED");
  assert.equal(state.receipt.totalAmount.toFixed(2), "5805000.00");
  assert.equal(state.supplier.debtAmount.toFixed(2), "5805000.00");
  assert.equal(state.items.length, 2);
  assert.equal(state.ledger.reduce((sum, row) => sum.plus(row.totalCostValue), D(0)).toFixed(2), "5805000.00");
});

test("extra units validate their price, conversion, quantity and allow an extra-only order", () => {
  const body = { poCode: "PO-MIXED", supplierId, expectedDeliveryDate: "2099-12-31" };
  const item = { variantId, ...units(2), extraQty: 3, extraPrice: "15" };
  for (const patch of [{ extraQty: 0 }, { extraQty: 1.5 }, { extraPrice: undefined }, { extraPrice: "-1" }, { orderedQty: 14 }, { extraQty: 2147483647 }]) {
    assert.throws(() => orderInput({ ...body, items: [{ ...item, ...patch }] }));
  }
  const mixed = orderInput({ ...body, items: [item] }).items[0];
  assert.equal(mixed.orderedQty, 17);
  assert.equal(purchaseAmount(mixed, 17, mixed.unitPrice).toFixed(2), "245.00");
  const looseOnly = orderInput({ ...body, items: [{ ...item, purchaseQty: 0 }] }).items[0];
  assert.equal(looseOnly.orderedQty, 3);
  assert.equal(purchaseAmount(looseOnly, 3, looseOnly.unitPrice).toFixed(2), "45.00");
  assert.throws(() => orderInput({ ...body, items: [{ variantId, orderedQty: 3, unitPrice: "15", extraQty: 3, extraPrice: "15" }] }));
  assert.throws(() => receiptInput(receive({ items: [{ poItemId: itemId, ...units(2), extraQty: 3, extraPrice: "15" }] })));
});

test("validates quantities, decimal precision, dates and duplicate order SKU", () => {
  const input = { poCode: "PO-1", supplierId, expectedDeliveryDate: "2099-12-31", items: [{ variantId, orderedQty: 2, unitPrice: "10.00" }] };
  assert.equal(orderInput(input).items[0].unitPrice.toFixed(2), "10.00");
  for (const orderedQty of [0, -1, 1.5, "2", 2147483648]) assert.throws(() => orderInput({ ...input, items: [{ ...input.items[0], orderedQty }] }));
  assert.throws(() => orderInput({ ...input, items: [...input.items, ...input.items] }));
  assert.throws(() => receiptInput(receive({ paidAmount: "40.01" })));
  assert.throws(() => receiptInput(receive({ items: [{ poItemId: itemId, receivedQty: 1, actualCost: "1.001" }] })));
  assert.throws(() => orderInput({ ...input, orderDate: "2026-02-30" }));
});

test("create PO requires delivery date and rejects delivery before order without writes", async () => {
  const input = { poCode: "PO-DELIVERY", supplierId, orderDate: "2099-12-30", items: [{ variantId, orderedQty: 1, unitPrice: "20" }] };
  for (const expectedDeliveryDate of [undefined, null, ""]) {
    await assert.rejects(service.createOrder(businessId, "auth", { ...input, expectedDeliveryDate }), (err) => err.statusCode === 400 && /Vui lòng chọn ngày giao dự kiến/.test(err.message));
  }
  await assert.rejects(service.createOrder(businessId, "auth", { ...input, expectedDeliveryDate: "2099-12-29" }), (err) => err.statusCode === 400 && /không được trước ngày đặt/.test(err.message));
  assert.equal(calls.length, 0);
  assert.equal(orderInput({ ...input, expectedDeliveryDate: "2099-12-30" }).expectedDeliveryDate.toISOString().slice(0, 10), "2099-12-30");
});

test("create PO rejects past dates using the Vietnam calendar day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-01T18:00:00Z") });
  const input = { poCode: "PO-DATE", supplierId, expectedDeliveryDate: "2026-11-03", items: [{ variantId, orderedQty: 1, unitPrice: "20" }] };
  await assert.rejects(service.createOrder(businessId, "auth", { ...input, orderDate: "2026-11-01" }), (err) => err.status === 400 || err.statusCode === 400);
  assert.equal(calls.length, 0);
  for (const orderDate of ["2026-11-02", "2026-11-03"]) {
    const row = await service.createOrder(businessId, "auth", { ...input, orderDate });
    assert.equal(row.orderDate.toISOString().slice(0, 10), orderDate);
  }
  const row = await service.createOrder(businessId, "auth", input);
  assert.equal(row.orderDate.toISOString().slice(0, 10), "2026-11-02");
});

test("create PO scopes supplier and SKU, records actor and leaves stock unchanged", async () => {
  const row = await service.createOrder(businessId, "auth", { poCode: "PO-1", supplierId, expectedDeliveryDate: "2099-12-31", items: [{ variantId, orderedQty: 5, unitPrice: "20" }] });
  assert.equal(row.businessId, businessId); assert.equal(row.createdBy, "actor"); assert.equal(row.status, "DRAFT");
  assert.equal(calls[0][1].businessId, businessId); assert.equal(calls[1][1].businessId, businessId);
  assert.equal(state.quantity, 10); assert.equal(state.ledger.length, 0);
});

test("receiving updates stock, ledger, weighted cost, partial PO and supplier debt", async () => {
  await service.receiveOrder(businessId, "auth", id, receive());
  assert.equal(state.quantity, 12); assert.equal(state.variant.costPrice.toFixed(2), "11.67");
  assert.equal(state.order.status, "PARTIALLY_RECEIVED"); assert.equal(state.order.purchaseOrderItems[0].receivedQty, 2);
  assert.equal(state.supplier.debtAmount.toFixed(2), "30.00");
  assert.equal(state.ledger[0].balanceAfter, 12); assert.equal(state.ledger[0].referenceDocId, id);
  assert.equal(state.ledger[0].totalCostValue.toFixed(2), "40.00");
  assert.deepEqual(calls.find(([name]) => name === "orderScope")[1], { id, businessId });
});

test("purchase units are explicit per line; exact package amounts survive indivisible base prices", () => {
  for (const factor of [7, 13, 31]) {
    const parsed = receiptInput({ deliveryReference: "Delivery test evidence", receiptCode: "PR-PACK", items: [{ poItemId: itemId, ...units(2, factor, "100") }] });
    assert.equal(parsed.items[0].receivedQty, 2 * factor);
    assert.equal(parsed.items[0].actualCost.toFixed(2), D(100).div(factor).toFixed(2));
    assert.equal(parsed.totalAmount.toFixed(2), "200.00");
    assert.equal(parsed.items[0].unitsPerPurchase, factor);
  }
  const plain = receiptInput({ deliveryReference: "Delivery test evidence", receiptCode: "PR-PLAIN", items: [{ poItemId: itemId, receivedQty: 17, actualCost: "10" }] });
  assert.equal(plain.items[0].receivedQty, 17);
  assert.equal(plain.items[0].unitsPerPurchase, null);
});

test("incomplete, overflowing or inconsistent purchase-unit payloads are rejected", () => {
  for (const patch of [
    { unitsPerPurchase: undefined }, { purchaseQty: 1.5 }, { unitsPerPurchase: 0 },
    { purchaseUnit: " " }, { purchasePrice: "1.001" }, { purchaseQty: 2147483647 },
    { receivedQty: 2 }, { actualCost: "100" },
  ]) assert.throws(() => receiptInput({ deliveryReference: "Delivery test evidence", receiptCode: "PR-BAD", items: [{ poItemId: itemId, ...units(), ...patch }] }));
});

test("receiving packages uses converted stock and exact value, then allows a loose-unit delivery", async () => {
  state.order.purchaseOrderItems[0].orderedQty = 17;
  const payload = { deliveryReference: "Delivery test evidence", receiptCode: "PR-PACK", paidAmount: "0", items: [{ poItemId: itemId, ...units() }] };
  await service.receiveOrder(businessId, "auth", id, payload);
  assert.equal(state.quantity, 24);
  assert.equal(state.order.purchaseOrderItems[0].receivedQty, 14);
  assert.equal(state.order.status, "PARTIALLY_RECEIVED");
  assert.equal(state.items[0].purchaseQty, 2);
  assert.equal(state.items[0].unitsPerPurchase, 7);
  assert.equal(state.ledger[0].quantityChanged, 14);
  assert.equal(state.ledger[0].totalCostValue.toFixed(2), "200.00");
  assert.equal(state.supplier.debtAmount.toFixed(2), "200.00");
  assert.equal(state.variant.costPrice.toFixed(2), "12.50");
  await service.receiveOrder(businessId, "auth", id, { deliveryReference: "Delivery test evidence", receiptCode: "PR-LOOSE", items: [{ poItemId: itemId, receivedQty: 3, actualCost: "15" }] });
  assert.equal(state.quantity, 27);
  assert.equal(state.order.status, "COMPLETED");
  assert.equal(state.supplier.debtAmount.toFixed(2), "245.00");
});

test("package over-receipt compares base quantities and rolls back", async () => {
  await assert.rejects(service.receiveOrder(businessId, "auth", id, { deliveryReference: "Delivery test evidence", receiptCode: "PR-PACK", items: [{ poItemId: itemId, ...units(1, 7) }] }), /exceeds remaining/);
  assert.equal(state.quantity, 10); assert.equal(state.items.length, 0);
});

test("mixed apparel group preserves distinct SKU quantities and per-SKU allocation", () => {
  const parsed = orderInput({ poCode: "PO-MIX", supplierId, expectedDeliveryDate: "2099-12-31", items: [
    { variantId, ...units(2, 5, "500"), purchaseGroup: "Áo đen", purchaseUnit: "Kiện" },
    { variantId: itemId, ...units(2, 8, "800"), purchaseGroup: "Áo đen", purchaseUnit: "Kiện" },
  ] });
  assert.deepEqual(parsed.items.map(line => line.orderedQty), [10, 16]);
  assert.equal(parsed.items[0].purchaseGroup, parsed.items[1].purchaseGroup);
});

test("receiving persists printable identities atomically and later profile edits/payments preserve them", async () => {
  await service.receiveOrder(businessId, "auth", id, receive());
  const snapshot = clone(state.receipt.documentSnapshot);
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.business.name, "Cửa hàng A");
  assert.equal(snapshot.poCode, "PO-001");
  assert.equal(snapshot.creatorName, "Người nhận");
  assert.equal(snapshot.supplier.name, "NCC ban đầu");
  assert.equal(snapshot.items[0].receiptItemId, "receipt-item-0");
  assert.equal(snapshot.items[0].name, "Sản phẩm ban đầu");
  assert.equal(snapshot.items[0].unit, "Hộp");
  state.supplier.name = "Tên NCC mới";
  state.variant.template.name = "Tên hàng mới";
  await service.updatePayment(businessId, "auth", id, payment("40.00", state.receipt.paidAmount.toFixed(2)));
  assert.deepEqual(state.receipt.documentSnapshot, snapshot);
  assert.equal(state.receipt.paidAmount.toFixed(2), "40.00");
});

test("snapshot failure rolls back the entire receipt and stock movement", async () => {
  const update = tx.purchaseReceipt.update;
  tx.purchaseReceipt.update = async () => { throw new Error("snapshot unavailable"); };
  try {
    await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), /snapshot unavailable/);
    assert.equal(state.receipt, null);
    assert.equal(state.quantity, 10);
    assert.equal(state.items.length, 0);
    assert.equal(state.ledger.length, 0);
    assert.equal(state.payments.length, 0);
    assert.equal(state.order.purchaseOrderItems[0].receivedQty, 0);
  } finally { tx.purchaseReceipt.update = update; }
});

test("second delivery completes PO; reused receipt code cannot add stock twice", async () => {
  await service.receiveOrder(businessId, "auth", id, receive());
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), (err) => err.code === "P2002");
  assert.equal(state.quantity, 12);
  await service.receiveOrder(businessId, "auth", id, receive({ deliveryReference: "Delivery test evidence", receiptCode: "PR-002", items: [{ poItemId: itemId, receivedQty: 3, actualCost: "20" }] }));
  assert.equal(state.order.status, "COMPLETED"); assert.equal(state.quantity, 15);
});

test("rejects aggregate over-receipt across lots and foreign PO lines", async () => {
  for (const items of [
    [{ poItemId: itemId, receivedQty: 3, actualCost: "20" }, { poItemId: itemId, receivedQty: 3, actualCost: "20" }],
    [{ poItemId: variantId, receivedQty: 1, actualCost: "20" }],
  ]) await assert.rejects(service.receiveOrder(businessId, "auth", id, receive({ items })), (err) => err.statusCode === 400);
  assert.equal(state.quantity, 10); assert.equal(state.receipt, null);
});

test("missing lot dates or audit lock rolls back all receipt writes", async () => {
  state.variant.template.hasLotTracking = true;
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), (err) => err.statusCode === 400);
  assert.equal(state.receipt, null); assert.equal(state.codes.length, 0); assert.equal(state.quantity, 10);
  state.variant.isLockedForAudit = true;
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), (err) => err.statusCode === 409);
});

test("lot receipt stores dates; conflicting existing lot cannot be overwritten", async () => {
  state.variant.template.hasLotTracking = true;
  const input = receive({ items: [{ poItemId: itemId, receivedQty: 2, actualCost: "20", lotNumber: "LOT-1", expirationDate: FUTURE_LOT_DATE }] });
  await service.receiveOrder(businessId, "auth", id, input);
  assert.equal(state.items[0].lotItemId, "lot-item"); assert.equal(state.lotItem.lotId, "lot"); assert.equal(state.lotItem.expirationDate.toISOString(), `${FUTURE_LOT_DATE}T00:00:00.000Z`);
  assert.equal(state.receipt.documentSnapshot.items[0].lotNumber, "LOT-1");
  assert.equal(state.receipt.documentSnapshot.items[0].expirationDate, `${FUTURE_LOT_DATE}T00:00:00.000Z`);
  input.receiptCode = "PR-002"; input.items[0].expirationDate = "2028-02-01";
  await assert.rejects(service.receiveOrder(businessId, "auth", id, input), (err) => err.statusCode === 409);
  assert.equal(state.quantity, 12);
});

test("a lot line keeps the near-expiry return terms it was bought on: its own, else the supplier's policy", async () => {
  state.variant.template.hasLotTracking = true;
  const policy = { supplierId, variantId, returnable: true, refundPct: D("40"), minDaysLeft: 14, maxDaysLeft: 30, minOrderQty: null, maxReturnQty: null, returnCycle: null };
  state.policies = [policy];
  try {
    await service.receiveOrder(businessId, "auth", id, receive({ items: [{ poItemId: itemId, receivedQty: 1, actualCost: "20", lotNumber: "LOT-1", expirationDate: FUTURE_LOT_DATE }] }));
    assert.equal(state.items[0].nearExpiryReturnable, true);
    assert.equal(state.items[0].nearExpiryRefundPct.toFixed(2), "40.00");
    assert.deepEqual([state.items[0].nearExpiryMinDays, state.items[0].nearExpiryMaxDays], [14, 30]);
    await service.receiveOrder(businessId, "auth", id, receive({ deliveryReference: "Delivery test evidence", receiptCode: "PR-002", items: [{ poItemId: itemId, receivedQty: 1, actualCost: "20", lotNumber: "LOT-1", expirationDate: FUTURE_LOT_DATE, nearExpiryReturnable: false }] }));
    assert.equal(state.items[1].nearExpiryReturnable, false);
    assert.equal(state.items[1].nearExpiryRefundPct, null);
  } finally { state.policies = []; }
});

test("a lot line whose purchase order asked for less than the policy's minimum order is not returnable", async () => {
  state.variant.template.hasLotTracking = true;
  // The purchase order line asks for 5 units; the policy takes lots back only from orders of 12 or more.
  state.policies = [{ supplierId, variantId, returnable: true, refundPct: D("40"), minDaysLeft: 14, maxDaysLeft: 30, minOrderQty: 12, maxReturnQty: null, returnCycle: null }];
  try {
    await service.receiveOrder(businessId, "auth", id, receive({ items: [{ poItemId: itemId, receivedQty: 1, actualCost: "20", lotNumber: "LOT-1", expirationDate: FUTURE_LOT_DATE }] }));
    assert.deepEqual([state.items[0].nearExpiryReturnable, state.items[0].nearExpiryMinOrderQty, state.items[0].nearExpiryMinDays], [false, 12, null]);
  } finally { state.policies = []; }
});

test("a SKU without lots carries no return terms and refuses them", async () => {
  await service.receiveOrder(businessId, "auth", id, receive());
  assert.equal("nearExpiryReturnable" in state.items[0], false);
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive({ deliveryReference: "Delivery test evidence", receiptCode: "PR-002", items: [{ poItemId: itemId, receivedQty: 1, actualCost: "20", nearExpiryReturnable: false }] })), (err) => err.statusCode === 400);
});

test("cumulative payment reduces debt once and rejects overpayment/decreasing payment", async () => {
  await service.receiveOrder(businessId, "auth", id, receive());
  const installment = payment("25.00", "10.00");
  await service.updatePayment(businessId, "auth", id, installment);
  assert.equal(state.supplier.debtAmount.toFixed(2), "15.00");
  await service.updatePayment(businessId, "auth", id, installment);
  assert.equal(state.supplier.debtAmount.toFixed(2), "15.00");
  for (const paidAmount of ["24.00", "40.01"]) await assert.rejects(service.updatePayment(businessId, "auth", id, payment(paidAmount, "25.00")), (err) => err.statusCode === 400);
  assert.equal(state.receipt.paidAmount.toFixed(2), "25.00");
  assert.equal(state.payments.length, 2);
  assert.equal(state.payments[0].amount.toFixed(2), "10.00");
  assert.equal(state.payments[1].amount.toFixed(2), "15.00");
  assert.deepEqual(calls.find(([name]) => name === "receiptScope")[1], { id, businessId });
});

test("late failure rolls stock/PO/ledger back; serialization retry applies once", async () => {
  state.supplier = null;
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), (err) => err.statusCode === 404);
  assert.equal(state.quantity, 10);
  state.supplier = { id: supplierId, debtAmount: D("999999999999.99") };
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), (err) => err.statusCode === 400);
  assert.equal(state.quantity, 10); assert.equal(state.ledger.length, 0); assert.equal(state.receipt, null);
  state.supplier.debtAmount = D(0); conflicts = 1;
  await service.receiveOrder(businessId, "auth", id, receive());
  assert.equal(state.quantity, 12); assert.equal(state.ledger.length, 1); assert.equal(state.supplier.debtAmount.toFixed(2), "30.00");
});

test("split SKU lines preserve unrounded weighted values until final cost", async () => {
  state.quantity = 1; state.balance.quantityOnHand = 1; state.variant.costPrice = D("0.01");
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "0", items: [
    { poItemId: itemId, receivedQty: 1, actualCost: "0" },
    { poItemId: itemId, receivedQty: 1, actualCost: "0" },
  ] }));
  assert.equal(state.quantity, 3); assert.equal(state.variant.costPrice.toFixed(2), "0.00");
  assert.equal(state.ledger.length, 2);
});

test("closed PO, cancelled receipt and missing documents cannot be mutated", async () => {
  for (const status of ["COMPLETED", "CLOSED_SHORT", "CANCELLED"]) {
    state.order.status = status;
    await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), (err) => err.statusCode === 409);
  }
  state.order = null;
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), (err) => err.statusCode === 404);
  await assert.rejects(service.updatePayment(businessId, "auth", id, payment("1")), (err) => err.statusCode === 404);
  state.receipt = { status: "CANCELLED", totalAmount: D(10), paidAmount: D(0) };
  await assert.rejects(service.updatePayment(businessId, "auth", id, payment("1")), (err) => err.statusCode === 409);
  assert.equal(state.quantity, 10);
});

test("serialization conflicts stop after three tries with no partial writes", async () => {
  conflicts = 5;
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), (err) => err.statusCode === 409);
  assert.equal(conflicts, 2); assert.equal(state.quantity, 10); assert.equal(state.ledger.length, 0);
});

test("nonzero payments require an open user shift and rollback the receipt otherwise", async () => {
  state.shift = null;
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), (err) => err.statusCode === 409);
  assert.equal(state.receipt, null); assert.equal(state.quantity, 10); assert.equal(state.payments.length, 0);
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "0" }));
  assert.equal(state.quantity, 12); assert.equal(state.payments.length, 0);
});

test("changed draft fingerprint fails before receipt or payment creation", async () => {
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive(), "stale-fingerprint"), (err) => err.statusCode === 409);
  assert.equal(state.quantity, 10); assert.equal(state.receipt, null); assert.equal(state.payments.length, 0);
});

test("signed draft confirmation enters the real receiving transaction exactly once", async () => {
  const { signDraft, purchasesDraftsService } = require("../src/modules/purchases/purchases-drafts.service.ts");
  const { orderFingerprint } = require("../src/modules/purchases/purchases-fingerprint.ts");
  const previousKey = process.env.PURCHASE_DRAFT_SECRET;
  process.env.PURCHASE_DRAFT_SECRET = "test-confirmation-key-at-least-32-characters";
  try {
    const draftToken = signDraft({ version: 1, businessId, authUserId: "auth", orderId: id, orderFingerprint: orderFingerprint(state.order), expiresAt: Date.now() + 3600000, receipt: receive() });
    await purchasesDraftsService.confirm(businessId, "auth", id, { draftToken });
    assert.equal(state.quantity, 12); assert.equal(state.payments.length, 1); assert.equal(state.ledger.length, 1);
    await assert.rejects(purchasesDraftsService.confirm(businessId, "auth", id, { draftToken }), (err) => err.statusCode === 409);
    assert.equal(state.quantity, 12); assert.equal(state.payments.length, 1);
  } finally {
    if (previousKey === undefined) delete process.env.PURCHASE_DRAFT_SECRET; else process.env.PURCHASE_DRAFT_SECRET = previousKey;
  }
});

test("draft confirmation revalidates expiration before committing inventory/payment", async () => {
  const { signDraft, purchasesDraftsService } = require("../src/modules/purchases/purchases-drafts.service.ts");
  const { orderFingerprint } = require("../src/modules/purchases/purchases-fingerprint.ts");
  const previousKey = process.env.PURCHASE_DRAFT_SECRET;
  process.env.PURCHASE_DRAFT_SECRET = "test-confirmation-key-at-least-32-characters";
  state.variant.template.hasLotTracking = true;
  try {
    const receipt = receive({ items: [{ poItemId: itemId, receivedQty: 2, actualCost: "20", lotNumber: "OLD", expirationDate: "2000-01-01" }] });
    const draftToken = signDraft({ version: 1, businessId, authUserId: "auth", orderId: id, orderFingerprint: orderFingerprint(state.order), expiresAt: Date.now() + 3600000, receipt });
    await assert.rejects(purchasesDraftsService.confirm(businessId, "auth", id, { draftToken }), (err) => err.statusCode === 400);
    assert.equal(state.quantity, 10); assert.equal(state.receipt, null); assert.equal(state.payments.length, 0);
  } finally {
    if (previousKey === undefined) delete process.env.PURCHASE_DRAFT_SECRET; else process.env.PURCHASE_DRAFT_SECRET = previousKey;
  }
});

test("retiring supplier preserves receiving and payment for existing purchase orders", async () => {
  state.supplier.isActive = false;
  await service.receiveOrder(businessId, "auth", id, receive());
  assert.equal(state.receipt.status, "RECEIVED");
  await service.updatePayment(businessId, "auth", id, payment("40.00", state.receipt.paidAmount.toFixed(2)));
  assert.equal(state.receipt.paidAmount.toFixed(2), "40.00");
  assert.equal(state.supplier.debtAmount.toFixed(2), "0.00");
});

test("receiving keeps delivery evidence and actual time; invalid and future dates cannot create stock", async () => {
  const receivedAt = "2026-10-01T03:20:00+07:00";
  await service.receiveOrder(businessId, "auth", id, receive({ receivedAt, deliveryReference: "  NCC-PG-101  ", deliveryNote: "Three still missing" }));
  assert.equal(state.receipt.deliveryReference, "NCC-PG-101");
  assert.equal(state.receipt.deliveryNote, "Three still missing");
  assert.equal(state.receipt.receivedAt.toISOString(), new Date(receivedAt).toISOString());
  for (const receivedAt of ["2099-01-01T00:00:00Z", "2026-02-30T00:00:00Z", "2026-10-01"]) {
    assert.throws(() => receiptInput(receive({ receivedAt })), err => err.statusCode === 400);
  }
  assert.throws(() => receiptInput(receive({ deliveryReference: " " })), err => err.statusCode === 400);
  state.order.orderDate = new Date("2026-10-02");
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive({ receiptCode: "PR-EARLY", receivedAt })), err => err.statusCode === 400);
  assert.equal(state.quantity, 12);
});

test("stale installment is rejected even when its cumulative amount exceeds the current paid amount", async () => {
  await service.receiveOrder(businessId, "auth", id, receive());
  await service.updatePayment(businessId, "auth", id, payment("15", "10"));
  const before = state.payments.length;
  await assert.rejects(service.updatePayment(businessId, "auth", id, payment("25", "10")), err => err.statusCode === 409);
  assert.equal(state.receipt.paidAmount.toFixed(2), "15.00");
  assert.equal(state.payments.length, before);
  assert.equal(state.supplier.debtAmount.toFixed(2), "25.00");
});

test("small installments are allowed, retries keep one payment, conflicting request reuse fails", async () => {
  await service.receiveOrder(businessId, "auth", id, receive());
  const small = payment("10.01", "10.00");
  await service.updatePayment(businessId, "auth", id, small);
  const repeated = await service.updatePayment(businessId, "auth", id, small);
  assert.equal(repeated.repeated, true);
  assert.equal(state.payments.length, 2);
  assert.equal(state.payments[1].amount.toFixed(2), "0.01");
  await assert.rejects(service.updatePayment(businessId, "auth", id, { ...small, paidAmount: "11" }), err => err.statusCode === 409);
  await service.updatePayment(businessId, "auth", id, payment("40", "10.01"));
  assert.equal(state.supplier.debtAmount.toFixed(2), "0.00");
});

test("open debt limit includes completed return credits and leaves payments atomic on failure", async () => {
  await service.receiveOrder(businessId, "auth", id, receive());
  state.returnCredit = D(20);
  await assert.rejects(service.updatePayment(businessId, "auth", id, payment("21", "10")), err => err.statusCode === 400);
  assert.equal(state.payments.length, 1);
  assert.equal(state.receipt.paidAmount.toFixed(2), "10.00");
  await service.updatePayment(businessId, "auth", id, payment("20", "10"));
  assert.equal(state.payments.length, 2);
});

test("staff may count approved goods, but cannot change purchase prices or record supplier payments", async () => {
  state.owner = false;
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive()), err => err.statusCode === 403);
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "0", items: [{ poItemId: itemId, receivedQty: 2, actualCost: "21" }] })), err => err.statusCode === 403);
  assert.equal(state.quantity, 10); assert.equal(state.payments.length, 0);
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "0" }));
  assert.equal(state.quantity, 12); assert.equal(state.receipt.paidAmount.toFixed(2), "0.00");
  await assert.rejects(service.updatePayment(businessId, "auth", id, payment("10")), err => err.statusCode === 403);
  await assert.rejects(service.updateSupplier(businessId, supplierId, { paymentTerms: "Fake agreement" }, "auth"), err => err.statusCode === 403);
  assert.equal(state.payments.length, 0);
});

test("supplier payment defaults validate the due interval before writing", () => {
  const { supplierInput } = require("../src/modules/purchases/suppliers.input.ts");
  for (const paymentDueDays of [-1, 1.5, 3651, "7"]) assert.throws(() => supplierInput({ paymentDueDays }, true), err => err.statusCode === 400);
  assert.deepEqual(supplierInput({ paymentTerms: " Pay by delivery ", paymentDueDays: 7 }, true), { paymentTerms: "Pay by delivery", paymentDueDays: 7 });
});

test("revised policy accepts five million against a 5.6-million packaged receipt and blocks tiny partial payments", async () => {
  Object.assign(state.order, { paymentPolicy: "FULL_ON_RECEIPT", maxPayments: null });
  state.order.purchaseOrderItems[0].orderedQty = 100;
  const receipt = paidAmount => receive({ paidAmount, items: [{ poItemId: itemId, purchaseUnit: "Thùng", purchaseQty: 2, unitsPerPurchase: 20, purchasePrice: "2800000" }] });
  for (const paidAmount of ["1000", "10000", "20000", "499999"]) await assert.rejects(service.receiveOrder(businessId, "auth", id, receipt(paidAmount)), err => err.statusCode === 400);
  assert.equal(state.quantity, 10); assert.equal(state.receipt, null); assert.equal(state.payments.length, 0);
  await service.receiveOrder(businessId, "auth", id, receipt("5000000"));
  assert.equal(state.receipt.totalAmount.toFixed(2), "5600000.00");
  assert.equal(state.receipt.paidAmount.toFixed(2), "5000000.00");
  assert.equal(state.receipt.paymentCount, 1); assert.equal(state.supplier.debtAmount.toFixed(2), "600000.00");
  await assert.rejects(service.updatePayment(businessId, "auth", id, payment("5049999", "5000000")), err => err.statusCode === 400);
  assert.equal(state.payments.length, 1);
  await service.updatePayment(businessId, "auth", id, payment("5075000", "5000000"));
  assert.equal(state.receipt.paidAmount.toFixed(2), "5075000.00");
  assert.equal(state.supplier.debtAmount.toFixed(2), "525000.00");
  await service.updatePayment(businessId, "auth", id, payment("5600000", "5075000"));
  assert.equal(state.supplier.debtAmount.toFixed(2), "0.00");
});

test("receiving can record five million cash available outside a shift and leave 600k payable", async () => {
  state.shift = null;
  Object.assign(state.order, { paymentPolicy: "FULL_ON_RECEIPT", maxPayments: null });
  state.order.purchaseOrderItems[0].orderedQty = 100;
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "5000000",
    initialPayment: { cashSource: "OUTSIDE_SHIFT", paidAt: new Date().toISOString(), paymentReference: "TEST-CASH-EXTERNAL" },
    items: [{ poItemId: itemId, purchaseUnit: "Thùng", purchaseQty: 2, unitsPerPurchase: 20, purchasePrice: "2800000" }],
  }));
  assert.equal(state.quantity, 50);
  assert.equal(state.receipt.paidAmount.toFixed(2), "5000000.00");
  assert.equal(state.supplier.debtAmount.toFixed(2), "600000.00");
  assert.equal(state.payments.length, 1); assert.equal(state.vouchers.length, 1);
  assert.equal(state.payments[0].cashTransactionId, null); assert.equal(state.cashPayments.length, 0);
});

test("the last installment must settle; an idempotent final retry never consumes another slot", async () => {
  Object.assign(state.order, { paymentPolicy: "INSTALLMENTS", maxPayments: 3 });
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "100000", items: [{ poItemId: itemId, receivedQty: 2, actualCost: "200000" }] })); // 40 total, 10 paid at receiving: first slot.
  assert.equal(state.receipt.paymentCount, 1);
  await service.updatePayment(businessId, "auth", id, payment("200000", "100000"));
  assert.equal(state.receipt.paymentCount, 2);
  await assert.rejects(service.updatePayment(businessId, "auth", id, payment("300000", "200000")), err => err.statusCode === 409);
  assert.equal(state.receipt.paidAmount.toFixed(2), "200000.00"); assert.equal(state.receipt.paymentCount, 2); assert.equal(state.payments.length, 2);
  const finalPayment = payment("400000", "200000");
  await service.updatePayment(businessId, "auth", id, finalPayment);
  await service.updatePayment(businessId, "auth", id, finalPayment);
  assert.equal(state.receipt.paymentCount, 3); assert.equal(state.payments.length, 3); assert.equal(state.supplier.debtAmount.toFixed(2), "0.00");
});

test("one deferred payment allows receiving with zero paid but forbids a partial first payment", async () => {
  Object.assign(state.order, { paymentPolicy: "INSTALLMENTS", maxPayments: 1 });
  await assert.rejects(service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "100000", items: [{ poItemId: itemId, receivedQty: 2, actualCost: "200000" }] })), err => err.statusCode === 409);
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "0", items: [{ poItemId: itemId, receivedQty: 2, actualCost: "200000" }] }));
  assert.equal(state.receipt.paymentCount, 0);
  await assert.rejects(service.updatePayment(businessId, "auth", id, payment("200000", "0")), err => err.statusCode === 409);
  await service.updatePayment(businessId, "auth", id, payment("400000", "0"));
  assert.equal(state.receipt.paymentCount, 1);
});

test("final installment uses net debt after completed returns, without freeing used payment slots", async () => {
  Object.assign(state.order, { paymentPolicy: "INSTALLMENTS", maxPayments: 2 });
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "100000", items: [{ poItemId: itemId, receivedQty: 2, actualCost: "200000" }] }));
  state.returnCredit = D(100000);
  await assert.rejects(service.updatePayment(businessId, "auth", id, payment("250000", "100000")), err => err.statusCode === 409);
  assert.equal(state.receipt.paymentCount, 1);
  await service.updatePayment(businessId, "auth", id, payment("300000", "100000"));
  assert.equal(state.receipt.paymentCount, 2); assert.equal(state.payments.at(-1).amount.toFixed(2), "200000.00");
});

test("exhausted or unknown installment counts block new payments, while legacy agreements stay unchanged", async () => {
  Object.assign(state.order, { paymentPolicy: "INSTALLMENTS", maxPayments: 2 });
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "100000", items: [{ poItemId: itemId, receivedQty: 2, actualCost: "200000" }] }));
  for (const paymentCount of [2, null]) {
    state.receipt.paymentCount = paymentCount;
    await assert.rejects(service.updatePayment(businessId, "auth", id, payment("400000", "100000")), err => err.statusCode === 409);
  }
  assert.equal(state.payments.length, 1);
  state.order.paymentPolicy = null; state.order.maxPayments = null;
  await service.updatePayment(businessId, "auth", id, payment("100100.00", "100000"));
  assert.equal(state.receipt.paymentCount, null); assert.equal(state.receipt.paidAmount.toFixed(2), "100100.00");
});

test("receiving follows the order snapshot even after supplier defaults change", async () => {
  Object.assign(state.order, { paymentPolicy: "INSTALLMENTS", maxPayments: 3 });
  Object.assign(state.supplier, { paymentPolicy: "FULL_ON_RECEIPT", maxPayments: null });
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "100000", items: [{ poItemId: itemId, receivedQty: 2, actualCost: "200000" }] }));
  assert.equal(state.receipt.paymentCount, 1); assert.equal(state.receipt.paidAmount.toFixed(2), "100000.00");
});

test("serialization retries commit one payment and consume exactly one installment slot", async () => {
  Object.assign(state.order, { paymentPolicy: "INSTALLMENTS", maxPayments: 2 });
  await service.receiveOrder(businessId, "auth", id, receive({ paidAmount: "0", items: [{ poItemId: itemId, receivedQty: 2, actualCost: "200000" }] }));
  conflicts = 1;
  await service.updatePayment(businessId, "auth", id, payment("200000", "0"));
  assert.equal(state.receipt.paymentCount, 1); assert.equal(state.payments.length, 1);
  assert.equal(state.receipt.paidAmount.toFixed(2), "200000.00");
});

const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");

// SKU không theo lô giữ hàng cách ly ở cấp variant (bảng variant_quarantines).
// Test này khoá lại luồng ghi/đọc/xoá đó, vì trước đây nó bị xoá mất và bảng thành bảng chết.

const BUSINESS = "11111111-1111-4111-8111-111111111111";
const VARIANT = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";

const calls = [];
let state;

const variantRow = (hasLotTracking = false) => ({
  id: VARIANT,
  businessId: BUSINESS,
  sku: "SKU-1",
  isLockedForAudit: false,
  template: { hasLotTracking },
});

const tx = {
  productVariant: {
    findUnique: async (args) => {
      calls.push(["variantFindUnique", args]);
      return state.variant;
    },
    // assertVariantNotLockedForAudit đọc đúng cột này.
    findFirst: async (args) => {
      calls.push(["variantFindFirst", args]);
      return state.variant ? { isLockedForAudit: !!state.variant.isLockedForAudit } : null;
    },
  },
  inventoryBalance: {
    aggregate: async (args) => {
      calls.push(["balanceAggregate", args]);
      return { _sum: { quantityOnHand: state.onHand, damagedQuantity: state.damaged } };
    },
  },
  scrapOrder: {
    count: async (args) => {
      calls.push(["scrapCount", args]);
      return state.pendingScrap ? 1 : 0;
    },
  },
  variantQuarantine: {
    upsert: async (args) => {
      calls.push(["upsert", args]);
      state.quarantine = { id: "quarantine-1", ...args.create };
      return { ...state.quarantine, variant: { id: VARIANT, sku: "SKU-1", template: { name: "Sản phẩm" } } };
    },
    findFirst: async (args) => {
      calls.push(["quarantineFindFirst", args]);
      if (!state.quarantine) return null;
      return {
        ...state.quarantine,
        variant: { id: VARIANT, sku: "SKU-1", template: { name: "Sản phẩm" } },
      };
    },
    delete: async (args) => {
      calls.push(["delete", args]);
      state.quarantine = null;
      return {};
    },
  },
};

const db = { $transaction: async (work) => work(tx) };
// getVariantQuarantine đọc bằng client ngoài transaction, nên client ngoài cũng phải có bảng này.
db.variantQuarantine = tx.variantQuarantine;

const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = {
  id: databasePath,
  filename: databasePath,
  loaded: true,
  exports: { prisma: db },
};

const { LotService } = require("../src/modules/inventory/services/lot.service.ts");
const { LotStatusService } = require("../src/modules/inventory/services/lot-status.service.ts");
const service = new LotService(new LotStatusService());

beforeEach(() => {
  calls.length = 0;
  state = { variant: variantRow(), onHand: 10, damaged: 2, pendingScrap: false, quarantine: null };
});

const rejects = (promise, statusCode) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.statusCode, statusCode, `expected ${statusCode}, got ${err.statusCode}: ${err.message}`);
    return true;
  });

test("cach ly SKU khong theo lo ghi so luong, nguoi cach ly va ghi chu", async () => {
  const saved = await service.quarantineVariant(BUSINESS, VARIANT, USER, { quantity: 3, note: "Bao bi rach" });

  assert.equal(saved.quarantineQty, 3);
  const upsert = calls.find(([name]) => name === "upsert")[1];
  assert.deepEqual(upsert.where, { businessId_variantId: { businessId: BUSINESS, variantId: VARIANT } });
  assert.equal(upsert.create.quarantineQty, 3);
  assert.equal(upsert.create.quarantinedBy, USER);
  assert.equal(upsert.create.quarantineNote, "Bao bi rach");
});

test("so luong cach ly khong duoc vuot ton kho cua SKU", async () => {
  // Tồn = 10 bán được + 2 hỏng = 12, nên 13 phải bị từ chối.
  await rejects(service.quarantineVariant(BUSINESS, VARIANT, USER, { quantity: 13 }), 409);
  assert.equal(state.quarantine, null);
});

test("so luong cach ly phai la so nguyen duong", async () => {
  for (const quantity of [0, -1, 1.5, "abc", undefined]) {
    await rejects(service.quarantineVariant(BUSINESS, VARIANT, USER, { quantity }), 400);
  }
});

test("khong cach ly khi con phieu huy cho duyet", async () => {
  state.pendingScrap = true;
  await rejects(service.quarantineVariant(BUSINESS, VARIANT, USER, { quantity: 1 }), 409);
  // Phiếu hủy đang chờ đúng số hàng này, nên không được đụng vào số lượng cách ly.
  assert.equal(calls.some(([name]) => name === "upsert"), false);
});

test("khong cach ly SKU dang khoa kiem ke", async () => {
  state.variant.isLockedForAudit = true;
  await rejects(service.quarantineVariant(BUSINESS, VARIANT, USER, { quantity: 1 }), 409);
});

test("hang theo lo phai cach ly o cap lo, khong phai cap SKU", async () => {
  state.variant = variantRow(true);
  await rejects(service.quarantineVariant(BUSINESS, VARIANT, USER, { quantity: 1 }), 400);
});

test("doc trang thai cach ly tra ve null khi SKU dang ban binh thuong", async () => {
  assert.equal(await service.getVariantQuarantine(BUSINESS, VARIANT), null);

  await service.quarantineVariant(BUSINESS, VARIANT, USER, { quantity: 2 });
  const result = await service.getVariantQuarantine(BUSINESS, VARIANT);
  assert.equal(result.variantId, VARIANT);
  assert.equal(result.quarantineQty, 2);
  assert.equal(result.sku, "SKU-1");
  assert.equal(result.productName, "Sản phẩm");
});

test("bo cach ly xoa dong va tra hang ve ke", async () => {
  await service.quarantineVariant(BUSINESS, VARIANT, USER, { quantity: 2 });

  const result = await service.releaseVariantQuarantine(BUSINESS, VARIANT);

  assert.deepEqual(result, { released: true });
  assert.equal(state.quarantine, null);
  assert.deepEqual(calls.find(([name]) => name === "delete")[1], { where: { id: "quarantine-1" } });
});

test("khong bo cach ly khi SKU chua bi cach ly", async () => {
  await rejects(service.releaseVariantQuarantine(BUSINESS, VARIANT), 404);
});

test("khong bo cach ly khi con phieu huy cho duyet", async () => {
  await service.quarantineVariant(BUSINESS, VARIANT, USER, { quantity: 2 });
  state.pendingScrap = true;

  await rejects(service.releaseVariantQuarantine(BUSINESS, VARIANT), 409);
  // Hàng vẫn phải ở trạng thái cách ly cho tới khi phiếu hủy được xử lý.
  assert.notEqual(state.quarantine, null);
});

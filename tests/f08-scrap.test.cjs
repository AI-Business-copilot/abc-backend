const assert = require("node:assert/strict");
const { test, beforeEach } = require("node:test");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");

const BUSINESS = "22222222-2222-4222-8222-222222222222";
const STAFF = "11111111-1111-4111-8111-111111111111";
const OWNER = "99999999-9999-4999-8999-999999999999";
const ORDER = "44444444-4444-4444-8444-444444444444";
const LOT_ITEM = "66666666-6666-4666-8666-666666666666";
const VARIANT = "33333333-3333-4333-8333-333333333333";
const IMAGE_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const IMAGE_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const staffActor = { userId: STAFF, role: "STAFF" };
const ownerActor = { userId: OWNER, role: "OWNER" };
const SECOND = "77777777-7777-4777-8777-777777777777";
// Every approval needs a second, independent count. The default order has one: the colleague
// accepted and sent the same number as the creator, so the two counts agree.
const secondCount = () => [{ countedQty: 3, countedDamagedQty: 0, submittedAt: new Date() }];

// The three dossier fields every scrap order carries. The reason is written from the cause code,
// so staff never state it.
const dossier = {
  causeCode: "EXPIRED",
  disposalMethod: "INCINERATION",
};
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const webp = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from([0x01]),
]);

let state;
let calls;
let uploads;

const resetState = () => {
  calls = [];
  uploads = [];
  state = {
    locked: { id: ORDER, status: "PENDING", created_by: STAFF },
    lotItem: {
      id: LOT_ITEM,
      businessId: BUSINESS,
      variantId: VARIANT,
      status: "QUARANTINED",
      quarantineQty: 3,
      // The code printed on the label of this lot item.
      barcode: "LI-2026-00001",
      // The employee the Owner handed the lot over to. Null when nobody was given the lot.
      scrapAssignedToUserId: null,
      scrapAssignedAt: null,
      // The lot is expired, so it can be scrapped: F08 only scraps goods that cannot be sold.
      expirationDate: new Date("2020-01-01T00:00:00Z"),
      variant: { id: VARIANT, costPrice: new Prisma.Decimal("10"), isLockedForAudit: false },
    },
    // The lot item a scanned label points at. Null when no lot item carries that code.
    scannedLotItem: { id: LOT_ITEM },
    order: {
      id: ORDER,
      businessId: BUSINESS,
      variantId: VARIANT,
      lotItemId: LOT_ITEM,
      scrapQty: 3,
      unitCost: new Prisma.Decimal("10"),
      scrapSource: "SELLABLE_STOCK",
      // The label the staff scanned when the order was raised. Null for an order raised before
      // the scan existed, which is approved without a scan.
      scannedBarcode: null,
      status: "PENDING",
      createdBy: STAFF,
      // The second counter assigned to the order, who accepted and counted independently.
      secondCounterUserId: SECOND,
      secondCounterStatus: "ACCEPTED",
    },
    counts: secondCount(),
    images: [{
      id: IMAGE_1,
      scrapOrderId: ORDER,
      storagePath: "scrap-orders/a.jpg",
      uploadedBy: STAFF,
      uploadedByUser: { fullName: "Nguyễn Văn A" },
      mimeType: "image/jpeg",
      sizeBytes: 1,
      createdAt: new Date("2026-11-17T00:00:00Z"),
      updatedAt: new Date("2026-11-17T00:00:00Z"),
    }],
    balance: { id: "balance-1", quantityOnHand: 10, damagedQuantity: 2 },
    reduceCount: 1,
    variantTotal: { _sum: { quantityOnHand: 5 } },
    lotStock: { _sum: { quantityOnHand: 0, damagedQuantity: 0 } },
    lastScrapCode: null,
    pendingCount: 0,
    // The caller's own count row, if they already sent one. Null while they have not.
    myCountRow: null,
    createdOrder: {
      id: ORDER,
      scrapCode: "SCRAP-2026-00001",
      status: "PENDING",
      scrapQty: 3,
      scrapSource: "SELLABLE_STOCK",
      variant: { id: VARIANT, sku: "SKU-1", template: { name: "Sữa rửa mặt" } },
    },
    updatedOrder: {
      id: ORDER,
      status: "COMPLETED",
      variant: { id: VARIANT, sku: "SKU-1", template: { name: "Sữa rửa mặt" } },
    },
    statusGroups: [],
    sourceGroups: [],
    lossAggregate: { _sum: { totalLossValue: null } },
    variantLock: { isLockedForAudit: false },
    inProgressAuditItem: null,
    // The membership of the employee the Owner hands a lot over to.
    membership: { role: { code: "STAFF" } },
  };
};

const db = {
  scrapOrder: {
    findFirst: async (args) => {
      calls.push(["orderFindFirst", args]);
      if (args?.where?.scrapCode) return state.lastScrapCode;
      if (args?.where?.lotItemId) return state.existingScrapOrder ?? null;
      return state.order;
    },
    findFirstOrThrow: async (args) => {
      calls.push(["orderFindFirstOrThrow", args]);
      return state.order;
    },
    count: async (args) => {
      calls.push(["orderCount", args]);
      return state.pendingCount;
    },
    create: async (args) => {
      calls.push(["orderCreate", args]);
      return state.createdOrder;
    },
    update: async (args) => {
      calls.push(["orderUpdate", args]);
      return state.updatedOrder;
    },
    groupBy: async (args) => {
      calls.push(["orderGroupBy", args]);
      return args?.by?.includes("scrapSource") ? state.sourceGroups : state.statusGroups;
    },
    aggregate: async (args) => {
      calls.push(["orderAggregate", args]);
      return state.lossAggregate;
    },
  },
  inventoryCostEvent: { create: async ({ data }) => { calls.push(["costEvent", data]); return data; } },
  productVariant: {
    update: async ({ data }) => Object.assign(state.lotItem.variant, data),
    findFirst: async (args) => {
      calls.push(["variantFindFirst", args]);
      return { id: VARIANT, costPrice: state.lotItem.variant.costPrice, ...state.variantLock };
    },
  },
  productLotItem: {
    findFirst: async (args) => {
      calls.push(["lotItemFindFirst", args]);
      // A lookup by barcode asks for the lot item a scanned label points at; a lookup by id asks
      // for the lot item of the order.
      if (args?.where?.barcode) return state.scannedLotItem ?? null;
      return state.lotItem;
    },
    findFirstOrThrow: async (args) => {
      calls.push(["lotItemFindFirstOrThrow", args]);
      return state.lotItem;
    },
    update: async (args) => {
      calls.push(["lotItemUpdate", args]);
      // The row really changes, so a later call sees what an earlier one wrote.
      Object.assign(state.lotItem, args?.data ?? {});
      return state.lotItem;
    },
  },
  businessMembership: {
    findFirst: async (args) => {
      calls.push(["membershipFindFirst", args]);
      return state.membership;
    },
    findMany: async (args) => {
      calls.push(["membershipFindMany", args]);
      return (args?.where?.userId?.in ?? []).map((userId) => ({ userId }));
    },
  },
  scrapOrderCount: {
    deleteMany: async (args) => {
      calls.push(["countDeleteMany", args]);
      return { count: 0 };
    },
    create: async (args) => {
      calls.push(["countCreate", args]);
      return {};
    },
    findUnique: async (args) => {
      calls.push(["countFindUnique", args]);
      return state.myCountRow ?? null;
    },
    findFirst: async (args) => {
      calls.push(["countFindFirst", args]);
      return (state.counts ?? []).find((row) => row.submittedAt) ?? null;
    },
    findMany: async (args) => {
      calls.push(["countFindMany", args]);
      return state.counts ?? [];
    },
  },
  inventoryBalance: {
    findFirst: async (args) => {
      calls.push(["balanceFindFirst", args]);
      return state.balance;
    },
    updateMany: async (args) => {
      calls.push(["balanceUpdateMany", args]);
      return { count: state.reduceCount };
    },
    aggregate: async (args) => {
      calls.push(["balanceAggregate", args]);
      if (args?._sum?.heldQuantity) return { _sum: { quantityOnHand: state.balance.quantityOnHand, damagedQuantity: state.balance.damagedQuantity ?? 0, heldQuantity: state.balance.heldQuantity ?? 0 } };
      return args?.where?.lotItemId ? state.lotStock : state.variantTotal;
    },
  },
  scrapOrderImage: {
    findMany: async (args) => {
      calls.push(["imageFindMany", args]);
      return state.images;
    },
    createMany: async (args) => {
      calls.push(["imageCreateMany", args]);
      return { count: args?.data?.length ?? 0 };
    },
  },
  stockAuditItem: {
    findFirst: async (args) => {
      calls.push(["stockAuditItemFindFirst", args]);
      return state.inProgressAuditItem ?? null;
    },
  },
  inventoryLedger: {
    count: async () => 0,
    create: async (args) => {
      calls.push(["ledgerCreate", args]);
    },
  },
  user: {
    // The approval reads the council members: the approver, the creator and the second counter.
    findMany: async () => [
      { id: OWNER, fullName: "Lê Thị C" },
      { id: STAFF, fullName: "Nguyễn Văn A" },
      { id: SECOND, fullName: "Trần Văn B" },
    ],
  },
  $queryRaw: async () => {
    calls.push(["queryRaw"]);
    return [state.locked];
  },
  $transaction: async (work) => work(db),
};

const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = {
  id: databasePath,
  filename: databasePath,
  loaded: true,
  exports: { prisma: db },
};

// Storage must never be contacted from a unit test.
const storagePath = require.resolve("../src/shared/infrastructure/storage/supabase-storage.ts");
require.cache[storagePath] = {
  id: storagePath,
  filename: storagePath,
  loaded: true,
  exports: {
    uploadObject: async (path) => {
      uploads.push(path);
    },
    deleteObjects: async (paths) => {
      // A refused write cleans up what it already uploaded.
      for (const path of paths) {
        const index = uploads.indexOf(path);
        if (index >= 0) uploads.splice(index, 1);
      }
    },
    createSignedUrls: async () => new Map(),
  },
};

const { ScrapService, REJECTION_REASON_CODES } = require("../src/modules/inventory/services/scrap.service.ts");
const { ScrapImageService, MAX_IMAGES_PER_ORDER } = require("../src/modules/inventory/services/scrap-image.service.ts");
const { scrapTaskService } = require("../src/modules/inventory/services/scrap-task.service.ts");
const { assertOwner, assertStaff, assertUuid } = require("../src/modules/inventory/services/scrap-access.ts");

const service = new ScrapService();
const images = new ScrapImageService();

beforeEach(resetState);

const call = (name) => calls.find(([key]) => key === name);
const rejects = (fn, statusCode) =>
  assert.rejects(fn, (err) => {
    assert.equal(err.statusCode, statusCode, `expected ${statusCode}, got ${err.statusCode}: ${err.message}`);
    return true;
  });

test("scrap access rules separate staff from the owner and reject malformed ids", () => {
  assert.doesNotThrow(() => assertStaff(staffActor));
  assert.throws(() => assertStaff(ownerActor), (err) => err.statusCode === 403);
  assert.throws(() => assertStaff({ userId: STAFF, role: "" }), (err) => err.statusCode === 403);

  assert.doesNotThrow(() => assertOwner(ownerActor));
  assert.throws(() => assertOwner(staffActor), (err) => err.statusCode === 403);

  assert.equal(assertUuid(ORDER, "Scrap order"), ORDER);
  assert.throws(() => assertUuid("not-a-uuid", "Scrap order"), (err) => err.statusCode === 404);
  assert.throws(() => assertUuid(undefined, "Scrap order"), (err) => err.statusCode === 404);
});

test("evidence photos must be one to ten real JPEG, PNG or WebP images", () => {
  assert.throws(() => images.prepareImages(undefined), (err) => err.statusCode === 400);
  assert.throws(() => images.prepareImages([]), (err) => err.statusCode === 400);
  assert.throws(
    () => images.prepareImages(Array.from({ length: MAX_IMAGES_PER_ORDER + 1 }, () => ({ buffer: jpeg }))),
    (err) => err.statusCode === 400,
  );
  assert.throws(() => images.prepareImages([{ buffer: Buffer.from("not an image") }]), (err) => err.statusCode === 415);
  assert.throws(() => images.prepareImages([{ buffer: Buffer.alloc(0) }]), (err) => err.statusCode === 415);

  assert.deepEqual(
    images.prepareImages([{ buffer: jpeg }, { buffer: png }, { buffer: webp }]).map((image) => image.mimeType),
    ["image/jpeg", "image/png", "image/webp"],
  );
});

test("only a staff member can open a scrap order for an expired lot", async () => {
  await rejects(
    () => service.createScrapOrder(BUSINESS, ownerActor, { lotItemId: LOT_ITEM, ...dossier }, [{ buffer: jpeg }]),
    403,
  );

  await rejects(
    () => service.createScrapOrder(BUSINESS, staffActor, { lotItemId: LOT_ITEM, ...dossier, causeCode: "SPOILED" }, [{ buffer: jpeg }]),
    400,
  );

  // A lot that still has shelf life is not expired, so it cannot be scrapped.
  state.lotItem = { ...state.lotItem, status: "UNUSABLE", expirationDate: new Date(Date.now() + 90 * 86_400_000) };
  await rejects(
    () => service.createScrapOrder(BUSINESS, staffActor, { lotItemId: LOT_ITEM, ...dossier }, [{ buffer: jpeg }]),
    409,
  );

  // A lot that was already scrapped has nothing left to scrap.
  state.lotItem = { ...state.lotItem, status: "SCRAPPED", expirationDate: new Date("2020-01-01T00:00:00Z") };
  await rejects(
    () => service.createScrapOrder(BUSINESS, staffActor, { lotItemId: LOT_ITEM, ...dossier }, [{ buffer: jpeg }]),
    409,
  );

  state.lotItem = null;
  await rejects(
    () => service.createScrapOrder(BUSINESS, staffActor, { lotItemId: LOT_ITEM, ...dossier }, [{ buffer: jpeg }]),
    404,
  );
});

test("a product with no lot cannot be scrapped", async () => {
  await rejects(
    () => service.createScrapOrder(BUSINESS, staffActor, { variantId: VARIANT, ...dossier }, [{ buffer: jpeg }]),
    400,
  );
});

test("the order always covers the whole stock of the lot item", async () => {
  const files = [{ buffer: jpeg }];
  const base = { lotItemId: LOT_ITEM, ...dossier };
  // The last create call, so a second order in the same test is not confused with the first.
  const lastOrder = () => {
    const creates = calls.filter(([key]) => key === "orderCreate");
    return creates[creates.length - 1][1].data;
  };

  // The server reads the balance, so the quantity is never stated by the staff member.
  state.balance = { id: "balance-1", quantityOnHand: 10, damagedQuantity: 2 };
  state.lastScrapCode = { scrapCode: "SCRAP-2026-00001" };
  await service.createScrapOrder(BUSINESS, staffActor, base, files);
  assert.equal(lastOrder().scrapQty, 12, "the whole stock of the lot item is scrapped");
  // The lot still holds damaged goods, so the order is recorded as a loss of damaged stock.
  assert.equal(lastOrder().scrapSource, "DAMAGED_STOCK");

  // A lot that holds nothing but sellable stock is recorded as sellable stock.
  state.balance = { id: "balance-1", quantityOnHand: 10, damagedQuantity: 0 };
  await service.createScrapOrder(BUSINESS, staffActor, base, files);
  assert.equal(lastOrder().scrapQty, 10);
  assert.equal(lastOrder().scrapSource, "SELLABLE_STOCK");

  // A lot without any stock left has nothing to scrap.
  state.balance = { id: "balance-1", quantityOnHand: 0, damagedQuantity: 0 };
  await rejects(() => service.createScrapOrder(BUSINESS, staffActor, base, files), 409);

  state.balance = { id: "balance-1", quantityOnHand: 10, damagedQuantity: 2 };
  state.existingScrapOrder = { scrapCode: "SCRAP-TEST", status: "PENDING" };
  await rejects(() => service.createScrapOrder(BUSINESS, staffActor, base, files), 409);
});

test("a scrap order stores its photos and quarantines the whole lot", async () => {
  state.lastScrapCode = { scrapCode: `SCRAP-${new Date().getFullYear()}-00001` };

  const created = await service.createScrapOrder(
    BUSINESS,
    staffActor,
    { lotItemId: LOT_ITEM, ...dossier },
    [{ buffer: jpeg }, { buffer: png }],
  );

  const data = call("orderCreate")[1].data;
  assert.equal(data.businessId, BUSINESS);
  assert.equal(data.variantId, VARIANT);
  // The balance holds 10 sellable and 2 damaged units, and the order covers all of them.
  assert.equal(data.scrapQty, 12);
  assert.equal(data.causeCode, "EXPIRED");
  // The reason follows the cause code, so the two can never disagree.
  assert.equal(data.scrapReason, "Hết hạn sử dụng");
  assert.equal(data.scrapSource, "DAMAGED_STOCK");
  assert.equal(data.status, "PENDING");
  assert.equal(data.createdBy, STAFF);
  assert.equal(data.scrapCode, `SCRAP-${new Date().getFullYear()}-00002`);
  assert.equal(data.images.create.length, 2);
  assert.equal(data.images.create[0].businessId, BUSINESS);
  assert.equal(data.images.create[0].mimeType, "image/jpeg");
  assert.equal(uploads.length, 2);
  assert.equal(created.id, ORDER);

  // The lot goes into quarantine together with the order: the whole lot, not only the scrapped part.
  const quarantine = call("lotItemUpdate")[1].data;
  assert.equal(quarantine.status, "QUARANTINED");
  assert.equal(quarantine.quarantineQty, 12, "the whole stock of the lot is quarantined");
  assert.equal(quarantine.quarantinedBy, STAFF);
});

test("a scrap order is refused when the scanned label points at another lot", async () => {
  // The label names another lot item, so the order is about other goods.
  state.scannedLotItem = { id: "77777777-7777-4777-8777-777777777777" };
  await rejects(
    () => service.createScrapOrder(BUSINESS, staffActor, { lotItemId: LOT_ITEM, ...dossier, scannedBarcode: "LI-2026-00002" }, [{ buffer: jpeg }]),
    409,
  );
  assert.equal(calls.some(([key]) => key === "orderCreate"), false, "no order is created");
  assert.equal(uploads.length, 0, "no photo is uploaded");

  // No lot item of this business carries that code.
  state.scannedLotItem = null;
  await rejects(
    () => service.createScrapOrder(BUSINESS, staffActor, { lotItemId: LOT_ITEM, ...dossier, scannedBarcode: "LI-2026-99999" }, [{ buffer: jpeg }]),
    404,
  );
  assert.equal(calls.some(([key]) => key === "orderCreate"), false, "no order is created");
});

test("a scrap order keeps the scanned label and the approval checks it again", async () => {
  state.lastScrapCode = { scrapCode: "SCRAP-2026-00001" };

  await service.createScrapOrder(
    BUSINESS,
    staffActor,
    { lotItemId: LOT_ITEM, ...dossier, scannedBarcode: "li-2026-00001" },
    [{ buffer: jpeg }],
  );

  const data = call("orderCreate")[1].data;
  assert.equal(data.scannedBarcode, "LI-2026-00001", "the code is stored as it is read on the label");

  // The approval checks the label again: a lot item whose code changed stops the approval.
  state.order = { ...state.order, scannedBarcode: "LI-2026-00001" };
  state.lotItem = { ...state.lotItem, barcode: "LI-2026-00009" };
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] }), 409);
  assert.equal(calls.some(([key]) => key === "ledgerCreate"), false);

  state.lotItem = { ...state.lotItem, barcode: "LI-2026-00001" };
  await service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] });
  assert.equal(call("orderUpdate")[1].data.status, "COMPLETED");
});

test("an order raised before the label scan is approved as it is", async () => {
  state.order = { ...state.order, scannedBarcode: null };

  await service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] });

  assert.equal(call("orderUpdate")[1].data.status, "COMPLETED");
  assert.ok(call("orderUpdate")[1].data.disposalDate instanceof Date, "approval also records physical disposal");
});

test("scrap approval needs an owner, the reviewed photos and a quarantined lot", async () => {  await rejects(() => service.approveScrapOrder(BUSINESS, staffActor, ORDER, { reviewedImageIds: [] }), 403);
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, {}), 400);
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [1] }), 400);

  state.locked = { id: ORDER, status: "COMPLETED", created_by: STAFF };
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] }), 409);

  state.locked = { id: ORDER, status: "PENDING", created_by: STAFF };
  state.images = [];
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [] }), 409);

  state.images = [{ id: IMAGE_1 }];
  await rejects(
    () => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1, IMAGE_2] }),
    409,
  );

  state.lotItem = { ...state.lotItem, status: "UNUSABLE" };
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] }), 409);

  state.lotItem = { ...state.lotItem, status: "QUARANTINED" };
  state.reduceCount = 0;
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] }), 409);
  assert.equal(calls.some(([key]) => key === "ledgerCreate"), false);
});

test("approval is refused until a second counter is assigned and has sent a count", async () => {
  // Nobody is assigned to the second count: the Owner cannot settle the order alone.
  state.order = { ...state.order, secondCounterUserId: null, secondCounterStatus: "PENDING" };
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] }), 409);
  assert.equal(calls.some(([key]) => key === "ledgerCreate"), false, "nothing is written off");
  assert.equal(calls.some(([key]) => key === "balanceUpdateMany"), false, "stock does not move");
  assert.equal(calls.some(([key]) => key === "orderUpdate"), false, "the order stays pending");

  // Assigned, but the second counter has not accepted the job yet.
  state.order = { ...state.order, secondCounterUserId: SECOND, secondCounterStatus: "PENDING" };
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] }), 409);
  assert.equal(calls.some(([key]) => key === "ledgerCreate"), false);

  // Accepted, but no count has been sent yet.
  state.order = { ...state.order, secondCounterStatus: "ACCEPTED" };
  state.counts = [];
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] }), 409);
  assert.equal(calls.some(([key]) => key === "ledgerCreate"), false);

  // Accepted and counted: the approval goes through.
  state.counts = secondCount();
  await service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] });
  assert.equal(call("orderUpdate")[1].data.status, "COMPLETED");
});

test("approval writes off the damaged goods first and scraps a lot left with nothing", async () => {
  const result = await service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] });

  // The order covers 3 units, the balance holds 2 damaged and 10 sellable ones: the damaged
  // goods go first, the rest comes off the sellable stock.
  const reductions = calls.filter(([key]) => key === "balanceUpdateMany").map(([, args]) => args);
  assert.equal(reductions.length, 2, "the write-off spans both pools");
  assert.equal(reductions[0].data.damagedQuantity.decrement, 2);
  assert.equal(reductions[0].where.damagedQuantity.gte, 2);
  assert.equal(reductions[1].data.quantityOnHand.decrement, 1);
  assert.equal(reductions[1].where.quantityOnHand.gte, 1);

  const ledger = call("ledgerCreate")[1].data;
  assert.equal(ledger.transactionType, "SCRAP_DISPOSAL");
  assert.equal(ledger.quantityChanged, -3);
  assert.equal(ledger.balanceAfter, 5);
  assert.equal(ledger.referenceDocType, "SCRAP_ORDER");
  assert.equal(ledger.referenceDocId, ORDER);
  assert.equal(ledger.totalCostValue.toFixed(2), "-30.00");

  assert.equal(call("lotItemUpdate")[1].data.status, "SCRAPPED");
  assert.equal(call("orderUpdate")[1].data.status, "COMPLETED");
  assert.equal(call("orderUpdate")[1].data.totalLossValue.toFixed(2), "30.00");

  assert.equal(result.inventoryReduced, 3);
  assert.equal(result.lossAmount, 30);
  assert.equal(result.lotScrapped, true);
  assert.equal(result.ledgerCreated, true);
});

test("approval keeps the quarantine when stock and quarantined units remain", async () => {
  state.lotItem = { ...state.lotItem, quarantineQty: 5 };
  state.lotStock = { _sum: { quantityOnHand: 0, damagedQuantity: 4 } };

  const result = await service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] });

  const update = call("lotItemUpdate")[1].data;
  assert.deepEqual(update, { quarantineQty: 2, quarantineDefectiveQty: null });
  assert.equal(result.lotScrapped, false);
});

test("approval clears the quarantine and recalculates the lot when nothing is left quarantined", async () => {
  state.lotItem = { ...state.lotItem, quarantineQty: null };
  state.lotStock = { _sum: { quantityOnHand: 4, damagedQuantity: 0 } };

  const result = await service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] });

  const update = call("lotItemUpdate")[1].data;
  assert.equal(update.quarantineQty, null);
  assert.equal(update.quarantinedAt, null);
  assert.equal(update.quarantinedBy, null);
  assert.equal(update.quarantineNote, null);
  assert.ok(["HEALTHY", "WARNING", "UNUSABLE"].includes(update.status));
  assert.equal(result.lotScrapped, false);
});

test("rejection records a known reason code and only accepts a pending order", async () => {
  await rejects(() => service.rejectScrapOrder(BUSINESS, staffActor, ORDER, { reasonCode: "OTHER" }), 403);
  await rejects(() => service.rejectScrapOrder(BUSINESS, ownerActor, ORDER, { reasonCode: "NOPE" }), 400);
  await rejects(
    () => service.rejectScrapOrder(BUSINESS, ownerActor, ORDER, { reasonCode: "OTHER", note: "x".repeat(101) }),
    400,
  );
  await rejects(() => service.rejectScrapOrder(BUSINESS, ownerActor, ORDER, { reasonCode: "OTHER", note: 5 }), 400);

  state.locked = { id: ORDER, status: "COMPLETED", created_by: STAFF };
  await rejects(() => service.rejectScrapOrder(BUSINESS, ownerActor, ORDER, { reasonCode: "OTHER" }), 409);

  state.locked = { id: ORDER, status: "PENDING", created_by: STAFF };
  await rejects(() => service.rejectScrapOrder(BUSINESS, ownerActor, ORDER, { reasonCode: "OTHER" }), 409);
  state.locked = { ...state.locked, second_counter_user_id: SECOND, second_counter_status: "ACCEPTED" };
  state.counts = [];
  await rejects(() => service.rejectScrapOrder(BUSINESS, ownerActor, ORDER, { reasonCode: "OTHER" }), 409);
  assert.equal(calls.some(([key]) => key === "orderUpdate"), false, "no decision before the second count");
  state.counts = secondCount();
  await service.rejectScrapOrder(BUSINESS, ownerActor, ORDER, {
    reasonCode: REJECTION_REASON_CODES[1],
    note: "  Ảnh mờ  ",
  });

  const data = call("orderUpdate")[1].data;
  assert.equal(data.status, "REJECTED");
  assert.equal(data.rejectedBy, OWNER);
  assert.equal(data.rejectionReasonCode, "PHOTO_UNCLEAR");
  assert.equal(data.rejectionNote, "Ảnh mờ");
});

test("a scrap order is never edited or deleted once created", async () => {
  // The order is a snapshot of what was found on the shelf, so no endpoint changes or removes it
  // after creation; only the Owner's approve/reject/cancel move it on.
  assert.equal(typeof service.updateScrapOrder, "undefined");
  assert.equal(typeof service.deleteScrapOrder, "undefined");
});

test("scrap statistics count only approved orders as a loss", async () => {
  state.statusGroups = [
    { status: "PENDING", _count: { _all: 2 } },
    { status: "COMPLETED", _count: { _all: 3 } },
    { status: "REJECTED", _count: { _all: 4 } },
    { status: "CANCELLED", _count: { _all: 1 } },
  ];
  state.sourceGroups = [
    { scrapSource: "DAMAGED_STOCK", _count: { _all: 5 } },
    { scrapSource: "SELLABLE_STOCK", _count: { _all: 4 } },
  ];
  state.lossAggregate = { _sum: { totalLossValue: new Prisma.Decimal("125.50") } };

  const stats = await service.getScrapStatistics(BUSINESS);

  assert.equal(stats.pendingCount, 2);
  assert.equal(stats.completedCount, 3);
  assert.equal(stats.rejectedCount, 4);
  assert.equal(stats.cancelledCount, 1);
  assert.equal(stats.totalLossValue, 125.5);
  assert.deepEqual(stats.bySource, { DAMAGED_STOCK: 5, SELLABLE_STOCK: 4 });
  assert.equal(call("orderAggregate")[1].where.status, "COMPLETED");
});

test("only the owner can cancel, and only a pending order", async () => {
  await rejects(() => service.cancelScrapOrder(BUSINESS, staffActor, ORDER, {}), 403);
  await rejects(() => service.cancelScrapOrder(BUSINESS, ownerActor, "not-a-uuid", {}), 404);
  await rejects(() => service.cancelScrapOrder(BUSINESS, ownerActor, ORDER, { note: 5 }), 400);
  await rejects(() => service.cancelScrapOrder(BUSINESS, ownerActor, ORDER, { note: "x".repeat(101) }), 400);

  state.locked = { id: ORDER, status: "COMPLETED", created_by: STAFF };
  await rejects(() => service.cancelScrapOrder(BUSINESS, ownerActor, ORDER, {}), 409);

  state.locked = { id: ORDER, status: "PENDING", created_by: STAFF };
  await service.cancelScrapOrder(BUSINESS, ownerActor, ORDER, {});
  assert.equal(call("orderUpdate")[1].data.status, "CANCELLED");
});

test("cancelling records who closed the order and leaves stock, the ledger and the lot alone", async () => {
  await service.cancelScrapOrder(BUSINESS, ownerActor, ORDER, { note: "  Nhân viên đã nghỉ việc  " });

  const data = call("orderUpdate")[1].data;
  assert.equal(data.status, "CANCELLED");
  assert.equal(data.cancelledBy, OWNER);
  assert.ok(data.cancelledAt instanceof Date);
  assert.equal(data.cancelledNote, "Nhân viên đã nghỉ việc");
  assert.equal(calls.some(([key]) => key === "balanceUpdateMany"), false, "cancel does not move stock");
  assert.equal(calls.some(([key]) => key === "ledgerCreate"), false, "cancel writes no ledger row");
  assert.equal(calls.some(([key]) => key === "lotItemUpdate"), false, "the lot item stays quarantined");
});

test("a SKU locked for a stock audit cannot be quarantined, scrapped or have a scrap approved", async () => {
  state.variantLock = { isLockedForAudit: true };

  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] }), 409);
  assert.equal(calls.some(([key]) => key === "balanceUpdateMany"), false);

  state.lotItem = { ...state.lotItem, variant: { ...state.lotItem.variant, isLockedForAudit: true } };
  await rejects(
    () => service.createScrapOrder(BUSINESS, staffActor, { lotItemId: LOT_ITEM, ...dossier }, [{ buffer: jpeg }]),
    409,
  );
  assert.equal(uploads.length, 0, "no photo is uploaded for a locked SKU");

  state.lotItem = { ...state.lotItem, variant: { ...state.lotItem.variant, isLockedForAudit: false } };
  state.inProgressAuditItem = { id: "audit-item-1" };
  await rejects(
    () => service.createScrapOrder(BUSINESS, staffActor, { lotItemId: LOT_ITEM, ...dossier }, [{ buffer: jpeg }]),
    409,
  );
  await rejects(
    () => scrapTaskService.assignScrapTask(BUSINESS, ownerActor, { lotItemId: LOT_ITEM, assignedToUserId: STAFF }),
    409,
  );
});

test("a lot the Owner handed to one employee is reserved for that employee", async () => {
  state.lotItem = { ...state.lotItem, scrapAssignedToUserId: STAFF };

  // Another employee cannot file the order for a lot that was given away.
  await rejects(
    () => service.createScrapOrder(BUSINESS, { userId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", role: "STAFF" }, { lotItemId: LOT_ITEM, ...dossier }, [{ buffer: jpeg }]),
    403,
  );
  assert.equal(calls.some(([key]) => key === "orderCreate"), false, "no order is created");

  // The employee the lot was given to files it, and the task is done afterwards.
  state.lastScrapCode = { scrapCode: "SCRAP-2026-00001" };
  await service.createScrapOrder(BUSINESS, staffActor, { lotItemId: LOT_ITEM, ...dossier }, [{ buffer: jpeg }]);
  const quarantine = call("lotItemUpdate")[1].data;
  assert.equal(quarantine.scrapAssignedToUserId, null, "the task is cleared when the order exists");
});

test("a lot nobody was given can still be scrapped by any employee", async () => {
  state.lotItem = { ...state.lotItem, scrapAssignedToUserId: null };
  state.lastScrapCode = { scrapCode: "SCRAP-2026-00001" };

  await service.createScrapOrder(
    BUSINESS,
    { userId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", role: "STAFF" },
    { lotItemId: LOT_ITEM, ...dossier },
    [{ buffer: jpeg }],
  );
  assert.equal(calls.some(([key]) => key === "orderCreate"), true, "the order is created");
});

test("only the Owner can hand a lot over, and only to an employee", async () => {
  // A staff member cannot put the lot on someone's desk.
  await rejects(
    () => scrapTaskService.assignScrapTask(BUSINESS, staffActor, { lotItemId: LOT_ITEM, assignedToUserId: STAFF }),
    403,
  );

  // No employee chosen.
  await rejects(
    () => scrapTaskService.assignScrapTask(BUSINESS, ownerActor, { lotItemId: LOT_ITEM, assignedToUserId: "" }),
    400,
  );

  // The Owner settles the order himself, so he is never the one who files it.
  state.membership = { role: { code: "OWNER" } };
  await rejects(
    () => scrapTaskService.assignScrapTask(BUSINESS, ownerActor, { lotItemId: LOT_ITEM, assignedToUserId: OWNER }),
    400,
  );
});

test("the Owner hands an expired lot over to an employee", async () => {
  const task = await scrapTaskService.assignScrapTask(BUSINESS, ownerActor, {
    lotItemId: LOT_ITEM,
    assignedToUserId: STAFF,
  });

  const data = call("lotItemUpdate")[1].data;
  assert.equal(data.scrapAssignedToUserId, STAFF);
  assert.equal(data.scrapAssignedBy, OWNER);
  assert.ok(data.scrapAssignedAt instanceof Date);
  assert.equal(task.assignedToUserId, STAFF);

  // The Owner takes the task back, so any employee may file the order again.
  await scrapTaskService.unassignScrapTask(BUSINESS, ownerActor, LOT_ITEM);
  const removed = calls.filter(([key]) => key === "lotItemUpdate").pop()[1].data;
  assert.equal(removed.scrapAssignedToUserId, null);
  assert.equal(removed.scrapAssignedBy, null);
  assert.equal(removed.scrapAssignedAt, null);
});

test("a lot that still has shelf life can be handed over too, since the owner may want it off the shelf", async () => {
  // The Owner may want a healthy lot taken off the shelf, so the expiry date does not block
  // handing it over. Only a lot with nothing left has nothing to scrap.
  state.lotItem = { ...state.lotItem, expirationDate: new Date("2027-01-01T00:00:00Z") };

  const task = await scrapTaskService.assignScrapTask(BUSINESS, ownerActor, { lotItemId: LOT_ITEM, assignedToUserId: STAFF });
  assert.equal(call("lotItemUpdate")[1].data.scrapAssignedToUserId, STAFF);
  assert.equal(task.assignedToUserId, STAFF);
});

test("a lot with nothing left, sellable or broken, is not handed over", async () => {
  state.balance = { id: "balance-1", quantityOnHand: 0, damagedQuantity: 0 };
  await rejects(
    () => scrapTaskService.assignScrapTask(BUSINESS, ownerActor, { lotItemId: LOT_ITEM, assignedToUserId: STAFF }),
    409,
  );
  assert.equal(calls.some(([key]) => key === "lotItemUpdate"), false, "no task is written");

  // Broken units alone are still something to scrap.
  state.balance = { id: "balance-1", quantityOnHand: 0, damagedQuantity: 2 };
  await scrapTaskService.assignScrapTask(BUSINESS, ownerActor, { lotItemId: LOT_ITEM, assignedToUserId: STAFF });
  assert.equal(call("lotItemUpdate")[1].data.scrapAssignedToUserId, STAFF);
});

test("a lot that already has an order waiting for review is not handed over", async () => {
  state.existingScrapOrder = { scrapCode: "SCRAP-TEST", status: "PENDING" };

  await rejects(
    () => scrapTaskService.assignScrapTask(BUSINESS, ownerActor, { lotItemId: LOT_ITEM, assignedToUserId: STAFF }),
    409,
  );
  assert.equal(calls.some(([key]) => key === "lotItemUpdate"), false, "no task is written");
});

const ASSIGNER = "88888888-8888-4888-8888-888888888888";
const secondActor = { userId: SECOND, role: "STAFF" };
const assignerActor = { userId: ASSIGNER, role: "STAFF" };

test("the order's creator or the Owner can hand the second count to a colleague, who must accept", async () => {
  // Nothing has been counted yet, so the second count can still be handed out.
  state.counts = [];
  // The creator of the order is the one assigning here.
  state.locked = { id: ORDER, status: "PENDING", created_by: ASSIGNER };

  // Staff cannot assign themselves; someone else must hand them the job.
  await rejects(() => service.assignScrapSecondCounter(BUSINESS, assignerActor, ORDER, { secondCounterUserId: ASSIGNER }), 400);

  // The assignee cannot be the creator, even when the Owner assigns.
  await rejects(() => service.assignScrapSecondCounter(BUSINESS, ownerActor, ORDER, { secondCounterUserId: ASSIGNER }), 400);

  await service.assignScrapSecondCounter(BUSINESS, assignerActor, ORDER, { secondCounterUserId: SECOND });
  const assigned = call("orderUpdate")[1].data;
  assert.equal(assigned.secondCounterUserId, SECOND);
  assert.equal(assigned.secondCounterStatus, "PENDING", "assignment waits for the colleague to agree");

  // A staff member who is neither the Owner nor the creator cannot assign - including the
  // assigned second counter, who can only accept or decline.
  state.locked = { ...state.locked, created_by: STAFF, second_counter_user_id: SECOND, second_counter_status: "PENDING" };
  await rejects(() => service.assignScrapSecondCounter(BUSINESS, assignerActor, ORDER, { secondCounterUserId: STAFF }), 403);
  await rejects(() => service.assignScrapSecondCounter(BUSINESS, secondActor, ORDER, { secondCounterUserId: STAFF }), 403);

  // A different staff member cannot answer for the assignee.
  await rejects(() => service.respondScrapSecondCounter(BUSINESS, assignerActor, ORDER, { action: "accept" }), 403);

  // Declining without a reason is refused.
  await rejects(() => service.respondScrapSecondCounter(BUSINESS, secondActor, ORDER, { action: "decline" }), 400);

  await service.respondScrapSecondCounter(BUSINESS, secondActor, ORDER, { action: "accept" });
  const accepted = calls.filter(([key]) => key === "orderUpdate").pop()[1].data;
  assert.equal(accepted.secondCounterStatus, "ACCEPTED");
});

test("once both counts are in, the second count cannot be handed out again", async () => {
  state.locked = { id: ORDER, status: "PENDING", created_by: ASSIGNER };
  state.counts = [{ countedQty: 2, countedDamagedQty: 0, submittedAt: new Date() }];
  calls.length = 0;

  await rejects(() => service.assignScrapSecondCounter(BUSINESS, ownerActor, ORDER, { secondCounterUserId: SECOND }), 409);

  assert.equal(calls.some(([key]) => key === "countDeleteMany"), false, "the submitted count is never wiped");
  assert.equal(calls.some(([key]) => key === "orderUpdate"), false, "nothing is reassigned");
});

test("the second counter sends their count once; a second send cannot add more photos", async () => {
  state.locked = { id: ORDER, status: "PENDING", created_by: STAFF, second_counter_user_id: SECOND, second_counter_status: "ACCEPTED" };
  // The counter stands in front of the goods, so the order's lot carries the scanned label.
  state.order = { ...state.order, lotItem: { barcode: "LI-2026-00001" } };
  state.myCountRow = null;

  await service.recordScrapCount(BUSINESS, secondActor, ORDER, { countedQty: 3, scannedBarcode: "LI-2026-00001" }, [{ buffer: jpeg }]);
  assert.equal(calls.some(([key]) => key === "countCreate"), true, "the count is written");

  // Once submitted, the number and the evidence photos are final.
  state.myCountRow = { submittedAt: new Date() };
  calls.length = 0;
  uploads.length = 0;
  await rejects(() => service.recordScrapCount(BUSINESS, secondActor, ORDER, { countedQty: 2, scannedBarcode: "LI-2026-00001" }, [{ buffer: png }]), 409);
  assert.equal(calls.some(([key]) => key === "countCreate"), false, "nothing is written");
  assert.equal(uploads.length, 0, "the extra photo is not stored");
});

test("declining the second count clears the assignment and keeps the reason", async () => {
  state.locked = { id: ORDER, status: "PENDING", created_by: STAFF, second_counter_user_id: SECOND, second_counter_status: "PENDING" };

  await service.respondScrapSecondCounter(BUSINESS, secondActor, ORDER, { action: "decline", note: "Đang nghỉ phép" });

  const updated = call("orderUpdate")[1].data;
  assert.equal(updated.secondCounterUserId, null);
  assert.equal(updated.secondCounterNote, "Đang nghỉ phép");
  assert.equal(calls.some(([key]) => key === "countDeleteMany"), true, "the old count is cleared");
});

test("the Owner can reassign a PENDING second counter to another employee", async () => {
  state.counts = [{ id: "old-count", counterUserId: SECOND, submittedAt: null }];
  state.locked = {
    id: ORDER,
    status: "PENDING",
    created_by: STAFF,
    second_counter_user_id: SECOND,
    second_counter_status: "PENDING",
  };
  calls.length = 0;

  // The creator cannot reassign an unanswered assignment.
  await rejects(
    () => service.assignScrapSecondCounter(BUSINESS, { userId: STAFF, role: "STAFF" }, ORDER, { secondCounterUserId: ASSIGNER }),
    409,
  );

  await service.assignScrapSecondCounter(BUSINESS, ownerActor, ORDER, { secondCounterUserId: ASSIGNER });
  const reassigned = call("orderUpdate")[1].data;
  assert.equal(reassigned.secondCounterUserId, ASSIGNER);
  assert.equal(reassigned.secondCounterStatus, "PENDING");
  assert.deepEqual(
    call("countDeleteMany")[1].where.counterUserId,
    { not: STAFF },
    "non-creator count rows are cleared",
  );

  // Once the second counter accepted, the Owner cannot reassign anymore.
  state.locked = { ...state.locked, second_counter_user_id: ASSIGNER, second_counter_status: "ACCEPTED" };
  calls.length = 0;
  await rejects(
    () => service.assignScrapSecondCounter(BUSINESS, ownerActor, ORDER, { secondCounterUserId: SECOND }),
    409,
  );
  assert.equal(calls.some(([key]) => key === "orderUpdate"), false, "an accepted assignment is not replaced");
});

test("the Owner still assigns the second counter as before", async () => {
  state.counts = [];
  state.locked = { id: ORDER, status: "PENDING", created_by: STAFF };

  await service.assignScrapSecondCounter(BUSINESS, ownerActor, ORDER, { secondCounterUserId: SECOND });

  const assigned = call("orderUpdate")[1].data;
  assert.equal(assigned.secondCounterUserId, SECOND);
  assert.equal(assigned.secondCounterStatus, "PENDING");
});

test("a conflict needs the Owner to choose a count; the chosen count is what is written off", async () => {
  const conflictOrder = () => {
    state.order = {
      ...state.order,
      scrapQty: 3,
      scrapScope: "LOT_EXPIRED",
      secondCounterUserId: SECOND,
      secondCounterStatus: "ACCEPTED",
    };
    state.counts = [{ countedQty: 2, countedDamagedQty: 0, submittedAt: new Date() }];
    state.balance = { id: "balance-1", quantityOnHand: 10, damagedQuantity: 2, heldQuantity: 0 };
    state.lotItem = { ...state.lotItem, status: "QUARANTINED", quarantineQty: 3, quarantineDefectiveQty: null };
    calls.length = 0;
  };

  // Without a choice the approval is refused and nothing is written off.
  conflictOrder();
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1] }), 409);
  assert.equal(calls.some(([key]) => key === "ledgerCreate"), false);
  await rejects(() => service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1], countSource: "BOTH" }), 400);

  // Choosing the second counter writes off their number; the creator's scrapQty stays 3.
  conflictOrder();
  const secondResult = await service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1], countSource: "SECOND_COUNTER" });
  const completedSecond = call("orderUpdate")[1].data;
  assert.equal(completedSecond.approvedQty, 2);
  assert.equal(completedSecond.countSourceChosen, "SECOND_COUNTER");
  assert.equal(completedSecond.totalLossValue.toFixed(2), "20.00");
  assert.equal(secondResult.inventoryReduced, 2);
  assert.equal(call("ledgerCreate")[1].data.quantityChanged, -2);
  assert.equal(state.order.scrapQty, 3, "the creator's original count is not overwritten");

  // Choosing the creator keeps the previous behaviour.
  conflictOrder();
  const creatorResult = await service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1], countSource: "CREATOR" });
  const completedCreator = call("orderUpdate")[1].data;
  assert.equal(completedCreator.approvedQty, 3);
  assert.equal(completedCreator.countSourceChosen, "CREATOR");
  assert.equal(creatorResult.inventoryReduced, 3);
});

test("a smaller chosen count returns the excess held units to the shelf", async () => {
  state.order = {
    ...state.order,
    scrapQty: 5,
    scrapScope: "SELLABLE_UNITS",
    secondCounterUserId: SECOND,
    secondCounterStatus: "ACCEPTED",
  };
  state.counts = [{ countedQty: 3, countedDamagedQty: 0, submittedAt: new Date() }];
  state.balance = { id: "balance-1", quantityOnHand: 10, damagedQuantity: 0, heldQuantity: 5 };
  state.lotItem = { ...state.lotItem, status: "HEALTHY", quarantineQty: null };

  const result = await service.approveScrapOrder(BUSINESS, ownerActor, ORDER, { reviewedImageIds: [IMAGE_1], countSource: "SECOND_COUNTER" });

  const updates = calls.filter(([key]) => key === "balanceUpdateMany").map(([, args]) => args);
  // New scrap orders only mark held units: the shelf was never reduced, so the excess mark is
  // cleared instead of being added back to quantityOnHand.
  assert.equal(updates[0].data.quantityOnHand, undefined);
  assert.equal(updates[0].data.heldQuantity.decrement, 2);
  assert.equal(updates[1].data.heldQuantity.decrement, 3, "only the chosen quantity is written off the held bucket");
  assert.equal(result.inventoryReduced, 3);
  assert.equal(call("orderUpdate")[1].data.totalLossValue.toFixed(2), "30.00");
});

test("the second counter counts blind: they never receive the creator's number or the agreement", async () => {
  // Before the second counter submits, the Owner still sees the creator's first count and a
  // NOT_STARTED agreement; the creator's count row must never be mistaken for the second's.
  state.order = { ...state.order, createdBy: STAFF, secondCounterUserId: SECOND, secondCounterStatus: "ACCEPTED", scrapQty: 1 };
  state.counts = [{ countedQty: 1, countedDamagedQty: 0, submittedAt: new Date(), counterUserId: STAFF }];
  state.order = { ...state.order, counts: state.counts };
  const pendingSecond = await service.getScrapOrder(BUSINESS, ORDER, true, ownerActor);
  assert.equal(pendingSecond.countAgreement, "NOT_STARTED");
  assert.equal(pendingSecond.scrapQty, 1);
  assert.deepEqual(pendingSecond.counts.map((c) => c.countedQty), [1]);
  assert.deepEqual(pendingSecond.counts.map((c) => c.counterUserId), [STAFF], "the only count is the creator's, not the second counter's");

  state.order = { ...state.order, createdBy: STAFF, secondCounterUserId: SECOND, scrapQty: 3 };
  state.balance = { id: "balance-1", quantityOnHand: 10, damagedQuantity: 2, heldQuantity: 0 };
  state.counts = [
    { countedQty: 3, countedDamagedQty: 0, submittedAt: new Date(), counterUserId: STAFF },
    { countedQty: 2, countedDamagedQty: 0, submittedAt: new Date(), counterUserId: SECOND },
  ];
  // The order is read with its count rows, so the service can show each viewer only their own.
  state.order = { ...state.order, counts: state.counts };

  // The second counter only sees their own count, and neither the number nor the agreement.
  const forSecond = await service.getScrapOrder(BUSINESS, ORDER, false, { userId: SECOND, role: "STAFF" });
  assert.equal(forSecond.scrapQty, null);
  assert.equal(forSecond.countAgreement, null);
  assert.deepEqual(forSecond.counts.map((c) => c.countedQty), [2]);

  // The creator keeps their own number but is not told whether the two counts agree.
  const forCreator = await service.getScrapOrder(BUSINESS, ORDER, false, staffActor);
  assert.equal(forCreator.scrapQty, 3);
  assert.equal(forCreator.countAgreement, null);
  assert.deepEqual(forCreator.counts.map((c) => c.countedQty), [3]);

  // The Owner sees both counts and the agreement.
  const forOwner = await service.getScrapOrder(BUSINESS, ORDER, true, ownerActor);
  assert.equal(forOwner.scrapQty, 3);
  assert.equal(forOwner.countAgreement, "CONFLICT");
  assert.deepEqual(forOwner.counts.map((c) => c.countedQty), [3, 2]);

  // New orders keep held units on the shelf, so the ceiling is plain quantityOnHand (10, then 1).
  const maxCountable = 10;
  assert.equal(forOwner.maxCountable, maxCountable);
  assert.equal(forSecond.maxCountable, maxCountable);
  assert.equal(forCreator.maxCountable, maxCountable);
  state.balance = { ...state.balance, quantityOnHand: 1, damagedQuantity: 0, heldQuantity: 5 };
  assert.equal((await service.getScrapOrder(BUSINESS, ORDER, false, { userId: SECOND, role: "STAFF" })).maxCountable, 1);
});

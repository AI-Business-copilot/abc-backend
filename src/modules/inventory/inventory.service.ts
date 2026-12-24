import { assertOpeningStockAllowed, lockCostVariants, postInventoryCost } from "./inventory-cost";
import { Prisma, StockTransactionType } from "@prisma/client";

import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { generateLotItemBarcode } from "./services/lot-code";
import { LotStatusService } from "./services/lot-status.service";
import { loadLotHandling } from "./services/lot-handling";
import { openingStockDocumentService } from "./services/opening-stock-document.service";

const num = (value: unknown) => Number(value ?? 0);
const likeTerm = (value: string) => `%${value.replace(/[%_]/g, "")}%`;

type OpeningItemInput = {
  variantId?: unknown;
  quantity?: unknown;
  unitCost?: unknown;
  lotNumber?: unknown;
  manufacturingDate?: unknown;
  expirationDate?: unknown;
};

type OpeningSheetBody = {
  note?: unknown;
  items?: unknown;
  apply?: unknown;
};

type LedgerQuery = {
  search?: string;
  type?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
};

const LEDGER_LABELS: Record<string, string> = {
  OPENING_STOCK: "Tồn đầu kỳ",
  PURCHASE_RECEIPT: "Nhập mua PO",
  POS_SALE: "Bán POS",
  CUSTOMER_RETURN: "Khách trả hàng",
  VENDOR_RETURN: "Trả nhà cung cấp",
  STOCK_ADJUSTMENT_IN: "Cân chỉnh tăng",
  STOCK_ADJUSTMENT_OUT: "Cân chỉnh giảm",
  SCRAP_DISPOSAL: "Xuất hủy hàng hỏng",
  SCRAP_HELD: "Tạm giữ để hủy",
};

const STOCK_TYPES = new Set(Object.keys(LEDGER_LABELS));

function monthRange(month: string): { gte: Date; lt: Date } | null {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;
  return {
    gte: new Date(Date.UTC(year, monthIndex, 1)),
    lt: new Date(Date.UTC(year, monthIndex + 1, 1)),
  };
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseDay(value: unknown): Date | null {
  const date = parseDate(value);
  if (!date) return null;
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function isLotTracking(template: { hasLotTracking: boolean | null } | null | undefined): boolean {
  return Boolean(template?.hasLotTracking);
}

async function resolveUser(authUserId: string) {
  const user = await prisma.user.findUnique({ where: { authUserId } });
  if (!user || user.status !== "ACTIVE") {
    throw new HttpError(403, "Tài khoản chưa được đồng bộ với cửa hàng.");
  }
  return user;
}

function normalizeItems(body: OpeningSheetBody) {
  const raw = Array.isArray(body.items) ? (body.items as OpeningItemInput[]) : [];
  if (raw.length === 0) {
    throw new HttpError(400, "Phiếu nạp tồn cần ít nhất một dòng SKU.");
  }
  if (raw.length > 500) {
    throw new HttpError(400, "Mỗi phiếu nạp tồn chỉ hỗ trợ tối đa 500 dòng SKU.");
  }

  return raw.map((item, index) => {
    const variantId = typeof item.variantId === "string" ? item.variantId.trim() : "";
    const quantity = Math.trunc(Number(item.quantity));
    const unitCost = Number(item.unitCost);

    if (!variantId) {
      throw new HttpError(400, `Dòng ${index + 1}: thiếu SKU.`);
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new HttpError(400, `Dòng ${index + 1}: số lượng nạp phải lớn hơn 0.`);
    }
    if (!Number.isFinite(unitCost) || unitCost < 0) {
      throw new HttpError(400, `Dòng ${index + 1}: giá vốn không hợp lệ.`);
    }

    return {
      variantId,
      quantity,
      unitCost: Math.round(unitCost * 100) / 100,
      lotNumber: typeof item.lotNumber === "string" ? item.lotNumber.trim() : "",
      manufacturingDate: parseDay(item.manufacturingDate),
      expirationDate: parseDay(item.expirationDate),
    };
  });
}

type NormalizedItem = ReturnType<typeof normalizeItems>[number];

function assertNoDuplicates(items: NormalizedItem[]) {
  const noLot = new Set<string>();
  const withLot = new Set<string>();
  for (const item of items) {
    const key = `${item.variantId}|${item.lotNumber.toLowerCase()}`;
    if (item.lotNumber) {
      if (withLot.has(key)) {
        throw new HttpError(400, "Một SKU chỉ được xuất hiện một lần cho mỗi số lô.");
      }
      withLot.add(key);
    } else {
      if (noLot.has(item.variantId)) {
        throw new HttpError(400, "Một SKU không quản lý lô chỉ được xuất hiện một lần trong phiếu.");
      }
      noLot.add(item.variantId);
    }
  }
}

async function nextSheetCode(businessId: string) {
  const year = new Date().getFullYear();
  const prefix = `OSTK-${year}-`;
  const last = await prisma.openingStockSheet.findFirst({
    where: { businessId, code: { startsWith: prefix } },
    orderBy: { code: "desc" },
    select: { code: true },
  });
  const sequence = last?.code ? Number(last.code.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(Number.isFinite(sequence) ? sequence : 1).padStart(3, "0")}`;
}

async function loadItemsForSheet(
  tx: Prisma.TransactionClient,
  businessId: string,
  sheetId: string,
  limit: number,
  offset: number,
) {
  return tx.openingStockItem.findMany({
    where: { sheetId },
    include: {
      variant: {
        include: {
          template: { select: { name: true, imageUrl: true, unitOfMeasure: true, hasLotTracking: true } },
          variantAttributeValues: {
            include: {
              attribute: { select: { name: true } },
              attributeValue: { select: { value: true } },
            },
          },
        },
      },
      lotItem: {
        select: {
          id: true,
          manufacturingDate: true,
          expirationDate: true,
          lot: { select: { id: true, lotNumber: true } },
        },
      },
    },
    orderBy: { id: "asc" },
    take: limit,
    skip: offset,
  }).then((items) =>
    Promise.all(
      items.map(async (item) => {
        const balance = await tx.inventoryBalance.aggregate({
          where: { businessId, variantId: item.variantId },
          _sum: { quantityOnHand: true },
        });
        return { item, onHand: balance._sum.quantityOnHand ?? 0 };
      }),
    ),
  );
}

async function writeItems(
  tx: Prisma.TransactionClient,
  businessId: string,
  sheetId: string,
  items: NormalizedItem[],
) {
  const variants = await tx.productVariant.findMany({
    where: { businessId, id: { in: items.map((item) => item.variantId) } },
    include: { template: { select: { hasLotTracking: true } } },
  });
  const variantMap = new Map(variants.map((variant) => [variant.id, variant]));

  for (const item of items) {
    const variant = variantMap.get(item.variantId);
    if (!variant) {
      throw new HttpError(404, "Có SKU không thuộc cửa hàng hiện tại.");
    }

    const tracksLot = isLotTracking(variant.template);
    let lotItemId: string | null = null;

    if (item.lotNumber && item.lotNumber.trim()) {
      const cleanLotNumber = item.lotNumber.trim();

      if (tracksLot && !item.expirationDate) {
        throw new HttpError(400, `SKU ${variant.sku} quản lý lô nên cần nhập hạn sử dụng.`);
      }
      if (item.manufacturingDate && item.expirationDate) {
        const mfg = new Date(item.manufacturingDate);
        const exp = new Date(item.expirationDate);
        if (exp < mfg) {
          throw new HttpError(400, `Hạn sử dụng (${item.expirationDate}) phải lớn hơn hoặc bằng ngày sản xuất (${item.manufacturingDate}).`);
        }
      }

      const lotStatusService = new LotStatusService();
      const calculatedStatus = item.expirationDate
        ? lotStatusService.calculateStatus(item.expirationDate)
        : "HEALTHY";

      const expirationDate = item.expirationDate
        ? new Date(item.expirationDate)
        : new Date(Date.UTC(2099, 11, 31));

      const lot = await tx.productLot.upsert({
        where: {
          businessId_lotNumber: {
            businessId,
            lotNumber: cleanLotNumber,
          },
        },
        create: {
          businessId,
          lotNumber: cleanLotNumber,
        },
        update: {},
      });

      const lotItem = await tx.productLotItem.upsert({
        where: {
          businessId_lotId_variantId: {
            businessId,
            lotId: lot.id,
            variantId: variant.id,
          },
        },
        create: {
          businessId,
          lotId: lot.id,
          variantId: variant.id,
          // The code printed on the label of the goods. It is set once, when the lot item is
          // created, and never changes: a printed label must keep pointing at the same row.
          // The transaction is passed in, so a lot item created earlier in the same transaction
          // is taken into account and no code is handed out twice.
          barcode: await generateLotItemBarcode(businessId, tx),
          manufacturingDate: item.manufacturingDate ? new Date(item.manufacturingDate) : null,
          expirationDate,
          status: calculatedStatus,
          // O ke mac dinh cua SKU duoc gan san khi nap ton, de khong phai chon lai tung lo.
          shelfCellId: variant.defaultShelfCellId ?? null,
        },
        update: {
          manufacturingDate: item.manufacturingDate ? new Date(item.manufacturingDate) : undefined,
          expirationDate,
          status: calculatedStatus,
        },
      });
      lotItemId = lotItem.id;
    } else if (tracksLot) {
      throw new HttpError(400, `SKU ${variant.sku} quản lý lô nên cần nhập số lô.`);
    }

    await tx.openingStockItem.create({
      data: {
        sheetId,
        variantId: variant.id,
        lotItemId,
        quantity: item.quantity,
        unitCost: new Prisma.Decimal(item.unitCost),
      },
    });
  }
}

async function cleanupOrphanLotItems(tx: Prisma.TransactionClient, lotItemIds: string[]) {
  for (const lotItemId of Array.from(new Set(lotItemIds.filter(Boolean)))) {
    const [items, balances, ledger] = await Promise.all([
      tx.openingStockItem.count({ where: { lotItemId } }),
      tx.inventoryBalance.count({ where: { lotItemId } }),
      tx.inventoryLedger.count({ where: { lotItemId } }),
    ]);
    if (items + balances + ledger > 0) continue;

    const deleted = await tx.productLotItem.delete({ where: { id: lotItemId } }).catch(() => null);
    if (!deleted) continue;

    const remaining = await tx.productLotItem.count({ where: { lotId: deleted.lotId } });
    if (remaining === 0) {
      await tx.productLot.delete({ where: { id: deleted.lotId } }).catch(() => undefined);
    }
  }
}

class InventoryService {
  private async sheetRows(businessId: string, sheetId: string, limit: number, offset: number, finance: boolean) {
    const sheet = await prisma.openingStockSheet.findFirst({
      where: { id: sheetId, businessId },
      include: {
        createdByUser: { select: { fullName: true, email: true } },
      },
    });
    if (!sheet) throw new HttpError(404, "Không tìm thấy phiếu nạp tồn.");

    const [totals, pairItems, itemTotal] = await Promise.all([
      prisma.openingStockItem.aggregate({
        where: { sheetId },
        _count: { _all: true },
        _sum: { quantity: true },
      }),
      loadItemsForSheet(prisma, businessId, sheetId, limit, offset),
      prisma.openingStockItem.count({ where: { sheetId } }),
    ]);

    const totalValue = pairItems.reduce(
      (sum, pair) => sum + pair.item.quantity * num(pair.item.unitCost),
      0,
    );
    const documents = await openingStockDocumentService.list(businessId, sheetId).catch(() => []);

    return {
      id: sheet.id,
      code: sheet.code,
      note: sheet.note,
      status: sheet.status,
      createdByName: sheet.createdByUser?.fullName || sheet.createdByUser?.email || "Người dùng",
      createdAt: sheet.createdAt,
      appliedAt: sheet.appliedAt,
      itemTotal,
      documents,
      totals: {
        itemCount: totals._count._all,
        quantity: totals._sum.quantity ?? 0,
        // F10: tong gia tri phieu chi Owner duoc xem; dong gia nhap van giu lai
        // vi do la gia mua nhan vien tu go.
        ...(finance ? { value: Math.round(totalValue * 100) / 100 } : {}),
      },
      items: pairItems.map(({ item, onHand }) => {
        const hasLotTracking = Boolean(item.variant?.template?.hasLotTracking);
        const isExp2099 = item.lotItem?.expirationDate && new Date(item.lotItem.expirationDate).getUTCFullYear() >= 2099;
        return {
          id: item.id,
          variantId: item.variantId,
          sku: item.variant?.sku ?? "SKU",
          barcode: item.variant?.barcode ?? null,
          productName: item.variant?.template?.name ?? "Sản phẩm",
          imageUrl: item.variant?.template?.imageUrl ?? null,
          unit: item.variant?.template?.unitOfMeasure || "cái",
          hasLotTracking,
          attributeText: item.variant.variantAttributeValues
            .map((value) => value.attributeValue.value)
            .join(" · "),
          lotItemId: item.lotItem?.id ?? null,
          lotNumber: item.lotItem?.lot?.lotNumber ?? null,
          manufacturingDate: item.lotItem?.manufacturingDate ?? null,
          expirationDate: hasLotTracking && !isExp2099 ? item.lotItem?.expirationDate ?? null : null,
          quantity: item.quantity,
          unitCost: num(item.unitCost),
          ...(finance ? { lineTotal: num(item.unitCost) * item.quantity } : {}),
          onHand,
          stockStatus: sheet.status === "APPLIED" ? "recorded" : "pending",
        };
      }),
    };
  }

  async listSheets(
    businessId: string,
    params: { search?: string; status?: string; month?: string; page?: number; pageSize?: number },
    finance = false,
  ) {
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(50, Math.max(1, Number(params.pageSize) || 5));
    const search = String(params.search ?? "").trim();
    const status = String(params.status ?? "").trim().toUpperCase();
    const range = params.month ? monthRange(params.month) : null;

    const where: Prisma.OpeningStockSheetWhereInput = { businessId };
    if (status === "APPLIED" || status === "DRAFT") where.status = status;
    if (range) where.createdAt = { gte: range.gte, lt: range.lt };
    if (search) {
      where.OR = [
        { code: { contains: search, mode: "insensitive" } },
        { note: { contains: search, mode: "insensitive" } },
        { createdByUser: { fullName: { contains: search, mode: "insensitive" } } },
        { openingStockItems: { some: { variant: { sku: { contains: search, mode: "insensitive" } } } } },
      ];
    }

    const [rows, total, statusStats, loaded, totalSku, appliedValue] = await Promise.all([
      prisma.openingStockSheet.findMany({
        where,
        include: {
          createdByUser: { select: { fullName: true, email: true } },
          openingStockItems: { select: { quantity: true, unitCost: true } },
        },
        orderBy: [{ createdAt: "desc" }, { code: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.openingStockSheet.count({ where }),
      prisma.openingStockSheet.groupBy({
        by: ["status"],
        where: { businessId },
        _count: { _all: true },
      }),
      prisma.$queryRaw<{ count: number }[]>`
        select count(distinct i.variant_id)::int as count
          from opening_stock_items i
          join opening_stock_sheets s on s.id = i.sheet_id
         where s.business_id = ${businessId}::uuid and s.status = 'APPLIED'
      `,
      prisma.productVariant.count({ where: { businessId } }),
      prisma.$queryRaw<{ amount: string | number }[]>`
        select coalesce(sum(i.quantity * i.unit_cost), 0) as amount
          from opening_stock_items i
          join opening_stock_sheets s on s.id = i.sheet_id
         where s.business_id = ${businessId}::uuid and s.status = 'APPLIED'
      `,
    ]);

    const statusMap = new Map(statusStats.map((row) => [row.status, row._count._all]));

    return {
      stats: {
        totalSheets: (statusMap.get("APPLIED") ?? 0) + (statusMap.get("DRAFT") ?? 0),
        appliedSheets: statusMap.get("APPLIED") ?? 0,
        draftSheets: statusMap.get("DRAFT") ?? 0,
        loadedSkuCount: loaded[0]?.count ?? 0,
        totalSkuCount: totalSku,
        // F10: quy mo von nap ton chi Owner duoc xem.
        ...(finance ? { totalOpeningValue: num(appliedValue[0]?.amount) } : {}),
      },
      items: rows.map((row) => ({
        id: row.id,
        code: row.code,
        note: row.note,
        status: row.status,
        createdByName: row.createdByUser?.fullName || row.createdByUser?.email || "Người dùng",
        createdAt: row.createdAt,
        appliedAt: row.appliedAt,
        itemCount: row.openingStockItems.length,
        totalQty: row.openingStockItems.reduce((sum, item) => sum + item.quantity, 0),
        ...(finance
          ? {
              totalValue: Math.round(
                row.openingStockItems.reduce((sum, item) => sum + item.quantity * num(item.unitCost), 0),
              ),
            }
          : {}),
      })),
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      },
    };
  }

  async getSheet(businessId: string, sheetId: string, limit: number, offset: number, finance = false) {
    return this.sheetRows(businessId, sheetId, limit, offset, finance);
  }

  async getNextCode(businessId: string) {
    return { code: await nextSheetCode(businessId) };
  }

  async createSheet(businessId: string, authUserId: string, body: OpeningSheetBody, finance = false) {
    const user = await resolveUser(authUserId);
    const items = normalizeItems(body);
    assertNoDuplicates(items);
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : null;
    const apply = Boolean(body.apply);

    const code = await nextSheetCode(businessId);

    const sheet = await prisma.$transaction(async (tx) => {
      const created = await tx.openingStockSheet.create({
        data: {
          businessId,
          createdBy: user.id,
          code,
          note,
          status: "DRAFT",
        },
      });
      await writeItems(tx, businessId, created.id, items);
      if (apply) {
        await this.applyWithin(tx, businessId, user.id, created.id);
      }
      return created;
    }, { timeout: 60000 });

    return this.sheetRows(businessId, sheet.id, 500, 0, finance);
  }

  async updateSheet(
    businessId: string,
    authUserId: string,
    sheetId: string,
    body: OpeningSheetBody,
    finance = false,
  ) {
    const user = await resolveUser(authUserId);
    const items = normalizeItems(body);
    assertNoDuplicates(items);
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : null;

    await prisma.$transaction(async (tx) => {
      const sheet = await tx.openingStockSheet.findFirst({ where: { id: sheetId, businessId } });
      if (!sheet) throw new HttpError(404, "Không tìm thấy phiếu nạp tồn.");
      if (sheet.status !== "DRAFT") {
        throw new HttpError(409, "Chỉ có thể sửa phiếu đang ở trạng thái bản nháp.");
      }

      const oldItems = await tx.openingStockItem.findMany({
        where: { sheetId },
        select: { lotItemId: true },
      });
      await tx.openingStockItem.deleteMany({ where: { sheetId } });
      await writeItems(tx, businessId, sheetId, items);
      await tx.openingStockSheet.update({
        where: { id: sheetId },
        data: { note, updatedAt: new Date() },
      });
      await cleanupOrphanLotItems(
        tx,
        oldItems.map((item) => item.lotItemId).filter((id): id is string => Boolean(id)),
      );
    }, { timeout: 30000 });

    return this.sheetRows(businessId, sheetId, 500, 0, finance);
  }

  async applySheet(businessId: string, authUserId: string, sheetId: string, finance = false) {
    const user = await resolveUser(authUserId);
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        select id from opening_stock_sheets
         where id = ${sheetId}::uuid and business_id = ${businessId}::uuid
         for update
      `;
      await this.applyWithin(tx, businessId, user.id, sheetId);
    }, { timeout: 60000 });
    return this.sheetRows(businessId, sheetId, 500, 0, finance);
  }

  private async applyWithin(
    tx: Prisma.TransactionClient,
    businessId: string,
    userId: string,
    sheetId: string,
  ) {
    const sheet = await tx.openingStockSheet.findFirst({
      where: { id: sheetId, businessId },
      include: { openingStockItems: { include: { lotItem: true } } },
    });
    if (!sheet) throw new HttpError(404, "Không tìm thấy phiếu nạp tồn.");
    if (sheet.status === "APPLIED") return;
    if (sheet.status !== "DRAFT") {
      throw new HttpError(409, "Phiếu nạp tồn này không ở trạng thái có thể áp dụng.");
    }
    if (sheet.openingStockItems.length === 0) {
      throw new HttpError(400, "Phiếu nạp tồn chưa có dòng SKU nào.");
    }

    await lockCostVariants(tx, businessId, sheet.openingStockItems.map(item => item.variantId));
    for (const variantId of new Set(sheet.openingStockItems.map(item => item.variantId))) {
      await assertOpeningStockAllowed(tx, businessId, variantId);
    }
    for (const item of sheet.openingStockItems) {
      await postInventoryCost(tx, { businessId, variantId: item.variantId, quantityChanged: item.quantity,
        valueChanged: item.unitCost.mul(item.quantity), referenceDocType: "OPENING_STOCK_SHEET", referenceDocId: sheet.id, createdBy: userId });
      const lotItemId = item.lotItemId || null;
      let balance = await tx.inventoryBalance.findFirst({
        where: lotItemId
          ? { businessId, variantId: item.variantId, lotItemId }
          : { businessId, variantId: item.variantId, lotItemId: null },
      });

      if (!balance) {
        balance = await tx.inventoryBalance.create({
          data: {
            businessId,
            variantId: item.variantId,
            lotItemId,
            quantityOnHand: 0,
            damagedQuantity: 0,
          },
        });
      }

      const updated = await tx.inventoryBalance.update({
        where: { id: balance.id },
        data: { quantityOnHand: { increment: item.quantity }, updatedAt: new Date() },
      });

      const total = await tx.inventoryBalance.aggregate({
        where: { businessId, variantId: item.variantId },
        _sum: { quantityOnHand: true },
      });

      await tx.inventoryLedger.create({
        data: {
          businessId,
          variantId: item.variantId,
          lotItemId,
          transactionType: StockTransactionType.OPENING_STOCK,
          quantityChanged: item.quantity,
          balanceAfter: total._sum.quantityOnHand ?? updated.quantityOnHand,
          unitCost: item.unitCost,
          totalCostValue: item.unitCost.mul(item.quantity),
          referenceDocType: "OPENING_STOCK_SHEET",
          referenceDocId: sheet.id,
          createdBy: userId,
        },
      });
    }

    await tx.openingStockSheet.update({
      where: { id: sheet.id },
      data: { status: "APPLIED", appliedAt: new Date(), updatedAt: new Date() },
    });
  }

  async removeSheet(businessId: string, sheetId: string) {
    await prisma.$transaction(async (tx) => {
      const sheet = await tx.openingStockSheet.findFirst({ where: { id: sheetId, businessId } });
      if (!sheet) throw new HttpError(404, "Không tìm thấy phiếu nạp tồn.");
      if (sheet.status !== "DRAFT") {
        throw new HttpError(409, "Chỉ có thể xoá phiếu đang ở trạng thái bản nháp.");
      }
      const items = await tx.openingStockItem.findMany({
        where: { sheetId },
        select: { lotItemId: true },
      });
      await tx.openingStockItem.deleteMany({ where: { sheetId } });
      await tx.openingStockSheet.delete({ where: { id: sheetId } });
      await cleanupOrphanLotItems(
        tx,
        items.map((item) => item.lotItemId).filter((id): id is string => Boolean(id)),
      );
    }, { timeout: 30000 });
    return { id: sheetId };
  }

  async searchVariants(
    businessId: string,
    params: { search?: string; categoryId?: string; limit?: number; includeCategories?: boolean; pricedOnly?: boolean },
    finance = false,
  ) {
    const search = String(params.search ?? "").trim();
    const categoryId = String(params.categoryId ?? "").trim();
    const limit = Math.min(60, Math.max(1, Number(params.limit) || 20));

    let categoryIds: string[] = [];
    if (categoryId) {
      const category = await prisma.category.findFirst({
        where: { id: categoryId, businessId },
        include: { children: { select: { id: true } } },
      });
      if (!category) throw new HttpError(404, "Không tìm thấy danh mục.");
      categoryIds = [category.id, ...category.children.map((child) => child.id)];
    }

    const where: Prisma.ProductVariantWhereInput = {
      businessId,
      ...(params.pricedOnly ? { basePrice: { gt: 0 } } : {}),
      ...(search
        ? {
            OR: [
              { sku: { contains: search, mode: "insensitive" } },
              { barcode: { contains: search, mode: "insensitive" } },
              { template: { name: { contains: search, mode: "insensitive" } } },
            ],
          }
        : { isActive: true }),
      ...(categoryIds.length > 0 ? { template: { categoryId: { in: categoryIds } } } : {}),
    };

    const [rows, total, lastCosts, categories] = await Promise.all([
      prisma.productVariant.findMany({
        where,
        include: {
          template: {
            select: {
              name: true,
              imageUrl: true,
              unitOfMeasure: true,
              hasLotTracking: true,
              category: { select: { id: true, name: true } },
              units: {
                select: {
                  id: true,
                  name: true,
                  factor: true,
                  isBase: true,
                  sortOrder: true,
                  variantUnits: {
                    select: { variantId: true, barcode: true, salePrice: true, isActive: true },
                  },
                },
                orderBy: [{ isBase: "desc" }, { sortOrder: "asc" }],
              },
            },
          },
          variantAttributeValues: {
            include: {
              attribute: { select: { name: true } },
              attributeValue: { select: { value: true } },
            },
          },
          inventoryBalances: { select: { quantityOnHand: true, damagedQuantity: true } },
        },
        orderBy: { sku: "asc" },
        take: limit,
      }),
      prisma.productVariant.count({ where }),
      // F10: gia mua gan nhat cua SKU, dung de prefill phieu nap ton cho nhan vien
      // (khong phai AVCO, va khong lo gia von cua cua hang).
      prisma.$queryRaw<{ variantId: string; lastCost: number }[]>`
        select distinct on (i."variant_id")
               i."variant_id" as "variantId",
               i."actual_cost"::float8 as "lastCost"
          from purchase_receipt_items i
          join purchase_receipts r on r."id" = i."receipt_id"
         where r."business_id" = ${businessId}::uuid
           and r."status" = 'RECEIVED'
         order by i."variant_id", r."received_at" desc, i."id" desc
      `,
      params.includeCategories === false ? Promise.resolve([]) : prisma.$queryRaw<{ id: string; name: string; count: number }[]>`
        select c.id, c.name, count(distinct v.id)::int as count
          from categories c
          left join categories child on child.parent_id = c.id
          left join product_templates t on t.category_id = c.id or t.category_id = child.id
          left join product_variants v on v.template_id = t.id
            and (${params.pricedOnly === true} = false or v.base_price > 0)
         where c.business_id = ${businessId}::uuid and c.parent_id is null
         group by c.id, c.name
         order by c.name
      `,
    ]);

    const lastCostByVariant = new Map(lastCosts.map((row) => [row.variantId, row.lastCost]));

    return {
      total,
      items: rows.map((row) => {
        const onHand = row.inventoryBalances.reduce((sum, balance) => sum + balance.quantityOnHand, 0);
        const baseUnitName = row.template?.unitOfMeasure || "cái";
        const units = (row.template?.units || [])
          .filter(
            (unit) =>
              unit.isBase ||
              (unit.variantUnits || []).some((vu) => vu.variantId === row.id && vu.isActive),
          )
          .map((unit) => {
            const variantUnit = (unit.variantUnits || []).find((vu) => vu.variantId === row.id);
            const factor = Number(unit.factor) || 1;
            return {
              unitId: unit.id,
              name: unit.name,
              factor,
              isBase: !!unit.isBase,
              barcode: variantUnit?.barcode ?? null,
              salePrice: variantUnit?.salePrice != null ? Number(variantUnit.salePrice) : null,
              onHand: Math.floor(onHand / factor),
            };
          });
        return {
          id: row.id,
          sku: row.sku,
          barcode: row.barcode,
          productName: row.template?.name ?? (row.sku || "Sản phẩm"),
          imageUrl: row.template?.imageUrl ?? null,
          unit: baseUnitName,
          unitOfMeasure: baseUnitName,
          hasLotTracking: Boolean(row.template?.hasLotTracking),
          categoryId: row.template?.category?.id ?? null,
          categoryName: row.template?.category?.name ?? null,
          // F10: gia von (AVCO) chi Owner duoc xem.
          ...(finance ? { costPrice: num(row.costPrice) } : {}),
          // Gia mua lan nhap gan nhat: dung de prefill phieu nap ton cho nhan vien.
          lastReceivedCost: lastCostByVariant.get(row.id) ?? null,
          basePrice: num(row.basePrice),
          onHand,
          units,
          damagedQuantity: row.inventoryBalances.reduce((sum, balance) => sum + (balance.damagedQuantity ?? 0), 0),
          attributeText: row.variantAttributeValues
            .map((value) => value.attributeValue.value)
            .join(" · "),
        };
      }),
      categories,
    };
  }

  async getLots(businessId: string, variantId: string) {
    const lotItems = await prisma.productLotItem.findMany({
      where: { businessId, variantId },
      include: {
        lot: { select: { id: true, lotNumber: true } },
        inventoryBalances: { select: { quantityOnHand: true, damagedQuantity: true, heldQuantity: true } },
        // Only an order waiting for the Owner keeps the lot out of an audit. A rejected or
        // cancelled order is settled, so its lot can be counted.
        scrapOrders: {
          where: { status: "PENDING" },
          select: { id: true, scrapCode: true, status: true },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
      orderBy: { expirationDate: "asc" },
    });
    // Whether the till may still take from each lot: not once it is quarantined or has reached its near-expiry mark.
    const handling = await loadLotHandling(businessId, lotItems.filter((item) => item.status !== "SCRAPPED").map((item) => ({
      id: item.id, variantId: item.variantId, expirationDate: item.expirationDate, status: item.status, quarantineQty: item.quarantineQty, onHand: 0, damaged: 0,
    })), { withReturns: false });
    const mapped = lotItems.map((item) => {
      const onHand = item.inventoryBalances.reduce((sum, balance) => sum + balance.quantityOnHand, 0);
      const damagedQuantity = item.inventoryBalances.reduce((sum, balance) => sum + (balance.damagedQuantity ?? 0), 0);
      const heldQuantity = item.inventoryBalances.reduce((sum, balance) => sum + (balance.heldQuantity ?? 0), 0);
      const scrapOrder = item.scrapOrders[0] ?? null;
      const lotHandling = handling.get(item.id);
      const saleBlock = scrapOrder
        ? `Đang chờ duyệt phiếu hủy ${scrapOrder.scrapCode}`
        : item.status === "SCRAPPED" ? "Đã hủy"
        : item.status === "QUARANTINED" ? "Đang cách ly"
          : lotHandling?.stage === "EXPIRED" ? "Đã hết hạn"
            : lotHandling?.stage === "AT_MARK" ? `Đã đến mốc xử lý cận date (${lotHandling.markDate.split("-").reverse().join("/")})`
              : null;
      return {
        id: item.id,
        lotId: item.lot.id,
        lotNumber: item.lot.lotNumber,
        // The code printed on the label of the goods, so the staff can print the label and
        // scan it later to fill an audit row.
        barcode: item.barcode,
        manufacturingDate: item.manufacturingDate,
        expirationDate: item.expirationDate,
        status: item.status,
        quantityOnHand: onHand,
        onHand,
        damagedQuantity,
        // The units marked by a scrap order waiting for a decision. A new order only marks
        // them: they stay on the shelf until the Owner approves. An order raised before the
        // marker existed took them off the shelf already.
        heldQuantity,
        // A lot whose scrap decision is still open cannot be put into an audit: the audit lock
        // would block the scrap approval and the audit application would rewrite the stock the
        // order was judged against.
        hasOpenScrapOrder: scrapOrder !== null,
        scrapOrder,
        // A lot that was already scrapped has no stock left, so it never enters an audit.
        isScrapped: item.status === "SCRAPPED",
        /** Why the till no longer sells from the lot, or null when it does. */
        saleBlock,
      };
    });
    return {
      lots: mapped,
      items: mapped,
    };
  }

  async ledger(businessId: string, params: LedgerQuery, finance = false) {
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 20));
    const search = String(params.search ?? "").trim();
    const type = String(params.type ?? "").trim().toUpperCase();
    const from = parseDate(params.from);
    const to = parseDate(params.to);

    const filters: Prisma.Sql[] = [
      Prisma.sql`l.business_id = ${businessId}::uuid`,
      // Older approvals wrote a second SCRAP_PHYSICALLY_DISPOSED row about 100ms after
      // SCRAP_DISPOSAL for the same order. Hide only that paired duplicate; a genuine
      // physical-disposal confirmation recorded later (minutes apart) stays visible.
      Prisma.sql`not (l.transaction_type = 'SCRAP_PHYSICALLY_DISPOSED'
        and exists (
          select 1 from inventory_ledger d
          where d.reference_doc_id = l.reference_doc_id
            and d.reference_doc_type = 'SCRAP_ORDER'
            and d.transaction_type = 'SCRAP_DISPOSAL'
            and abs(extract(epoch from (l.created_at - d.created_at))) < 5
        ))`,
    ];
    if (STOCK_TYPES.has(type)) {
      filters.push(Prisma.sql`l.transaction_type = ${type}::stock_transaction_type`);
    }
    if (search) {
      const term = likeTerm(search);
      filters.push(Prisma.sql`(
        v.sku ilike ${term}
        or t.name ilike ${term}
        or coalesce(s.code, '') ilike ${term}
        or coalesce(u.full_name, '') ilike ${term}
      )`);
    }
    if (from) filters.push(Prisma.sql`l.created_at >= ${from}`);
    if (to) filters.push(Prisma.sql`l.created_at < ${to}`);

    const whereSql = Prisma.join(filters, " and ");

    const [rows, stats] = await Promise.all([
      prisma.$queryRaw<
        {
          id: string;
          created_at: Date;
          transaction_type: string;
          quantity_changed: number;
          balance_after: number;
          unit_cost: string | number;
          total_cost_value: string | number;
          variant_id: string;
          sku: string;
          template_name: string;
          image_url: string | null;
          created_by_name: string | null;
          sheet_code: string | null;
          sheet_status: string | null;
          reference_doc_type: string;
          reference_doc_id: string;
          scrap_code: string | null;
          scrap_status: string | null;
          order_code: string | null;
          order_status: string | null;
          receipt_code: string | null;
          receipt_status: string | null;
          attribute_text: string | null;
        }[]
      >(Prisma.sql`
        select l.id,
               l.created_at,
               l.transaction_type::text as transaction_type,
               l.quantity_changed,
               l.balance_after,
               l.unit_cost,
               l.total_cost_value,
               v.id as variant_id,
               v.sku,
               t.name as template_name,
               t.image_url,
               u.full_name as created_by_name,
               s.code as sheet_code,
               s.status as sheet_status,
               l.reference_doc_type::text as reference_doc_type,
               l.reference_doc_id,
               so.scrap_code,
               so.status as scrap_status,
               o.order_code,
               o.status as order_status,
               pr.receipt_code,
               pr.status as receipt_status,
               (
                 select string_agg(av.value, ' · ' order by a.name)
                   from variant_attribute_values vav
                   join attribute_values av on av.id = vav.attribute_value_id
                   join attributes a on a.id = vav.attribute_id
                  where vav.variant_id = v.id
               ) as attribute_text
          from inventory_ledger l
          join product_variants v on v.id = l.variant_id
          join product_templates t on t.id = v.template_id
          left join users u on u.id = l.created_by
          left join opening_stock_sheets s
                 on s.id = l.reference_doc_id and l.reference_doc_type = 'OPENING_STOCK_SHEET'
                and s.business_id = l.business_id
          left join scrap_orders so
                 on so.id = l.reference_doc_id and l.reference_doc_type = 'SCRAP_ORDER'
                and so.business_id = l.business_id
          left join orders o
                 on o.id = l.reference_doc_id and l.reference_doc_type in ('ORDER', 'ORDER_CANCEL')
                and o.business_id = l.business_id
          left join purchase_receipts pr
                 on pr.id = l.reference_doc_id and l.reference_doc_type in ('PURCHASE_RECEIPT', 'PURCHASE_RECEIPT_CORRECTION')
                and pr.business_id = l.business_id
         where ${whereSql}
         order by l.created_at desc, l.id desc
         limit ${pageSize} offset ${(page - 1) * pageSize}
      `),
      prisma.$queryRaw<
        {
          total: number;
          increase_count: number;
          decrease_count: number;
          increase_qty: number;
          decrease_qty: number;
        }[]
      >(Prisma.sql`
        select count(*)::int as total,
               count(*) filter (where l.quantity_changed > 0)::int as increase_count,
               count(*) filter (where l.quantity_changed < 0)::int as decrease_count,
               coalesce(sum(l.quantity_changed) filter (where l.quantity_changed > 0), 0)::int as increase_qty,
               coalesce(sum(-l.quantity_changed) filter (where l.quantity_changed < 0), 0)::int as decrease_qty
          from inventory_ledger l
          join product_variants v on v.id = l.variant_id
          join product_templates t on t.id = v.template_id
          left join users u on u.id = l.created_by
          left join opening_stock_sheets s
                 on s.id = l.reference_doc_id and l.reference_doc_type = 'OPENING_STOCK_SHEET'
                and s.business_id = l.business_id
         where ${whereSql}
      `),
    ]);

    const summary = stats[0] ?? {
      total: 0,
      increase_count: 0,
      decrease_count: 0,
      increase_qty: 0,
      decrease_qty: 0,
    };

    return {
      stats: {
        totalEntries: summary.total,
        increaseCount: summary.increase_count,
        decreaseCount: summary.decrease_count,
        increaseQty: summary.increase_qty,
        decreaseQty: summary.decrease_qty,
      },
      items: rows.map((row) => {
        const reference = row.sheet_code
          ? row.sheet_code
          : `#${row.transaction_type.slice(0, 4)}-${row.id.slice(0, 8).toUpperCase()}`;
        // The ledger only stores a loose reference, so the document identity is resolved here.
        // A scrap order only counts as a document once it is approved; before that the row is
        // a plain movement with nothing to open.
        const doc = (() => {
          switch (row.reference_doc_type) {
            case "OPENING_STOCK_SHEET":
              return row.sheet_code
                ? { docType: "OPENING_STOCK_SHEET", docCode: row.sheet_code, docStatus: row.sheet_status }
                : null;
            case "SCRAP_ORDER":
              return row.scrap_code
                ? { docType: "SCRAP_ORDER", docCode: row.scrap_code, docStatus: row.scrap_status }
                : null;
            case "ORDER":
            case "ORDER_CANCEL":
              return row.order_code
                ? { docType: "ORDER", docCode: row.order_code, docStatus: row.order_status }
                : null;
            case "PURCHASE_RECEIPT":
            case "PURCHASE_RECEIPT_CORRECTION":
              return row.receipt_code
                ? { docType: "PURCHASE_RECEIPT", docCode: row.receipt_code, docStatus: row.receipt_status }
                : null;
            default:
              return null;
          }
        })();
        return {
          id: row.id,
          createdAt: row.created_at,
          reference,
          sheetCode: row.sheet_code,
          docType: doc?.docType ?? null,
          docId: doc ? row.reference_doc_id : null,
          docCode: doc?.docCode ?? null,
          docStatus: doc?.docStatus ?? null,
          type: row.transaction_type,
          transactionType: row.transaction_type,
          typeLabel: LEDGER_LABELS[row.transaction_type] ?? row.transaction_type,
          quantityChanged: row.quantity_changed,
          balanceAfter: row.balance_after,
          // F10: gia von va gia tri von chi Owner duoc xem.
          ...(finance
            ? { unitCost: num(row.unit_cost), totalCostValue: num(row.total_cost_value) }
            : {}),
          createdByName: row.created_by_name || "Hệ thống",
          variantId: row.variant_id,
          sku: row.sku,
          productName: row.template_name,
          imageUrl: row.image_url,
          attributeText: row.attribute_text ?? "",
        };
      }),
      pagination: {
        page,
        pageSize,
        total: summary.total,
        totalPages: Math.max(1, Math.ceil(summary.total / pageSize)),
      },
    };
  }
}

export const inventoryService = new InventoryService();
export { auditService } from "./services/audit.service";
export { auditLockService } from "./services/audit-lock.service";

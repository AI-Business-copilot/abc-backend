import { lockCostVariants, postInventoryCost } from "../inventory-cost";
import { randomUUID } from "node:crypto";

import { Prisma, StockTransactionType } from "@prisma/client";

import { HttpError } from "../../../shared/http/http-error";
import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import { deleteObjects, uploadObject } from "../../../shared/infrastructure/storage/supabase-storage";
import {
  DISPOSAL_METHODS,
  MIN_DISPOSAL_WITNESSES,
  SCRAP_CAUSE_CODES,
  scrapCauseCodeLabel,
  disposalMethodText,
  type AnyDisposalMethod,
  type DisposalMethod,
  type ScrapCauseCode,
} from "../scrap.types";
import { LotStatusService } from "./lot-status.service";
import { ScrapImageService, type ScrapImageDto } from "./scrap-image.service";
import {
  assertOwner,
  assertScrapTaskHolder,
  assertStaff,
  assertUuid,
  assertVariantNotLockedForAudit,
  lockScrapOrder,
  lotStatusLabel,
  scrapStatusLabel,
  type ScrapActor,
} from "./scrap-access";

export const REJECTION_REASON_CODES = [
  "WRONG_QUANTITY",
  "PHOTO_UNCLEAR",
  "NOT_REMOVED_FROM_SHELF",
  "OTHER",
] as const;

type ScrapSource = "DAMAGED_STOCK" | "SELLABLE_STOCK";

/**
 * What the order covers. LOT_EXPIRED: the whole lot of an expired lot item, which cannot be sold
 * and cannot be split. DEFECTIVE_UNITS: only the broken units of a lot that is still sellable, so
 * the good units of the lot stay on the shelf. SELLABLE_UNITS: N good units of a lot that is still
 * sellable, taken off the shelf because they are old.
 */
type ScrapScope = "LOT_EXPIRED" | "DEFECTIVE_UNITS" | "SELLABLE_UNITS";

/** The causes that may cover the broken units of a lot that is still sellable. */
const PARTIAL_SCRAP_CAUSE_CODES: readonly ScrapCauseCode[] = ["DAMAGED", "QUALITY_FAIL"];

/** The causes that mean physical damage, so the staff have to say what exactly happened. */
const DAMAGE_CAUSE_CODES: readonly ScrapCauseCode[] = ["DAMAGED", "QUALITY_FAIL"];

/** The causes that cover good units of a lot that is still sellable. */
const SELLABLE_SCOPE_CAUSE_CODES: readonly ScrapCauseCode[] = ["OLD_STOCK"];

const userSelect = { select: { id: true, fullName: true, email: true } } as const;

const orderInclude = {
  variant: { select: { id: true, sku: true, costPrice: true, template: { select: { name: true } } } },
  lotItem: {
    select: {
      id: true,
      expirationDate: true,
      status: true,
      quarantineQty: true,
      quarantineDefectiveQty: true,
      lot: { select: { id: true, lotNumber: true } },
    },
  },  business: { select: { industryType: true } },
  createdByUser: userSelect,
  secondCounterUser: userSelect,
  approvedByUser: userSelect,
  rejectedByUser: userSelect,
  cancelledByUser: userSelect,
  counts: { include: { counterUser: userSelect }, orderBy: { createdAt: "asc" as const } },
} satisfies Prisma.ScrapOrderInclude;

type ScrapCountAgreement = "SINGLE" | "NOT_STARTED" | "PENDING" | "AGREED" | "CONFLICT";

function secondSubmittedCount(counts: { countedQty: number; countedDamagedQty?: number | null; submittedAt: Date | null; counterUserId?: string | null }[], secondCounterUserId: string | null) {
  // The creator has their own submitted count row, so the agreement and conflict resolution must
  // pick the second counter's row specifically. Legacy rows without counterUserId still work.
  return [...counts].reverse().find((c) => c.submittedAt && (!c.counterUserId || c.counterUserId === secondCounterUserId)) as
    | { countedQty: number; countedDamagedQty: number; submittedAt: Date | null; counterUserId?: string | null }
    | undefined;
}

function resolveScrapCountAgreement(order: {
  secondCounterUserId: string | null;
  scrapQty: number;
  counts: { countedQty: number; countedDamagedQty?: number | null; submittedAt: Date | null; counterUserId?: string | null }[];
}): ScrapCountAgreement {
  if (!order.secondCounterUserId) return "SINGLE";
  const second = secondSubmittedCount(order.counts, order.secondCounterUserId);
  if (!second) return "NOT_STARTED";
  const total = second.countedQty + (second.countedDamagedQty ?? 0);
  return total === order.scrapQty ? "AGREED" : "CONFLICT";
}

/**
 * Narrows one order to what the viewer may know about the two counts.
 *
 * Counting is blind until the Owner approves: the second counter never learns the creator's
 * number while counting, and the agreement between the two counts is only for the Owner, since
 * "Hai số khớp nhau" would give the other number away by comparison. On COMPLETED both
 * employees see each other's counts and reasons; the Owner always sees both.
 */
function shapeScrapCounts<T extends { createdBy: string; secondCounterUserId: string | null; scrapQty: number | null; status?: string; counts?: any[] }>(order: T, viewerUserId?: string | null, viewerIsOwner = false) {
  const counts = order.counts ?? [];
  // The agreement is computed before the number is masked; only the Owner receives it.
  const agreement = order.scrapQty === null ? null : resolveScrapCountAgreement({ secondCounterUserId: order.secondCounterUserId, scrapQty: order.scrapQty, counts });
  const settledCompleted = (order as any).status === "COMPLETED";
  const visible = viewerIsOwner || settledCompleted ? counts : viewerUserId ? counts.filter((c: any) => c.counterUserId === viewerUserId) : [];
  const viewerIsCreator = Boolean(viewerUserId && viewerUserId === order.createdBy);
  // The settled source of the approved quantity, by name. The two counts stay masked above; only
  // the result the Owner already decided on is named.
  const rawSource = (order as any).countSourceChosen as string | null | undefined;
  const approvedByQtySource =
    rawSource === "SECOND_COUNTER" ? "SECOND_COUNTER" : rawSource === "CREATOR" ? "CREATOR" : null;
  return {
    ...order,
    scrapQty: viewerIsOwner || settledCompleted || viewerIsCreator ? order.scrapQty : null,
    counts: visible,
    countAgreement: viewerIsOwner ? agreement : null,
    approvedByQtySource,
  };
}

async function assertActiveStaff(db: Prisma.TransactionClient | typeof prisma, businessId: string, userIds: string[]) {
  const unique = [...new Set(userIds.filter(Boolean))];
  if (unique.length === 0) return;
  const members = await db.businessMembership.findMany({
    where: { businessId, userId: { in: unique }, status: "ACTIVE", role: { code: { not: "OWNER" } } },
    select: { userId: true },
  });
  const valid = new Set(members.map((m) => m.userId));
  if (unique.some((id) => !valid.has(id))) {
    throw new HttpError(400, "Người được giao phải là nhân viên (STAFF) đang hoạt động của cửa hàng.");
  }
}

const lotStatusService = new LotStatusService();
const imageService = new ScrapImageService();

async function lotItemDefectiveQueued(
  db: Prisma.TransactionClient | typeof prisma,
  lotItemId: string | null,
): Promise<number> {
  if (!lotItemId) return 0;
  const item = await db.productLotItem.findUnique({
    where: { id: lotItemId },
    select: { quarantineDefectiveQty: true },
  });
  return item?.quarantineDefectiveQty ?? 0;
}

/** True only for orders whose held units were really taken off the shelf in the old flow. */
async function hasLegacyHeldLedger(
  db: Prisma.TransactionClient | typeof prisma,
  orderId: string,
): Promise<boolean> {
  const where = {
    referenceDocType: "SCRAP_ORDER",
    referenceDocId: orderId,
    transactionType: StockTransactionType.SCRAP_HELD,
  };
  const ledger = db.inventoryLedger as typeof db.inventoryLedger & {
    findFirst?: (args: { where: typeof where }) => Promise<unknown | null>;
  };
  if (typeof ledger.count === "function") return (await ledger.count({ where })) > 0;
  if (typeof ledger.findFirst === "function") return Boolean(await ledger.findFirst({ where }));
  return false;
}

/**
 * The broken units an order may still take: what an F07 count recorded and no approved order
 * has disposed of yet. An approved order that is not disposed of keeps its units in the damaged
 * bucket, so they must not be offered twice. Used by the creator's dialog and by both counters'
 * ceilings, so all three see the same pool.
 */
async function availableAuditDamaged(
  db: Prisma.TransactionClient | typeof prisma,
  businessId: string,
  lotItemId: string | null,
  balance: { damagedQuantity: number; damagedFromAudit: number | null },
  excludeOrderId?: string,
): Promise<number> {
  if (!lotItemId) return 0;
  const approvedPending = await db.scrapOrder.aggregate({
    where: {
      businessId,
      lotItemId,
      scrapScope: "DEFECTIVE_UNITS",
      scrapSource: { not: "SELLABLE_STOCK" },
      status: "COMPLETED",
      disposalDate: null,
      ...(excludeOrderId ? { id: { not: excludeOrderId } } : {}),
    },
    _sum: { approvedQty: true },
  });
  return Math.max(
    0,
    Math.min(balance.damagedFromAudit ?? 0, balance.damagedQuantity) - (approvedPending._sum.approvedQty ?? 0),
  );
}

/** Whether an F07 count has marked broken units on this balance, independent of older approved orders. */
function hasAuditDamaged(balance: { damagedFromAudit?: number | null } | null): boolean {
  return (balance?.damagedFromAudit ?? 0) > 0;
}

/** The audit-broken pool a damage order caps its two counters at, from the F07 mark on the balance. */
function auditDamagedCeiling(
  balance: { damagedFromAudit?: number | null },
  orderQty?: number,
): number {
  return Math.max(balance.damagedFromAudit ?? 0, orderQty ?? 0);
}

function formatScrapOrder<T extends { variant?: any } | null>(order: T): T {
  if (!order || !order.variant) return order;
  return {
    ...order,
    variant: {
      ...order.variant,
      name: order.variant.template?.name ?? '',
    },
  };
}

/**
 * The plain-text reason of the loss, written from the cause code. The cause code is the only
 * thing staff state, so the reason is never asked for: the label of the code is what the
 * order carries, and it keeps the historical `scrap_reason` column filled for the old readers.
 */
function reasonFromCauseCode(causeCode: ScrapCauseCode): string {
  return scrapCauseCodeLabel[causeCode];
}

/** The cause of the loss, one of the four codes the dossier accepts. */
function parseCauseCode(value: unknown): ScrapCauseCode {
  const code = String(value ?? "");
  if (!(SCRAP_CAUSE_CODES as readonly string[]).includes(code)) {
    throw new HttpError(400, `causeCode must be one of ${SCRAP_CAUSE_CODES.join(", ")}.`);
  }
  return code as ScrapCauseCode;
}

/**
 * The detail of the loss, in the words of the staff: what exactly happened to the goods. The
 * causes that mean physical damage need it, the others do not take one.
 */
function parseCauseDetail(value: unknown, causeCode?: ScrapCauseCode): string | null {
  const detail = typeof value === "string" ? value.trim() : "";
  if (detail.length > 100) {
    throw new HttpError(400, "causeDetail must be 100 characters or fewer.");
  }
  if (causeCode && DAMAGE_CAUSE_CODES.includes(causeCode) && !detail) {
    throw new HttpError(400, "Vui lòng nhập chi tiết lý do hư hỏng.");
  }
  return detail || null;
}

/** How the goods are destroyed. Only the methods on the list may be picked. */
function parseDisposalMethod(value: unknown): DisposalMethod {
  const method = String(value ?? "");
  if (!(DISPOSAL_METHODS as readonly string[]).includes(method)) {
    throw new HttpError(400, `disposalMethod must be one of ${DISPOSAL_METHODS.join(", ")}.`);
  }
  return method as DisposalMethod;
}

/** The council members, separated by commas. The tax dossier needs at least two of them. */
function parseWitnessNames(value: unknown): string[] {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, "witnessNames must list the council members, separated by commas.");
  }
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length < MIN_DISPOSAL_WITNESSES) {
    throw new HttpError(400, `witnessNames must list at least ${MIN_DISPOSAL_WITNESSES} council members.`);
  }
  if (names.join(", ").length > 500) {
    throw new HttpError(400, "witnessNames must be 500 characters or fewer.");
  }
  return names;
}

/** A day that has already passed. The dossier cannot claim a disposal that did not happen yet. */
function parseDisposalDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(String(value ?? ""));
  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, "disposalDate must be a valid date.");
  }
  const endOfToday = new Date();
  endOfToday.setHours(23, 59, 59, 999);
  if (date.getTime() > endOfToday.getTime()) {
    throw new HttpError(400, "disposalDate cannot be in the future.");
  }
  return date;
}

export class ScrapService {
  /** Next code like SCRAP-2026-00001 for the business. */
  private async generateScrapCode(businessId: string): Promise<string> {
    const prefix = `SCRAP-${new Date().getFullYear()}`;
    const last = await prisma.scrapOrder.findFirst({
      where: { businessId, scrapCode: { startsWith: prefix } },
      orderBy: { scrapCode: "desc" },
      select: { scrapCode: true },
    });
    const lastSequence = last ? parseInt(last.scrapCode.split("-")[2], 10) || 0 : 0;
    return `${prefix}-${String(lastSequence + 1).padStart(5, "0")}`;
  }

  private async availableFor(
    db: Prisma.TransactionClient | typeof prisma,
    businessId: string,
    variantId: string,
    lotItemId: string | null,
  ) {
    const balance = await db.inventoryBalance.findFirst({ where: { businessId, variantId, lotItemId } });
    if (!balance) {
      throw new HttpError(409, "No inventory balance found for this lot item.");
    }
    return { balance };
  }

  /**
   * STAFF only. The target is a lot item whose goods have expired: F08 scraps what cannot be
   * sold anymore, so only an expired lot can be scrapped. Creating the order quarantines the
   * whole lot right away, so the goods leave the shelf without a separate quarantine step.
   * The order always covers the whole stock of the lot item: the server reads the balance and
   * decides the quantity, so the staff never states one.
   *
   * A lot that is still sellable may also be scrapped, but only for its broken units: the staff
   * state how many broken units the order covers, the cause must be one that fits a loss of
   * quality (QUALITY_FAIL, DAMAGED_TRANSIT), and the quantity may not be more than the lot
   * actually holds as broken. The good units of the lot stay sellable.
   * There must be no other PENDING scrap order for that lot. A rejected or cancelled order does
   * not block a new one: the stock stays quarantined and any staff member can file a fresh order.
   * Needs 1 to 10 evidence photos, which are saved with the order and cannot be changed afterward.
   * The cause, the disposal method and the disposal location are required: the tax dossier asks
   * for them, and the order cannot be approved without them.
   */
  async createScrapOrder(
    businessId: string,
    actor: ScrapActor,
    data: {
      lotItemId?: unknown;
      variantId?: unknown;
      causeCode?: unknown;
      causeDetail?: unknown;
      disposalMethod?: unknown;
      scannedBarcode?: unknown;
      quantity?: unknown;
    },
    files: { buffer: Buffer }[] | undefined,
  ) {
    assertStaff(actor);
    if (data.causeCode === undefined || data.causeCode === null || data.causeCode === "") {
      throw new HttpError(400, "Vui lòng chọn nguyên nhân hủy hàng.");
    }
    if (data.disposalMethod === undefined || data.disposalMethod === null || data.disposalMethod === "") {
      throw new HttpError(400, "Vui lòng chọn phương thức tiêu hủy.");
    }
    const causeCode = parseCauseCode(data.causeCode);
    const causeDetail = parseCauseDetail(data.causeDetail, causeCode);
    const scrapReason = reasonFromCauseCode(causeCode);
    const disposalMethod = parseDisposalMethod(data.disposalMethod);
    const images = imageService.prepareImages(files);

    // A product with no lot never expires, so it has nothing to scrap. Only a lot can be scrapped.
    if (data.variantId !== undefined && data.variantId !== null) {
      throw new HttpError(400, "Phiếu hủy chỉ dành cho hàng có lô hạn sử dụng.");
    }

    const rawLotItemId = typeof data.lotItemId === "string" ? data.lotItemId.trim() : "";
    if (!rawLotItemId) {
      throw new HttpError(400, "Vui lòng chọn lô hàng cần hủy.");
    }
    const lotItemId = assertUuid(data.lotItemId, "Lot item");

    const lotItem = await prisma.productLotItem.findFirst({
      where: { id: lotItemId, businessId },
      include: { variant: { select: { costPrice: true, isLockedForAudit: true } } },
    });
    if (!lotItem) {
      throw new HttpError(404, "Lot item not found");
    }
    // The Owner may have handed this lot to one employee, who then files the order. A lot nobody
    // was given stays open to every employee, as before.
    assertScrapTaskHolder(actor, lotItem.scrapAssignedToUserId);
    if (lotItem.variant.isLockedForAudit) {
      throw new HttpError(409, "Không thể tạo phiếu hủy hàng vì lô này còn trong kiểm kê");
    }
    const inProgressAuditItem = await prisma.stockAuditItem.findFirst({
      where: {
        lotItemId,
        itemStatus: "IN_PROGRESS",
        audit: { status: { in: ["IN_PROGRESS", "DRAFT"] } },
      },
      select: { id: true },
    });
    if (inProgressAuditItem) {
      throw new HttpError(409, "Không thể tạo phiếu hủy hàng vì lô này còn trong kiểm kê");
    }
    if (lotItem.status === "SCRAPPED") {
      throw new HttpError(409, "Lô hàng này đã được hủy.");
    }
    const variantId = lotItem.variantId;
    const unitCost = lotItem.variant.costPrice;

    // The stock of the lot: the sellable units and the broken ones, kept in two buckets.
    const balance = await prisma.inventoryBalance.findFirst({
      where: { businessId, variantId, lotItemId },
    });
    if (!balance) {
      throw new HttpError(409, "No inventory balance found for this lot item.");
    }
    const stockQty = balance.quantityOnHand + balance.damagedQuantity;
    if (stockQty <= 0) {
      throw new HttpError(409, "Lô hàng này không còn tồn kho để hủy.");
    }
    // Two flows: an expired lot is scrapped whole, a lot that is still sellable is scrapped only
    // for its broken units or for a few good units that are old. The status is calculated from the
    // expiry date rather than read from the row, because a quarantined lot (a previous order was
    // rejected) still has to be able to get a fresh order.
    const expired = lotStatusService.calculateStatus(lotItem.expirationDate) === "UNUSABLE";
    let scrapScope: ScrapScope = "LOT_EXPIRED";
    let scrapQty = stockQty;
    // The broken units this order may take: only set for a damage order, see the branch below.
    let damagedTake = 0;
    // The units this order takes off the shelf: only set for a damage order, see the branch below.
    let shelfTake = 0;
    // Whether the units came from the F07 audit-broken pool. Persisted on the order so the stock
    // type stays stable after approval consumes the live damagedFromAudit pool.
    let fromAudit = false;

    if (expired) {
      // Only the expiry may be the cause of an expired lot: the goods are past their date, so
      // nothing else explains the loss.
      if (causeCode !== "EXPIRED") {
        const days = lotStatusService.getDaysUntilExpiry(lotItem.expirationDate);
        throw new HttpError(
          409,
          `Lô hàng này đã hết hạn, nên nguyên nhân hủy hàng chỉ có thể là "Hết hạn sử dụng". ` +
            `Lô còn ${days} ngày sử dụng.`,
        );
      }
    } else if (SELLABLE_SCOPE_CAUSE_CODES.includes(causeCode)) {
      // The goods are old, not broken: the order takes N good units off the shelf. The rest of
      // the lot stays sellable.
      const quantity = Number(data.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw new HttpError(400, "Số lượng hủy phải là số nguyên lớn hơn 0.");
      }
      if (quantity > balance.quantityOnHand) {
        throw new HttpError(
          409,
          `Lô hàng này chỉ còn ${balance.quantityOnHand} đơn vị đang bán được, nên không thể hủy ${quantity} đơn vị.`,
        );
      }
      scrapScope = "SELLABLE_UNITS";
      scrapQty = quantity;
    } else {
      // Only the broken units of a sellable lot may be scrapped, and the cause has to say so.
      if (!PARTIAL_SCRAP_CAUSE_CODES.includes(causeCode)) {
        const days = lotStatusService.getDaysUntilExpiry(lotItem.expirationDate);
        throw new HttpError(
          409,
          `Chỉ hàng hết hạn mới được lập phiếu hủy toàn bộ lô. Lô này còn ${days} ngày sử dụng, ` +
            `nên chỉ có thể lập phiếu hủy hàng lỗi (nguyên nhân: ${PARTIAL_SCRAP_CAUSE_CODES.join(", ")}) ` +
            `hoặc hàng tồn lâu ngày (nguyên nhân: ${SELLABLE_SCOPE_CAUSE_CODES.join(", ")}).`,
        );
      }
      const quantity = Number(data.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw new HttpError(400, "Số lượng hủy phải là số nguyên lớn hơn 0.");
      }
      // A partial order takes exactly one source: the F07 units an audit recorded, or the units
      // still on the shelf for old stock. The broken units F08 itself created are not offered again.
      // Older approved orders with a pending disposal may already have consumed the F07 mark on
      // paper; a fresh F07 count still marks the lot as audit-damaged, so new orders take that
      // pool rather than the sellable shelf.
      fromAudit = hasAuditDamaged(balance);
      const defectivePool = fromAudit
        ? auditDamagedCeiling(balance)
        : balance.quantityOnHand;
      if (defectivePool <= 0) {
        throw new HttpError(409, "Lô hàng này không còn tồn kho để lập phiếu hủy.");
      }
      if (quantity > defectivePool) {
        throw new HttpError(
          409,
          fromAudit
            ? `Lô hàng này chỉ có ${defectivePool} đơn vị hàng lỗi từ kiểm kê, nên không thể hủy ${quantity} đơn vị.`
            : `Lô hàng này chỉ còn ${balance.quantityOnHand} đơn vị đang bán được, nên không thể hủy ${quantity} đơn vị.`,
        );
      }
      scrapScope = "DEFECTIVE_UNITS";
      scrapQty = quantity;
      // The order takes only the selected source: audit-broken units go in the damaged bucket;
      // sellable units are marked as held and stay on the shelf until the Owner decides.
      damagedTake = fromAudit ? quantity : 0;
      shelfTake = fromAudit ? 0 : quantity;
    }

    // The units the order takes off the shelf wait in the held bucket until the Owner decides:
    // those units are neither sold nor lost in the meantime.

    // The staff scans the label of the goods in front of them before the order is written. The
    // code has to point at this very lot item, otherwise the order would scrap something else.
    // The code is optional on the wire: an order raised without a scan is still accepted, but a
    // code that points at another lot is refused.
    const scannedBarcode = typeof data.scannedBarcode === "string" ? data.scannedBarcode.trim().toUpperCase() : "";
    if (scannedBarcode) {
      const scanned = await prisma.productLotItem.findFirst({
        where: { businessId, barcode: { equals: scannedBarcode, mode: "insensitive" } },
        select: { id: true },
      });
      if (!scanned) {
        throw new HttpError(404, "Không tìm thấy lô hàng với mã tem này.");
      }
      if (scanned.id !== lotItemId) {
        throw new HttpError(409, "Tem đã quét không đúng lô hàng của phiếu hủy này.");
      }
    }

    // The source says which pool the goods came from. The broken units of a lot that is still
    // sellable always come from the broken pool; the good units taken off the shelf because they
    // are old come from the sellable pool.
    const scrapSource: ScrapSource =
      scrapScope === "DEFECTIVE_UNITS" && damagedTake === 0
        ? "SELLABLE_STOCK"
        : scrapScope === "DEFECTIVE_UNITS" || (scrapScope === "LOT_EXPIRED" && balance.damagedQuantity > 0)
          ? "DAMAGED_STOCK"
          : "SELLABLE_STOCK";

    // Cheap check before touching Storage. The transaction below checks again in case of a race.
    // Only a PENDING order blocks: a rejected or cancelled order is settled, so the stock stays
    // quarantined and any staff member can file a fresh order.
    const existingOrder = await prisma.scrapOrder.findFirst({
      where: { businessId, lotItemId, status: "PENDING" },
      orderBy: { createdAt: "desc" },
      select: { scrapCode: true, status: true },
    });
    if (existingOrder) {
      throw new HttpError(
        409,
        `This lot item already has a scrap order waiting for review (${existingOrder.scrapCode}). ` +
          `Wait for the Owner to settle it before creating another.`,
      );
    }

    // The photos are stored with the order and never change afterward, so they are written in the same step.
    const orderId = randomUUID();
    const storedImages = images.map((image) => ({
      ...image,
      storagePath: `${businessId}/scrap-orders/${orderId}/${randomUUID()}.${image.extension}`,
    }));
    const uploadedPaths: string[] = [];

    try {
      for (const image of storedImages) {
        await uploadObject(image.storagePath, image.buffer, image.mimeType);
        uploadedPaths.push(image.storagePath);
      }

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const created = await prisma.$transaction(async (tx) => {
            const existing = await tx.scrapOrder.findFirst({
              where: { businessId, lotItemId, status: "PENDING" },
              orderBy: { createdAt: "desc" },
              select: { scrapCode: true, status: true },
            });
            if (existing) {
              throw new HttpError(
                409,
                `This lot item already has a scrap order waiting for review (${existing.scrapCode}). ` +
                  `Wait for the Owner to settle it before creating another.`,
              );
            }

            // One nested create: the order and its photos are saved together or not at all.
            const order = await tx.scrapOrder.create({
              data: {
                id: orderId,
                businessId,
                scrapCode: await this.generateScrapCode(businessId),
                variantId,
                lotItemId,
                scrapQty,
                unitCost,
                scrapSource,
                scrapScope,
                fromAudit,
                scrapReason,
                causeCode,
                causeDetail,
                disposalMethod,
                scannedBarcode: scannedBarcode || null,
                status: "PENDING",
                createdBy: actor.userId,
                images: {
                  create: storedImages.map((image) => ({
                    businessId,
                    storagePath: image.storagePath,
                    mimeType: image.mimeType,
                    sizeBytes: image.buffer.length,
                    uploadedBy: actor.userId,
                  })),
                },
              },
              include: orderInclude,
            });

            // The creator's original number and reason are stored as a count row too, so the Owner
            // sees both counters' reasons on the detail page in one shape.
            await tx.scrapOrderCount.create({
              data: {
                orderId,
                counterUserId: actor.userId,
                countedQty: damagedTake > 0 ? 0 : scrapQty,
                countedDamagedQty: damagedTake > 0 ? scrapQty : 0,
                note: causeDetail,
                submittedAt: new Date(),
              },
            });

            // The order and the quarantine are written in the same transaction: the goods never
            // sit on the shelf without a decision behind them, and the decision never exists
            // without the goods being off the shelf.
            if (scrapScope === "DEFECTIVE_UNITS") {
              // Only some units of the lot are scrapped, so the lot itself stays sellable: it
              // keeps its status and the good units stay on the shelf. The units the order covers
              // are counted as quarantined and as defective, so the lot shows what is off the shelf.
              const current = await tx.productLotItem.findUniqueOrThrow({
                where: { id: lotItemId },
                select: { quarantineQty: true, quarantineDefectiveQty: true },
              });
              // The units the order takes off the shelf are new for the lot, so they add to what
              // is already off it. The units that were already broken were off the shelf before
              // the order, so they are not counted twice.
              const quarantined = Math.max(current.quarantineQty ?? 0, damagedTake) + shelfTake;
              const defective = Math.max(current.quarantineDefectiveQty ?? 0, damagedTake) + shelfTake;
              // The units that were still on the shelf stay there while the Owner decides: the
              // order only marks them in the held bucket, so nothing leaves the shelf and no
              // ledger row is written before the decision. The point of sale refuses the lot
              // because of the waiting order, not because of this bucket.
              if (shelfTake > 0) {
                const held = await tx.inventoryBalance.updateMany({
                  where: { id: balance.id, quantityOnHand: { gte: shelfTake } },
                  data: {
                    heldQuantity: { increment: shelfTake },
                    updatedAt: new Date(),
                  },
                });
                if (held.count === 0) {
                  throw new HttpError(409, "Tồn kho của lô đã thay đổi, hãy kiểm tra lại số lượng hàng tồn.");
                }
              }
              await tx.productLotItem.update({
                where: { id: lotItemId },
                data: {
                  quarantineQty: quarantined,
                  quarantineDefectiveQty: defective > 0 ? defective : null,
                  quarantinedAt: new Date(),
                  quarantinedBy: actor.userId,
                  quarantineNote: `Tự động cách ly khi tạo phiếu hủy ${order.scrapCode}`,
                  // The task is done: the order exists, so the lot is no longer reserved for the
                  // employee it was handed to.
                  scrapAssignedToUserId: null,
                  scrapAssignedBy: null,
                  scrapAssignedAt: null,
                },
              });
            } else if (scrapScope === "SELLABLE_UNITS") {
              // The goods are old, not broken: the order marks them in the held bucket and the
              // Owner decides. Nothing leaves the shelf and no ledger row is written before the
              // decision; the point of sale refuses the lot because of the waiting order.
              const held = await tx.inventoryBalance.updateMany({
                where: { id: balance.id, quantityOnHand: { gte: scrapQty } },
                data: {
                  heldQuantity: { increment: scrapQty },
                  updatedAt: new Date(),
                },
              });
              if (held.count === 0) {
                throw new HttpError(409, "Tồn kho của lô đã thay đổi, hãy kiểm tra lại số lượng hàng tồn.");
              }
              await tx.productLotItem.update({
                where: { id: lotItemId },
                data: {
                  // The task is done: the order exists, so the lot is no longer reserved for the
                  // employee it was handed to.
                  scrapAssignedToUserId: null,
                  scrapAssignedBy: null,
                  scrapAssignedAt: null,
                },
              });
            } else {
              await tx.productLotItem.update({
                where: { id: lotItemId },
                data: {
                  status: "QUARANTINED",
                  quarantineQty: scrapQty,
                  quarantinedAt: new Date(),
                  quarantinedBy: actor.userId,
                  quarantineNote: `Tự động cách ly khi tạo phiếu hủy ${order.scrapCode}`,
                  // The task is done: the order exists, so the lot is no longer reserved for the
                  // employee it was handed to.
                  scrapAssignedToUserId: null,
                  scrapAssignedBy: null,
                  scrapAssignedAt: null,
                },
              });
            }

            return order;
          });
          return formatScrapOrder(created);
        } catch (error) {
          // P2002 is either a duplicate scrap code (retry with a fresh one) or the one-PENDING-per-target index.
          if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
            throw error;
          }
        }
      }
      throw new HttpError(409, "The scrap order could not be created. Try again.");
    } catch (error) {
      // Nothing was saved, so the files already in Storage would be orphans.
      await deleteObjects(uploadedPaths);
      throw error;
    }
  }

  async getScrapOrders(
    businessId: string,
    filters?: {
      status?: string;
      scrapSource?: string;
      startDate?: Date;
      endDate?: Date;
      skip?: number;
      take?: number;
    },
    finance = false,
    viewer?: ScrapActor | null,
  ) {
    const take = filters?.take || 20;
    const skip = filters?.skip || 0;

    const where: Prisma.ScrapOrderWhereInput = { businessId };
    // An employee only sees the orders they wrote or were assigned to count: the Owner sees all.
    if (viewer && viewer.role !== "OWNER") {
      where.OR = [{ createdBy: viewer.userId }, { secondCounterUserId: viewer.userId }];
    }
    if (filters?.status) where.status = filters.status;
    if (filters?.scrapSource) where.scrapSource = filters.scrapSource;
    if (filters?.startDate || filters?.endDate) {
      where.createdAt = {
        ...(filters.startDate ? { gte: filters.startDate } : {}),
        ...(filters.endDate ? { lte: filters.endDate } : {}),
      };
    }

    const [orders, total] = await Promise.all([
      prisma.scrapOrder.findMany({
        where,
        include: {
          ...orderInclude,
          _count: { select: { images: { where: { deletedAt: null } } } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      prisma.scrapOrder.count({ where }),
    ]);

    return {
      orders: orders.map((rawOrder) => {
        const order = shapeScrapCounts(rawOrder as any, viewer?.userId, viewer?.role === "OWNER");
        const formatted = formatScrapOrder(order) as unknown as Record<string, unknown>;
        if (finance) return formatted;
        // F10: gia von va gia tri ton that chi Owner duoc xem.
        const masked = { ...formatted };
        delete masked.unitCost;
        delete masked.totalLossValue;
        return masked;
      }),
      total,
    };
  }
  /** One order with its non-deleted photos as 5-minute signed links, so the Owner can review it. */
  async getScrapOrder(businessId: string, scrapOrderId: string, finance = false, viewer?: ScrapActor | null) {
    assertUuid(scrapOrderId, "Scrap order");
    const order = await prisma.scrapOrder.findFirst({
      where: { id: scrapOrderId, businessId },
      include: orderInclude,
    });
    if (!order) {
      throw new HttpError(404, "Scrap order not found");
    }
    // Only the people the order concerns may open it: the Owner, the employee who wrote it and
    // the second counter assigned to it.
    if (viewer && viewer.role !== "OWNER" && viewer.userId !== order.createdBy && viewer.userId !== order.secondCounterUserId) {
      throw new HttpError(403, "Bạn không có quyền xem phiếu hủy này.");
    }
    const images: ScrapImageDto[] = await imageService.listImagesForOrder(businessId, scrapOrderId);
    const shaped = shapeScrapCounts(order as any, viewer?.userId, viewer?.role === "OWNER");
    // The most either counter may enter: the units the lot still holds on the shelf plus the
    // ones waiting in the order (held). An order for an expired lot covers the broken units too.
    // A damage order covers the broken units an F07 count found, the same pool the creator gets.
    // It is the same pool the count is checked against on the server.
    const balance = order.lotItemId
      ? await prisma.inventoryBalance.findFirst({ where: { businessId, variantId: order.variantId, lotItemId: order.lotItemId } })
      : null;
    // A legacy order took its units off the shelf when it was raised, so the held bucket is
    // counted on top. A new order only marked them: they are still in quantityOnHand.
    const legacyHeld = order.lotItemId ? await hasLegacyHeldLedger(prisma, order.id) : false;
    // A damage order on a lot marked by F07 counts that audit pool, regardless of how the
    // order's source was recorded when it was raised. This is the same ceiling
    // recordScrapCount and approveScrapOrder enforce, so both counters see the same source.
    const fromAudit = order.fromAudit || (order.scrapScope === "DEFECTIVE_UNITS" && hasAuditDamaged(balance));
    const auditDamaged = fromAudit ? auditDamagedCeiling(balance!, order.scrapQty) : 0;
    const damageCount = (order.fromAudit || fromAudit) ? auditDamaged : balance ? balance.quantityOnHand + (legacyHeld ? balance.heldQuantity ?? 0 : 0) : 0;
    const maxCountable = balance
      ? order.scrapScope === "LOT_EXPIRED"
        ? balance.quantityOnHand + (legacyHeld ? balance.heldQuantity : 0) + balance.damagedQuantity
        : order.scrapScope === "DEFECTIVE_UNITS"
          ? damageCount
          : balance.quantityOnHand + (legacyHeld ? balance.heldQuantity : 0)
      : null;
    // What the second counter is shown: the sellable units on the shelf (the ceiling), the
    // broken units that stay in the lot and are not written off by this order, and the broken
    // units an F07 count found, which are offered as the starting number like the creator gets.
    const countHint = balance
      ? {
          maxSellable: balance.quantityOnHand,
          damagedPending: balance.damagedQuantity,
          damagedFromAudit: order.fromAudit ? Math.max(auditDamaged, order.scrapQty) : auditDamaged,
          fromAudit: order.fromAudit || fromAudit || (order.scrapScope === "LOT_EXPIRED" && auditDamaged > 0),
          // The broken units the order already took off the shelf while it waits for the
          // decision: they are not in the broken bucket yet, but they are what the staff in
          // front of them is counting, so they are offered too. It already covers the broken
          // units that came from the bucket, so it is a maximum, never a sum.
          defectiveQueued: order.lotItem?.quarantineDefectiveQty ?? 0,
        }
      : null;
    const formatted = formatScrapOrder({ ...shaped, images, maxCountable, countHint }) as unknown as Record<string, unknown>;
    if (finance) return formatted;
    // F10: gia von va gia tri ton that chi Owner duoc xem.
    const masked = { ...formatted };
    delete masked.unitCost;
    delete masked.totalLossValue;
    return masked;
  }


  async recordScrapCount(businessId: string, actor: ScrapActor, scrapOrderId: string, body: { countedQty?: unknown; countedDamagedQty?: unknown; note?: unknown; scannedBarcode?: unknown }, files?: { buffer: Buffer }[]) {
    assertStaff(actor); assertUuid(scrapOrderId, "Scrap order");
    // The two columns carry one count with an explicit source: F07 broken units go in
    // countedDamagedQty, units still on the shelf go in countedQty.
    const countedQty = Number(body.countedQty ?? 0);
    const countedDamagedQty = Number(body.countedDamagedQty ?? 0);
    const count = countedQty + countedDamagedQty;
    if (!Number.isInteger(countedQty) || !Number.isInteger(countedDamagedQty) || countedQty < 0 || countedDamagedQty < 0 || count <= 0) {
      throw new HttpError(400, "Số lượng đếm phải là số nguyên lớn hơn 0.");
    }
    if (countedQty > 0 && countedDamagedQty > 0) {
      throw new HttpError(400, "Mỗi phiếu chỉ đếm một nguồn: hàng lỗi từ kiểm kê hoặc hàng đang bán được.");
    }
    const scannedBarcode = typeof body.scannedBarcode === "string" ? body.scannedBarcode.trim().toUpperCase() : "";
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 100) : null;
    // Both counters must have photo evidence: the creator's photos are required at
    // creation, and the second counter's photos are required with every count.
    const images = imageService.prepareImages(files);
    const storedImages = images.map((image) => ({
      ...image,
      storagePath: `${businessId}/scrap-orders/${scrapOrderId}/counts/${randomUUID()}.${image.extension}`,
    }));
    const uploadedPaths: string[] = [];
    try {
      for (const image of storedImages) {
        await uploadObject(image.storagePath, image.buffer, image.mimeType);
        uploadedPaths.push(image.storagePath);
      }
      return await prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "PENDING") throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể đếm lại.`);
      if (locked.second_counter_user_id !== actor.userId) throw new HttpError(403, "Chỉ người kiểm kê thứ hai được gửi số đếm cho phiếu này.");
      if (locked.second_counter_status !== "ACCEPTED") throw new HttpError(409, "Người kiểm kê thứ hai chưa nhận việc nên chưa đếm được.");
      // The count is final once sent: a counter cannot change the number or add more photos.
      // Only the Owner can reassign the order, and reassigning clears the count.
      const existingCount = await tx.scrapOrderCount.findUnique({
        where: { orderId_counterUserId: { orderId: scrapOrderId, counterUserId: actor.userId } },
        select: { submittedAt: true },
      });
      if (existingCount?.submittedAt) throw new HttpError(409, "Bạn đã gửi số đếm rồi; không thể đếm lại hay gửi thêm ảnh. Liên hệ chủ cửa hàng nếu cần đếm lại.");
      const order = await tx.scrapOrder.findFirstOrThrow({
        where: { id: scrapOrderId, businessId },
        select: { scrapScope: true, scrapSource: true, scrapQty: true, variantId: true, lotItemId: true, lotItem: { select: { barcode: true } } },
      });
      // The counter stands in front of the goods: the label has to be scanned, and it has to be
      // the label of this order's lot, so a count can never be sent for another lot's goods.
      if (order.lotItemId) {
        if (!scannedBarcode) throw new HttpError(400, "Vui lòng quét tem của lô trước khi gửi số đếm.");
        if (!order.lotItem?.barcode || order.lotItem.barcode.toUpperCase() !== scannedBarcode) {
          throw new HttpError(409, "Tem quét được không thuộc lô của phiếu hủy này. Vui lòng quét đúng tem.");
        }
      }
      {
        const { balance } = await this.availableFor(tx, businessId, order.variantId, order.lotItemId);
        // A legacy order took its units off the shelf when it was raised, so the held bucket is
        // counted on top. A new order only marked them: they are still in quantityOnHand.
        const legacyHeld = await hasLegacyHeldLedger(tx, scrapOrderId);
        // Both counters count the units the lot still holds: the ones on the shelf (a legacy
        // order's waiting units included in held) and, for an expired lot that is destroyed
        // whole, the broken ones. A damage order counts the F07 broken units like the creator.
        // The same pool caps the input.
        const fromAuditOrder = order.scrapScope === "DEFECTIVE_UNITS" && hasAuditDamaged(balance);
        const auditDamaged = fromAuditOrder ? auditDamagedCeiling(balance, order.scrapQty) : 0;
        if (order.scrapScope === "DEFECTIVE_UNITS") {
          if (fromAuditOrder && countedQty > 0) {
            throw new HttpError(400, "Phiếu này đếm hàng lỗi từ kiểm kê. Vui lòng nhập số vào phần hàng lỗi.");
          }
          if (!fromAuditOrder && countedDamagedQty > 0) {
            throw new HttpError(400, "Phiếu này đếm hàng đang bán được. Vui lòng nhập số vào phần hàng bán được.");
          }
        }
        // Each count uses the order's source, so it is checked against that source only.
        const sourceMax = order.scrapScope === "LOT_EXPIRED"
          ? balance.damagedQuantity
          : fromAuditOrder
            ? auditDamaged
            : balance.quantityOnHand + (legacyHeld ? balance.heldQuantity : 0);
        if (count > sourceMax) throw new HttpError(409, `Số đếm vượt quá số lượng hàng hiện có của phiếu hủy (${sourceMax}).`);
      }
      await tx.scrapOrderCount.create({
        data: { orderId: scrapOrderId, counterUserId: actor.userId, countedQty, countedDamagedQty, note, submittedAt: new Date() },
      });
      await tx.scrapOrderImage.createMany({
        data: storedImages.map((image) => ({
          businessId,
          scrapOrderId,
          storagePath: image.storagePath,
          mimeType: image.mimeType,
          sizeBytes: image.buffer.length,
          uploadedBy: actor.userId,
          documentType: "PHOTO",
          note: note ? `Ảnh đếm thứ hai: ${note}` : "Ảnh đếm thứ hai",
        })),
      });
      const updated = await tx.scrapOrder.findFirstOrThrow({ where: { id: scrapOrderId, businessId }, include: orderInclude });
      return shapeScrapCounts(updated as any, actor.userId, false);
      });
    } catch (error) {
      await deleteObjects(uploadedPaths);
      throw error;
    }
  }

  async respondScrapSecondCounter(businessId: string, actor: ScrapActor, scrapOrderId: string, body: { action?: unknown; note?: unknown }) {
    assertStaff(actor); assertUuid(scrapOrderId, "Scrap order");
    const action = String(body.action ?? "");
    if (action !== "accept" && action !== "decline") throw new HttpError(400, "action must be accept or decline.");
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (action === "decline" && (!note || note.length > 100)) throw new HttpError(400, "Vui lòng nhập lý do từ chối (tối đa 100 ký tự).");
    return prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "PENDING") throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể phản hồi.`);
      if (locked.second_counter_user_id !== actor.userId) throw new HttpError(403, "Chỉ người kiểm kê thứ hai được giao mới phản hồi được.");
      if (locked.second_counter_status !== "PENDING") throw new HttpError(409, "Việc đếm thứ hai đã được phản hồi rồi.");
      if (action === "accept") {
        const updated = await tx.scrapOrder.update({ where: { id: scrapOrderId }, data: { secondCounterStatus: "ACCEPTED", secondCounterNote: null }, include: orderInclude });
        return shapeScrapCounts(updated as any, actor.userId, false);
      }
      await tx.scrapOrderCount.deleteMany({ where: { orderId: scrapOrderId, counterUserId: actor.userId } });
      const updated = await tx.scrapOrder.update({ where: { id: scrapOrderId }, data: { secondCounterUserId: null, secondCounterStatus: "PENDING", secondCounterNote: note } as any, include: orderInclude });
      return shapeScrapCounts(updated as any, actor.userId, false);
    });
  }

  async assignScrapSecondCounter(businessId: string, actor: ScrapActor, scrapOrderId: string, body: { secondCounterUserId?: unknown }) {
    // Chỉ chủ cửa hàng hoặc người lập phiếu được giao việc đếm thứ hai; kiểm tra lại trong
    // transaction vì người lập phiếu nằm trên phiếu, không trên actor.
    if (actor.role !== "OWNER") assertStaff(actor);
    assertUuid(scrapOrderId, "Scrap order");
    const secondId = typeof body.secondCounterUserId === "string" ? body.secondCounterUserId.trim() : "";
    if (!secondId) throw new HttpError(400, "Chưa chọn người kiểm kê thứ hai.");
    assertUuid(secondId, "Second counter");
    if (secondId === actor.userId) throw new HttpError(400, "Không thể tự gán chính mình làm người kiểm kê thứ hai. Hãy dùng nút Nhận đếm thứ hai nếu muốn tự nhận việc.");
    await assertActiveStaff(prisma, businessId, [secondId]);
    return prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "PENDING") throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể gán người đếm.`);
      // Only the Owner and the order's creator hand out the second count. The assignee is the
      // second approval: they can accept or decline, never pass the task on.
      if (actor.role !== "OWNER" && locked.created_by !== actor.userId) {
        throw new HttpError(403, "Chỉ chủ cửa hàng hoặc người lập phiếu được giao việc đếm thứ hai.");
      }
      if (locked.created_by === secondId) throw new HttpError(400, "Người kiểm kê thứ hai phải khác người lập phiếu.");
      // A second counter already holds the task. It is only handed out again after that person
      // declines (a decline clears the assignee), so an unanswered assignment stays locked.
      if (locked.second_counter_user_id) {
        throw new HttpError(409, "Đã có người đếm thứ hai được giao. Chỉ giao lại được khi người đó từ chối.");
      }
      // Once the second counter has sent their number both counts are in, so the task cannot be
      // handed out again (that would wipe a submitted count). The creator's own count row is
      // recorded at creation and must not block the first assignment.
      const submitted = await tx.scrapOrderCount.findFirst({
        where: { orderId: scrapOrderId, submittedAt: { not: null }, counterUserId: { not: locked.created_by } },
        select: { id: true },
      });
      if (submitted) throw new HttpError(409, "Người kiểm kê thứ hai đã gửi số đếm; không thể giao lại việc đếm. Hãy duyệt, từ chối hoặc hủy phiếu.");
      await tx.scrapOrderCount.deleteMany({ where: { orderId: scrapOrderId, counterUserId: { not: locked.created_by } } });
      const updated = await tx.scrapOrder.update({ where: { id: scrapOrderId }, data: { secondCounterUserId: secondId, secondCounterStatus: "PENDING", secondCounterNote: null }, include: orderInclude });
      return shapeScrapCounts(updated as any, actor.userId, actor.role === "OWNER");
    });
  }

  /**
   * Owner only. Atomic: checks the photos the Owner saw, reduces stock, writes the ledger row and
   * completes the order. The order row stays locked, so photos cannot change during the approval.
   */
  async approveScrapOrder(
    businessId: string,
    actor: ScrapActor,
    scrapOrderId: string,
    body: { reviewedImageIds?: unknown; conflictResolved?: unknown; countSource?: unknown },
  ) {
    assertOwner(actor);
    assertUuid(scrapOrderId, "Scrap order");

    if (!Array.isArray(body.reviewedImageIds) || body.reviewedImageIds.some((id) => typeof id !== "string")) {
      throw new HttpError(400, "reviewedImageIds must be a list of the photo ids you reviewed.");
    }
    const reviewed = new Set(body.reviewedImageIds as string[]);
    // Which employee's count becomes the written-off quantity when the two counters
    // disagree. The legacy boolean is still accepted for one release and means CREATOR.
    const rawCountSource = typeof body.countSource === "string" ? body.countSource.trim() : "";
    if (rawCountSource && rawCountSource !== "CREATOR" && rawCountSource !== "SECOND_COUNTER") {
      throw new HttpError(400, "countSource must be CREATOR or SECOND_COUNTER.");
    }
    const chosenCountSource: "CREATOR" | "SECOND_COUNTER" | null =
      rawCountSource === "CREATOR" || rawCountSource === "SECOND_COUNTER"
        ? rawCountSource
        : body.conflictResolved === true
          ? "CREATOR"
          : null;

    const result = await prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "PENDING") {
        throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể được duyệt.`);
      }

      const images = await tx.scrapOrderImage.findMany({
        where: { businessId, scrapOrderId, deletedAt: null },
        select: { id: true },
      });
      if (images.length === 0) {
        throw new HttpError(409, "This scrap order has no photos. Reject it or ask staff to add photos.");
      }
      const current = new Set(images.map((image) => image.id));
      const same = current.size === reviewed.size && [...current].every((id) => reviewed.has(id));
      if (!same) {
        throw new HttpError(409, "The photos changed since you reviewed them. Open the order again and review them.");
      }

      const order = await tx.scrapOrder.findFirstOrThrow({ where: { id: scrapOrderId, businessId } });
      // A second, independent count is mandatory: the Owner never settles an order the staff
      // filed alone, and the second counter must have accepted and sent their number.
      if (!order.secondCounterUserId) {
        throw new HttpError(409, "Phiếu chưa có người kiểm kê thứ hai. Hãy gán người đếm và chờ họ gửi số đếm trước khi duyệt.");
      }
      let effectiveQty = order.scrapQty;
      let effectiveDamagedQty = 0;
      let countSourceChosen: "CREATOR" | "SECOND_COUNTER" | null = "CREATOR";
      if (order.secondCounterUserId) {
        if (order.secondCounterStatus !== "ACCEPTED") throw new HttpError(409, "Người kiểm kê thứ hai chưa xác nhận. Hãy chờ họ nhận việc và gửi số đếm, hoặc gán người khác.");
        const counts = await tx.scrapOrderCount.findMany({ where: { orderId: scrapOrderId }, select: { countedQty: true, countedDamagedQty: true, submittedAt: true, counterUserId: true } });
        const agreement = resolveScrapCountAgreement({ secondCounterUserId: order.secondCounterUserId, scrapQty: order.scrapQty, counts });
        if (agreement === "NOT_STARTED" || agreement === "PENDING") throw new HttpError(409, "Người kiểm kê thứ hai chưa xác nhận. Hãy chờ họ gửi số đếm rồi mới duyệt.");
        const second = secondSubmittedCount(counts, order.secondCounterUserId);
        if (agreement === "CONFLICT") {
          if (!chosenCountSource) throw new HttpError(409, "Hai người đếm lệch số. Hãy chọn số của một trong hai người đếm hoặc từ chối phiếu.");
          countSourceChosen = chosenCountSource;
          if (chosenCountSource === "SECOND_COUNTER") {
            if (!second) throw new HttpError(409, "Người kiểm kê thứ hai chưa gửi số đếm.");
            effectiveQty = second.countedQty + second.countedDamagedQty;
            effectiveDamagedQty = second.countedDamagedQty;
          }
        } else if (chosenCountSource === "SECOND_COUNTER") {
          // AGREED: both counts are the same number, so either source writes off the same qty.
          countSourceChosen = "SECOND_COUNTER";
          if (second) {
            effectiveQty = second.countedQty + second.countedDamagedQty;
            effectiveDamagedQty = second.countedDamagedQty;
          }
        }
      }
      if (!Number.isInteger(effectiveQty) || effectiveQty <= 0) {
        throw new HttpError(409, "Số lượng hủy không hợp lệ.");
      }
      await assertVariantNotLockedForAudit(tx, businessId, order.variantId);

      // The target is always a lot item: a product with no lot never expires, so it has nothing
      // to scrap.
      let lotItem: { id: string; status: string; expirationDate: Date; quarantineQty: number | null; quarantineDefectiveQty: number | null; quarantinedAt: Date | null; quarantinedBy: string | null; quarantineNote: string | null } | null = null;

      if (!order.lotItemId) {
        throw new HttpError(409, "Phiếu hủy này không có lô hàng nên không thể hủy hàng.");
      }
      lotItem = await tx.productLotItem.findFirstOrThrow({
        where: { id: order.lotItemId, businessId },
        select: {
          id: true, status: true, expirationDate: true,
          quarantineQty: true, quarantineDefectiveQty: true,
          quarantinedAt: true, quarantinedBy: true, quarantineNote: true,
        },
      });
      // An order that covers the broken units of a lot, or a few good units of a sellable lot,
      // leaves the lot sellable, so the lot is not quarantined. Every other order takes the whole
      // lot, which is quarantined when it is raised.
      if (order.scrapScope !== "DEFECTIVE_UNITS" && order.scrapScope !== "SELLABLE_UNITS" && lotItem.status !== "QUARANTINED") {
        throw new HttpError(
          409,
          `Lô hàng đang ${lotStatusLabel(lotItem.status)}, không phải đang cách ly, nên không thể hủy hàng.`,
        );
      }

      // The order carries the code of the label the staff scanned when the order was raised. The
      // barcode of a lot item never changes, so a mismatch means the order is about another lot
      // than the one that was scanned. An order raised before the scan existed carries no code
      // and is approved as it is.
      if (order.scannedBarcode) {
        const currentBarcode = await tx.productLotItem.findFirst({
          where: { id: order.lotItemId, businessId },
          select: { barcode: true },
        });
        if (!currentBarcode?.barcode || currentBarcode.barcode.toUpperCase() !== order.scannedBarcode.toUpperCase()) {
          throw new HttpError(409, "Mã tem trên phiếu không còn khớp với lô hàng. Hãy kiểm tra lại trước khi duyệt.");
        }
      }

      await lockCostVariants(tx, businessId, [order.variantId]);
      const { balance } = await this.availableFor(tx, businessId, order.variantId, order.lotItemId);
      const orderFromAudit = order.scrapScope === "DEFECTIVE_UNITS" && hasAuditDamaged(balance);
      // How much of the settled count comes from the audit-broken bucket. A damage order on an
      // F07-marked lot counts that pool (the same ceiling shown to both counters); the second
      // count carries its own source.
      effectiveDamagedQty = orderFromAudit ? order.scrapQty : 0;

      // The order covers the whole stock of the lot item, so the write-off may span both pools:
      // the damaged goods go first, the rest comes off the sellable stock. Each decrement is
      // conditional: if the stock changed meanwhile it matches no row and the approval stops.
      // An order that took good units off the shelf because they are old writes off the held
      // bucket instead: those units already left the sellable count when the order was raised.
      // The units that were already off the shelf when the order was raised: they left the sellable
      // count then, so this row only writes off what the order still holds in the buckets.
      const valuation = await postInventoryCost(tx, { businessId, variantId: order.variantId, quantityChanged: -effectiveQty,
        referenceDocType: "SCRAP_ORDER", referenceDocId: scrapOrderId, createdBy: actor.userId });
      const heldBefore = balance.heldQuantity ?? 0;
      // Orders raised before the held bucket became a marker took their units off the shelf
      // already, and wrote a SCRAP_HELD row for it. Those orders are settled the old way.
      const legacyHeld = await hasLegacyHeldLedger(tx, scrapOrderId);
      // The broken units a damage order really destroys. The units it moves into the broken
      // bucket stay there, so only this share leaves the stock in the disposal step below.
      let defectiveDisposalQty = 0;
      // When the Owner picks the smaller count, the held units above that count go back
      // on the shelf instead of being written off.
      const excessHeld =
        order.scrapScope === "SELLABLE_UNITS"
          ? Math.max(0, heldBefore - effectiveQty)
          : order.scrapScope === "DEFECTIVE_UNITS"
            ? Math.max(0, heldBefore - effectiveQty)
            : 0;
      if (countSourceChosen === "SECOND_COUNTER" && effectiveQty !== order.scrapQty) {
        // Same pool the counters were shown: the shelf, the order's held units, and for a damage
        // order the broken units an F07 count found.
        const auditDamaged = await availableAuditDamaged(tx, businessId, order.lotItemId, balance, scrapOrderId);
        const sourceAvailable = effectiveDamagedQty > 0
          ? auditDamaged
          : balance.quantityOnHand + (legacyHeld ? heldBefore : 0);
        const pool = order.scrapScope === "LOT_EXPIRED" ? balance.damagedQuantity : sourceAvailable;
        if ((effectiveDamagedQty > 0 ? effectiveDamagedQty : effectiveQty) > pool) {
          throw new HttpError(409, `Số đếm vượt quá số lượng hàng hiện có của phiếu hủy (${pool}).`);
        }
      }
      if (excessHeld > 0) {
        // A legacy order's units are already off the shelf, so the ones above the chosen count go
        // back on it. A new order only marked them: the shelf was never touched, so the mark is
        // simply cleared.
        const returned = await tx.inventoryBalance.updateMany({
          where: { id: balance.id, heldQuantity: { gte: excessHeld } },
          data: legacyHeld
            ? {
              quantityOnHand: { increment: excessHeld },
              heldQuantity: { decrement: excessHeld },
              updatedAt: new Date(),
            }
            : {
              heldQuantity: { decrement: excessHeld },
              updatedAt: new Date(),
            },
        });
        if (returned.count === 0) {
          throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
        }
        if (legacyHeld) {
          const afterReturn = await tx.inventoryBalance.aggregate({
            where: { businessId, variantId: order.variantId },
            _sum: { quantityOnHand: true },
          });
          await tx.inventoryLedger.create({
            data: {
              businessId,
              variantId: order.variantId,
              lotItemId: order.lotItemId,
              transactionType: "STOCK_ADJUSTMENT_IN",
              quantityChanged: excessHeld,
              balanceAfter: afterReturn._sum.quantityOnHand ?? 0,
              unitCost: order.unitCost,
              totalCostValue: new Prisma.Decimal(0),
              referenceDocType: "SCRAP_ORDER",
              referenceDocId: scrapOrderId,
              createdBy: actor.userId,
            },
          });
        }
      }
      const heldPart = order.scrapScope === "SELLABLE_UNITS" || order.scrapScope === "DEFECTIVE_UNITS" ? Math.min(Math.max(0, heldBefore - excessHeld), effectiveQty) : 0;
      if (order.scrapScope === "SELLABLE_UNITS") {
        // Old stock is not broken: only the sellable units are written off, the broken bucket
        // stays as it is. The held units first; when the chosen count is bigger than what the
        // order holds (the second counter counted the units still on the shelf too), the rest
        // comes off the shelf.
        const remaining = effectiveQty - heldPart;
        if (heldPart > 0) {
          const reduced = await tx.inventoryBalance.updateMany({
            where: { id: balance.id, heldQuantity: { gte: heldPart } },
            data: { heldQuantity: { decrement: heldPart }, updatedAt: new Date() },
          });
          if (reduced.count === 0) {
            throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
          }
        }
        // A legacy order's held units are already off the shelf; a new order only marked them,
        // so the shelf has to give them up now.
        const offShelf = legacyHeld ? remaining : remaining + heldPart;
        if (offShelf > 0) {
          const reduced = await tx.inventoryBalance.updateMany({
            where: { id: balance.id, quantityOnHand: { gte: offShelf } },
            data: { quantityOnHand: { decrement: offShelf }, updatedAt: new Date() },
          });
          if (reduced.count === 0) {
            throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
          }
        }
      } else if (order.scrapScope === "DEFECTIVE_UNITS") {
        if (!orderFromAudit) {
          // Broken goods not from F07: the settled units leave the sellable shelf and join
          // hàng lỗi (damagedQuantity), without writing them off from the lot's quarantine.
          const remaining = effectiveQty - heldPart;
          if (heldPart > 0) {
            const reduced = await tx.inventoryBalance.updateMany({
              where: { id: balance.id, heldQuantity: { gte: heldPart } },
              data: { heldQuantity: { decrement: heldPart }, updatedAt: new Date() },
            });
            if (reduced.count === 0) {
              throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
            }
          }
          const offShelf = legacyHeld ? remaining : remaining + heldPart;
          if (offShelf > 0) {
            const reduced = await tx.inventoryBalance.updateMany({
              where: { id: balance.id, quantityOnHand: { gte: offShelf } },
              data: {
                quantityOnHand: { decrement: offShelf },
                damagedQuantity: { increment: offShelf },
                updatedAt: new Date(),
              },
            });
            if (reduced.count === 0) {
              throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
            }
          }
          defectiveDisposalQty = 0;
        } else if (effectiveDamagedQty === effectiveQty) {
          // An audit-damaged order folds the F07 broken units into hàng lỗi (damagedQuantity)
          // and clears the F07 mark. Those units were already off the shelf, so quantityOnHand
          // stays untouched.
          const reduced = await tx.inventoryBalance.updateMany({
            where: { id: balance.id, damagedFromAudit: { gte: effectiveDamagedQty } },
            data: {
              damagedQuantity: { increment: effectiveDamagedQty },
              damagedFromAudit: { decrement: effectiveDamagedQty },
              updatedAt: new Date(),
            },
          });
          if (reduced.count === 0) {
            throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
          }
          defectiveDisposalQty = 0;
        } else {
          // A legacy audit-damaged order where the owner settled more than the audit bucket:
          // only the units actually taken from the shelf/held bucket come off quantityOnHand.
        const remaining = effectiveQty - heldPart;
        // The F07 units this order settles are spoken for, so another approved order cannot take them.
        const otherPending = await tx.scrapOrder.aggregate({
          where: {
            businessId,
            lotItemId: order.lotItemId,
            scrapScope: "DEFECTIVE_UNITS",
            scrapSource: { not: "SELLABLE_STOCK" },
            status: "COMPLETED",
            disposalDate: null,
            id: { not: scrapOrderId },
          },
          _sum: { approvedQty: true },
        });
        const auditFree = Math.max(0, Math.min(balance.damagedFromAudit ?? 0, balance.damagedQuantity) - (otherPending._sum.approvedQty ?? 0));
        const auditPart = Math.min(auditFree, Math.max(0, remaining));
        // A new order's held units are still on the shelf, so they are not offered twice here.
        const shelfPool = legacyHeld ? balance.quantityOnHand : Math.max(0, balance.quantityOnHand - heldPart);
        const shelfPart = Math.min(Math.max(0, remaining - auditPart), shelfPool);
        if (auditPart > 0) {
          const merged = await tx.inventoryBalance.updateMany({
            where: { id: balance.id, damagedFromAudit: { gte: auditPart } },
            data: {
              damagedQuantity: { increment: auditPart },
              damagedFromAudit: { decrement: auditPart },
              updatedAt: new Date(),
            },
          });
          if (merged.count === 0) {
            throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
          }
        }
        if (heldPart > 0 && shelfPart > 0) {
          // A legacy order's held units are already off the shelf. A new order only marked them,
          // so they leave the shelf now, in the same step they become broken stock.
          const moved = await tx.inventoryBalance.updateMany({
            where: legacyHeld
              ? { id: balance.id, heldQuantity: { gte: heldPart } }
              : { id: balance.id, heldQuantity: { gte: heldPart }, quantityOnHand: { gte: heldPart } },
            data: legacyHeld
              ? { heldQuantity: { decrement: heldPart }, damagedQuantity: { increment: heldPart }, updatedAt: new Date() }
              : {
                quantityOnHand: { decrement: heldPart },
                heldQuantity: { decrement: heldPart },
                damagedQuantity: { increment: heldPart },
                updatedAt: new Date(),
              },
          });
          if (moved.count === 0) {
            throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
          }
        }
        if (shelfPart > 0) {
          const moved = await tx.inventoryBalance.updateMany({
            where: { id: balance.id, quantityOnHand: { gte: shelfPart } },
            data: { quantityOnHand: { decrement: shelfPart }, damagedQuantity: { increment: shelfPart }, updatedAt: new Date() },
          });
          if (moved.count === 0) {
            throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
          }
        }
        // Only the units lifted off the shelf/held bucket are written off; the audit-damaged
        // units are now part of hàng lỗi and never decrement quantityOnHand.
        defectiveDisposalQty = shelfPart + (heldPart > 0 && shelfPart > 0 ? heldPart : 0);
        }
      } else {
        const damagedPart = Math.min(balance.damagedQuantity, effectiveQty);
        const sellablePart = effectiveQty - damagedPart;
        if (damagedPart > 0) {
          const auditPart = Math.min(balance.damagedFromAudit ?? 0, damagedPart);
          const reduced = await tx.inventoryBalance.updateMany({
            where: { id: balance.id, damagedQuantity: { gte: damagedPart } },
            data: { damagedQuantity: { decrement: damagedPart }, damagedFromAudit: { decrement: auditPart }, updatedAt: new Date() },
          });
          if (reduced.count === 0) {
            throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
          }
        }
        if (sellablePart > 0) {
          const reduced = await tx.inventoryBalance.updateMany({
            where: { id: balance.id, quantityOnHand: { gte: sellablePart } },
            data: { quantityOnHand: { decrement: sellablePart }, updatedAt: new Date() },
          });
          if (reduced.count === 0) {
            throw new HttpError(409, "There is not enough stock left to scrap this quantity.");
          }
        }
      }

      // The goods are destroyed in the same step as the approval, so the Owner no longer confirms
      // the physical disposal by hand. The broken bucket is not written off: it only grows, so the
      // lot keeps every broken unit it ever had, settled or not. A damage order only gives back
      // the quarantine it took when it was raised; the other orders already wrote theirs off
      // above, and this step records that the goods were destroyed.
      const disposalQty = order.scrapScope === "DEFECTIVE_UNITS" ? defectiveDisposalQty : 0;
      if (disposalQty > 0 && order.lotItemId) {
        const disposalLot = await tx.productLotItem.findFirstOrThrow({
          where: { id: order.lotItemId, businessId },
          select: { id: true, quarantineQty: true, quarantineDefectiveQty: true },
        });
        const quarantineLeft = Math.max(0, (disposalLot.quarantineQty ?? 0) - disposalQty);
        const defectiveLeft = Math.max(0, (disposalLot.quarantineDefectiveQty ?? 0) - disposalQty);
        await tx.productLotItem.update({
          where: { id: disposalLot.id },
          data: {
            quarantineQty: quarantineLeft > 0 ? quarantineLeft : null,
            quarantineDefectiveQty: defectiveLeft > 0 ? defectiveLeft : null,
          },
        });
      }

      // balanceAfter follows the other ledger writers: the variant's total on hand across lots.
      const variantTotal = await tx.inventoryBalance.aggregate({
        where: { businessId, variantId: order.variantId },
        _sum: { quantityOnHand: true },
      });
      const totalCost = valuation.valueChanged;
      // One row per approved order, so the stock log shows the order once. A legacy order's units
      // already left the sellable count when it was raised, so the row moves no quantity for them.
      // A new order only marked them: the shelf gives them up now, so the row carries the loss.
      // A damage order writes its broken units off here instead of on a separate disposal row.
      const ledgerQty =
        order.scrapScope === "SELLABLE_UNITS"
          ? legacyHeld ? 0 : effectiveQty
          : order.scrapScope === "DEFECTIVE_UNITS"
            ? disposalQty
            : effectiveQty;
      await tx.inventoryLedger.create({
        data: {
          businessId,
          variantId: order.variantId,
          lotItemId: order.lotItemId,
          transactionType: "SCRAP_DISPOSAL",
          quantityChanged: -ledgerQty,
          balanceAfter: variantTotal._sum.quantityOnHand ?? 0,
          unitCost: valuation.unitCost,
          totalCostValue: totalCost,
          referenceDocType: "SCRAP_ORDER",
          referenceDocId: scrapOrderId,
          createdBy: actor.userId,
        },
      });

      // The lot item is SCRAPPED only when nothing is left on it; otherwise it keeps what is still quarantined.
      let lotScrapped = false;

      if (lotItem) {
        const lotStock = await tx.inventoryBalance.aggregate({
          where: { businessId, lotItemId: order.lotItemId },
          _sum: { quantityOnHand: true, damagedQuantity: true, damagedFromAudit: true },
        });
        const lotRemaining = (lotStock._sum.quantityOnHand ?? 0) + (lotStock._sum.damagedQuantity ?? 0) + (lotStock._sum.damagedFromAudit ?? 0);

        if (lotRemaining === 0) {
          await tx.productLotItem.update({ where: { id: lotItem.id }, data: { status: "SCRAPPED" } });
          lotScrapped = true;
        } else if (order.scrapScope === "SELLABLE_UNITS") {
          // The good units of the lot were taken off the shelf because they are old. The lot
          // keeps its status and its quarantine counts: it was never quarantined.
        } else if (order.scrapScope === "DEFECTIVE_UNITS") {
          // Only the broken units were settled: the lot keeps its status, so the good units of the
          // lot stay sellable. Its quarantine counts were already lowered by the disposal above.
        } else {
          const quarantineLeft = (lotItem.quarantineQty ?? effectiveQty) - effectiveQty;
          if (quarantineLeft > 0) {
            // A scrap order takes the defective units first: they are the ones that can only be destroyed.
            const defectiveLeft = Math.min(quarantineLeft, Math.max(0, (lotItem.quarantineDefectiveQty ?? 0) - effectiveQty));
            await tx.productLotItem.update({ where: { id: lotItem.id }, data: { quarantineQty: quarantineLeft, quarantineDefectiveQty: defectiveLeft > 0 ? defectiveLeft : null } });
          } else {
            await tx.productLotItem.update({
              where: { id: lotItem.id },
              data: {
                status: lotStatusService.calculateStatus(lotItem.expirationDate),
                quarantineQty: null,
                quarantineDefectiveQty: null,
                quarantinedAt: null,
                quarantinedBy: null,
                quarantineNote: null,
              },
            });
          }
        }
      }

      // The disposal council is the approver (who leads it), the staff member who wrote the
      // minutes and the second counter who counted the order independently. All three names are
      // needed, because the dossier asks for at least three council members.
      const councilUsers = await tx.user.findMany({
        where: { id: { in: [actor.userId, order.createdBy, order.secondCounterUserId].filter((id): id is string => Boolean(id)) } },
        select: { id: true, fullName: true },
      });
      const councilName = (id: string | null) => councilUsers.find((member) => member.id === id)?.fullName.trim() ?? "";
      // The approver leads the council, so their name comes first, then the creator and the supervisor.
      const councilNames = [...new Set([councilName(actor.userId), councilName(order.createdBy), councilName(order.secondCounterUserId)].filter(Boolean))];
      if (councilNames.length < MIN_DISPOSAL_WITNESSES) {
        throw new HttpError(409, "Không tìm đủ thành viên hội đồng tiêu hủy để lập biên bản.");
      }

      const completed = await tx.scrapOrder.update({
        where: { id: scrapOrderId },
        data: {
          status: "COMPLETED",
          approvedBy: actor.userId,
          approvedAt: new Date(),
          approvedQty: effectiveQty,
          countSourceChosen,
          // The goods are destroyed when the Owner approves, so the day of the approval is the
          // day of the physical disposal - unless the dossier already recorded the real day.
          disposalDate: order.disposalDate ?? new Date(),
          // In this database total_loss_value is a plain column (not generated), so the loss is stored here.
          totalLossValue: totalCost.negated(),
          unitCost: valuation.unitCost,
          witnessNames: councilNames.join(", "),
        },
        include: orderInclude,
      });

      return {
        scrapOrder: formatScrapOrder(completed),
        // A damage order writes its broken units off in the disposal step, not off the shelf.
        inventoryReduced: order.scrapScope === "DEFECTIVE_UNITS" && orderFromAudit ? 0 : effectiveQty,
        lossAmount: Number(totalCost.negated()),
        lotScrapped,
        ledgerCreated: true,
      };
    }, { maxWait: 10000, timeout: 10000 });

    return result;
  }

  /**
   * A pending order only marks units in the held bucket; the shelf quantity never changed. When
   * the order is rejected or cancelled, clear that mark so the stock stays as it was. A damage
   * order also gives back the quarantine it added for the units lifted from the shelf; the units
   * that were already broken stay counted.
   */
  private async returnHeldUnits(
    tx: Prisma.TransactionClient,
    businessId: string,
    order: { id: string; variantId: string; lotItemId: string | null; scrapQty: number; unitCost: Prisma.Decimal; scrapScope?: string },
    actor: ScrapActor,
  ) {
    const balance = await tx.inventoryBalance.findFirst({
      where: { businessId, variantId: order.variantId, lotItemId: order.lotItemId },
      select: { id: true, quantityOnHand: true, heldQuantity: true },
    });
    if (!balance) return;
    // The held bucket only holds the units of the order that is being settled: a lot has one
    // order waiting for review at a time.
    const heldQty = Math.min(balance.heldQuantity, order.scrapQty);
    if (heldQty <= 0) return;
    // Older versions of the demo decremented quantityOnHand and wrote SCRAP_HELD when the order
    // was raised, then returned the units on cancel. Orders created now only mark the held
    // bucket, so clearing that mark must not add them to the shelf: 10 + 3 would become 13.
    const wasTakenOffShelf = await hasLegacyHeldLedger(tx, order.id);
    const update: Prisma.InventoryBalanceUpdateManyMutationInput = wasTakenOffShelf
      ? {
        quantityOnHand: { increment: heldQty },
        heldQuantity: { decrement: heldQty },
        updatedAt: new Date(),
      }
      : {
        heldQuantity: { decrement: heldQty },
        updatedAt: new Date(),
      };
    const restored = await tx.inventoryBalance.updateMany({
      where: {
        id: balance.id,
        heldQuantity: { gte: heldQty },
        // A legacy order can only give back what it actually took off the shelf.
        ...(wasTakenOffShelf ? { quantityOnHand: { lte: balance.quantityOnHand } } : {}),
      },
      data: update,
    });
    if (restored.count === 0) return;
    // A damage order also counted the units it took off the shelf as quarantined and as
    // defective, so the lot gives them back as well. The units that were already broken stay
    // counted: they were off the shelf before the order.
    if (order.scrapScope === "DEFECTIVE_UNITS" && order.lotItemId) {
      const lotItem = await tx.productLotItem.findUnique({
        where: { id: order.lotItemId },
        select: { quarantineQty: true, quarantineDefectiveQty: true },
      });
      if (lotItem) {
        const quarantined = Math.max(0, (lotItem.quarantineQty ?? 0) - heldQty);
        const defective = Math.max(0, (lotItem.quarantineDefectiveQty ?? 0) - heldQty);
        await tx.productLotItem.update({
          where: { id: order.lotItemId },
          data: {
            quarantineQty: quarantined > 0 ? quarantined : null,
            quarantineDefectiveQty: defective > 0 ? defective : null,
            quarantinedAt: quarantined > 0 ? new Date() : null,
            quarantinedBy: quarantined > 0 ? actor.userId : null,
          },
        });
      }
    }
    const variantTotal = await tx.inventoryBalance.aggregate({
      where: { businessId, variantId: order.variantId },
      _sum: { quantityOnHand: true },
    });
    if (!wasTakenOffShelf) return;
    await tx.inventoryLedger.create({
      data: {
        businessId,
        variantId: order.variantId,
        lotItemId: order.lotItemId,
        transactionType: "STOCK_ADJUSTMENT_IN",
        quantityChanged: heldQty,
        balanceAfter: variantTotal._sum.quantityOnHand ?? 0,
        unitCost: order.unitCost,
        totalCostValue: new Prisma.Decimal(0),
        referenceDocType: "SCRAP_ORDER",
        referenceDocId: order.id,
        createdBy: actor.userId,
      },
    });
  }

  /**
   * Owner only, with or without photos (a missing photo is itself a valid reason).
   * Final: the lot stays QUARANTINED and staff create a new scrap order.
   */
  async rejectScrapOrder(
    businessId: string,
    actor: ScrapActor,
    scrapOrderId: string,
    body: { reasonCode?: unknown; note?: unknown },
  ) {
    assertOwner(actor);
    assertUuid(scrapOrderId, "Scrap order");

    const reasonCode = String(body.reasonCode ?? "");
    if (!(REJECTION_REASON_CODES as readonly string[]).includes(reasonCode)) {
      throw new HttpError(400, `reasonCode must be one of ${REJECTION_REASON_CODES.join(", ")}.`);
    }
    if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
      throw new HttpError(400, "note must be text.");
    }
    const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
    if (note && note.length > 100) {
      throw new HttpError(400, "note must be 100 characters or fewer.");
    }

    return prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "PENDING") {
        throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể bị từ chối.`);
      }
      // Rejecting is a decision on the two counts, just like approving. The Owner cannot dismiss
      // an order before the second counter has actually sent their number.
      if (!locked.second_counter_user_id || locked.second_counter_status !== "ACCEPTED") {
        throw new HttpError(409, "Phiếu chưa có người kiểm kê thứ hai xác nhận. Hãy chờ họ nhận việc và gửi số đếm.");
      }
      const order = await tx.scrapOrder.findFirstOrThrow({
        where: { id: scrapOrderId, businessId },
        select: { id: true, variantId: true, lotItemId: true, scrapQty: true, unitCost: true, scrapScope: true },
      });
      const counts = await tx.scrapOrderCount.findMany({
        where: { orderId: scrapOrderId },
        select: { countedQty: true, submittedAt: true, counterUserId: true },
      });
      const agreement = order.scrapQty === null
        ? null
        : resolveScrapCountAgreement({ secondCounterUserId: locked.second_counter_user_id, scrapQty: order.scrapQty, counts });
      if (agreement !== "AGREED" && agreement !== "CONFLICT") {
        throw new HttpError(409, "Người kiểm kê thứ hai chưa gửi số đếm. Hãy chờ họ hoàn tất rồi mới từ chối phiếu.");
      }
      // The held mark is cleared on rejection: the order did not approve a loss, so the stock
      // stays exactly as it was when the order was raised. The order row is locked, so a second
      // count cannot be submitted between the check and this decision.
      if (order.scrapScope === "SELLABLE_UNITS" || order.scrapScope === "DEFECTIVE_UNITS") {
        await this.returnHeldUnits(tx, businessId, order, actor);
      }
      const rejected = await tx.scrapOrder.update({
        where: { id: scrapOrderId },
        data: {
          status: "REJECTED",
          rejectedBy: actor.userId,
          rejectedAt: new Date(),
          rejectionReasonCode: reasonCode,
          rejectionNote: note,
        },
        include: orderInclude,
      });
      return formatScrapOrder(rejected);
    });
  }

  /**
   * Owner only. Closes a PENDING order without approving or rejecting it: no stock, ledger or lot
   * change, so the lot item stays QUARANTINED and the photos stay as they were. Used when the
   * order can no longer be judged, for example when the staff member who raised it has left.
   */
  async cancelScrapOrder(
    businessId: string,
    actor: ScrapActor,
    scrapOrderId: string,
    body: { note?: unknown },
  ) {
    assertOwner(actor);
    assertUuid(scrapOrderId, "Scrap order");

    if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
      throw new HttpError(400, "note must be text.");
    }
    const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
    if (note && note.length > 100) {
      throw new HttpError(400, "note must be 100 characters or fewer.");
    }

    return prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "PENDING") {
        throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể bị huỷ.`);
      }
      // The held mark is cleared on cancel: the order was closed without a decision, so no stock
      // leaves or returns to the shelf.
      const order = await tx.scrapOrder.findFirstOrThrow({
        where: { id: scrapOrderId, businessId },
        select: { id: true, variantId: true, lotItemId: true, scrapQty: true, unitCost: true, scrapScope: true },
      });
      if (order.scrapScope === "SELLABLE_UNITS" || order.scrapScope === "DEFECTIVE_UNITS") {
        await this.returnHeldUnits(tx, businessId, order, actor);
      }
      const cancelled = await tx.scrapOrder.update({
        where: { id: scrapOrderId },
        data: {
          status: "CANCELLED",
          cancelledBy: actor.userId,
          cancelledAt: new Date(),
          cancelledNote: note,
        },
        include: orderInclude,
      });
      return formatScrapOrder(cancelled);
    });
  }

  async getScrapStatistics(businessId: string, viewer?: ScrapActor | null) {
    // The KPI cards follow the same rule as the list: an employee only counts their own orders.
    const scope: Prisma.ScrapOrderWhereInput = { businessId };
    if (viewer && viewer.role !== "OWNER") {
      scope.OR = [{ createdBy: viewer.userId }, { secondCounterUserId: viewer.userId }];
    }
    const [byStatus, bySource, loss] = await Promise.all([
      prisma.scrapOrder.groupBy({ by: ["status"], where: scope, _count: { _all: true } }),
      prisma.scrapOrder.groupBy({ by: ["scrapSource"], where: scope, _count: { _all: true } }),
      prisma.scrapOrder.aggregate({
        where: { ...scope, status: "COMPLETED" },
        _sum: { totalLossValue: true },
      }),
    ]);

    const statusCount = (status: string) => byStatus.find((row) => row.status === status)?._count._all ?? 0;
    const sourceCount = (source: string) => bySource.find((row) => row.scrapSource === source)?._count._all ?? 0;

    return {
      pendingCount: statusCount("PENDING"),
      completedCount: statusCount("COMPLETED"),
      rejectedCount: statusCount("REJECTED"),
      cancelledCount: statusCount("CANCELLED"),
      // Only approved scrap counts as a loss.
      totalLossValue: Number(loss._sum.totalLossValue ?? 0),
      bySource: {
        DAMAGED_STOCK: sourceCount("DAMAGED_STOCK"),
        SELLABLE_STOCK: sourceCount("SELLABLE_STOCK"),
      },
    };
  }

  /**
   * Staff or owner, while the order is still PENDING. Records the parts of the disposal dossier
   * that the tax rules ask for: the cause of the loss, the amount recovered from an insurer or a
   * third party, and how and where the goods will be destroyed together with the council members.
   * The tax fields decide what may be written off: the provision that was already set aside and
   * the amount recovered from an insurer.
   * Every field is optional, so a dossier can be filled in over several steps.
   */
  async recordDisposalDossier(
    businessId: string,
    actor: ScrapActor,
    scrapOrderId: string,
    data: {
      causeCode?: unknown;
      causeDetail?: unknown;
      disposalDate?: unknown;
      disposalMethod?: unknown;
      witnessNames?: unknown;
    },
  ) {
    if (!actor.userId || !actor.role) {
      throw new HttpError(403, "Only a member of this business can do this.");
    }
    assertUuid(scrapOrderId, "Scrap order");

    const update: Prisma.ScrapOrderUpdateInput = {};

    if (data.causeCode !== undefined && data.causeCode !== null && data.causeCode !== "") {
      const causeCode = parseCauseCode(data.causeCode);
      update.causeCode = causeCode;
      // The reason follows the cause, so the two can never disagree.
      update.scrapReason = reasonFromCauseCode(causeCode);
      // Any cause may carry a note; damage causes require one.
      update.causeDetail = parseCauseDetail(data.causeDetail, causeCode);
    } else if (data.causeDetail !== undefined) {
      update.causeDetail = parseCauseDetail(data.causeDetail);
    }
    if (data.disposalMethod !== undefined && data.disposalMethod !== null && data.disposalMethod !== "") {
      update.disposalMethod = parseDisposalMethod(data.disposalMethod);
    }
    if (data.witnessNames !== undefined && data.witnessNames !== null && data.witnessNames !== "") {
      update.witnessNames = parseWitnessNames(data.witnessNames).join(", ");
    }
    if (data.disposalDate !== undefined && data.disposalDate !== null && data.disposalDate !== "") {
      update.disposalDate = parseDisposalDate(data.disposalDate);
    }

    if (Object.keys(update).length === 0) {
      throw new HttpError(400, "Send at least one dossier field to record.");
    }

    return prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "PENDING") {
        throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể được bổ sung hồ sơ.`);
      }

      const updated = await tx.scrapOrder.update({ where: { id: scrapOrderId }, data: update, include: orderInclude });
      return formatScrapOrder(updated);
    });
  }

  /**
   * The dossier as the tax rules ask for it: the six steps of the disposal procedure, the bảng kê
   * xuất nhập tồn built from the ledger, and the amounts that decide what may be deducted.
   */
  async generateDossierReport(businessId: string, scrapOrderId: string, finance = false) {
    assertUuid(scrapOrderId, "Scrap order");

    const order = await prisma.scrapOrder.findFirst({
      where: { id: scrapOrderId, businessId },
      include: {
        ...orderInclude,
        business: { select: { name: true, address: true, industryType: true, taxCode: true } },
      },
    });
    if (!order) {
      throw new HttpError(404, "Scrap order not found");
    }
    if (order.status !== "COMPLETED") {
      throw new HttpError(
        409,
        `Hồ sơ tiêu hủy chỉ được lập cho phiếu đã duyệt. Phiếu này đang ${scrapStatusLabel(order.status)}.`,
      );
    }

    // The bảng kê xuất nhập tồn: every movement of this lot item (or of this SKU when the product
    // has no lot) up to the day of the disposal.
    const ledger = await prisma.inventoryLedger.findMany({
      where: {
        businessId,
        variantId: order.variantId,
        ...(order.lotItemId ? { lotItemId: order.lotItemId } : { lotItemId: null }),
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        createdAt: true,
        transactionType: true,
        quantityChanged: true,
        unitCost: true,
        totalCostValue: true,
        referenceDocType: true,
        referenceDocId: true,
      },
    });

    const witnesses = (order.witnessNames ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);

    const totalLossValue = Number(order.totalLossValue ?? 0);

    return {
      scrapCode: order.scrapCode,
      businessName: order.business?.name ?? "",
      businessAddress: order.business?.address ?? null,
      step1_council: {
        leader: order.approvedByUser?.fullName ?? order.createdByUser?.fullName ?? "",
        accountant: witnesses[1] ?? null,
        supervisor: witnesses[2] ?? null,
        createdDate: order.createdAt ? order.createdAt.toISOString() : null,
      },
      step2_inspection: {
        productName: order.variant.template?.name ?? "",
        sku: order.variant.sku,
        lotNumber: order.lotItem?.lot.lotNumber ?? null,
        expiryDate: order.lotItem?.expirationDate ? order.lotItem.expirationDate.toISOString() : null,
        quantity: order.scrapQty,
        // F10: gia von chi Owner duoc xem.
        ...(finance ? { unitCost: Number(order.unitCost), totalValue: totalLossValue } : {}),
        // The condition of the goods, not the cause of the loss: the cause is stated once, in step 3.
        // An order that covers the broken units of a sellable lot is about faulty goods, whatever
        // the status of the lot itself is.
        condition: order.scrapScope === "DEFECTIVE_UNITS" ? "DEFECTIVE" : (order.lotItem?.status ?? "UNRECORDED"),
        createdDate: order.createdAt ? order.createdAt.toISOString() : null,
      },
      step3_decision: {
        causeCode: order.causeCode as ScrapCauseCode | null,
        causeDetail: order.causeDetail,
        disposalMethod: order.disposalMethod as AnyDisposalMethod | null,
        approvedBy: order.approvedByUser?.fullName ?? null,
        approvedDate: order.approvedAt ? order.approvedAt.toISOString() : null,
        witnesses,
      },
      step4_execution: {
        status: order.disposalMethod
          ? `Đã ghi nhận phương thức tiêu hủy: ${disposalMethodText(order.disposalMethod)}`
          : "Chưa ghi nhận",
      },
      step5_disposal: {
        actualDate: order.disposalDate ? order.disposalDate.toISOString() : null,
        confirmedBy: order.approvedByUser?.fullName ?? null,
      },
      step6_archive_bangke: {
        bangKeXuatNhapTon: ledger.map((entry) => ({
          date: entry.createdAt ? entry.createdAt.toISOString() : "",
          transactionType: entry.transactionType,
          quantity: entry.quantityChanged,
          ...(finance
            ? { unitCost: Number(entry.unitCost), totalValue: Number(entry.totalCostValue) }
            : {}),
          note: `${entry.referenceDocType}:${entry.referenceDocId}`,
        })),
      },
      tax_fields: {
        businessTaxCode: order.business?.taxCode ?? null,
        // F10: so lieu ton tai chinh chi Owner duoc xem.
        ...(finance ? { totalLossValue } : {}),
      },
    };
  }
}

import { randomUUID } from "node:crypto";

import { Prisma } from "@prisma/client";

import { HttpError } from "../../../shared/http/http-error";
import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import { deleteObjects, uploadObject } from "../../../shared/infrastructure/storage/supabase-storage";
import {
  DISPOSAL_METHODS,
  MIN_DISPOSAL_WITNESSES,
  SCRAP_CAUSE_CODES,
  TAX_LEGISLATION,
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
 * the good units of the lot stay on the shelf.
 */
type ScrapScope = "LOT_EXPIRED" | "DEFECTIVE_UNITS";

/** The causes that may cover the broken units of a lot that is still sellable. */
const PARTIAL_SCRAP_CAUSE_CODES: readonly ScrapCauseCode[] = ["QUALITY_FAIL", "DAMAGED_TRANSIT"];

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
  approvedByUser: userSelect,
  rejectedByUser: userSelect,
  cancelledByUser: userSelect,
} satisfies Prisma.ScrapOrderInclude;

const lotStatusService = new LotStatusService();
const imageService = new ScrapImageService();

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

/** How the goods are destroyed. Only the methods on the list may be picked. */
function parseDisposalMethod(value: unknown): DisposalMethod {
  const method = String(value ?? "");
  if (!(DISPOSAL_METHODS as readonly string[]).includes(method)) {
    throw new HttpError(400, `disposalMethod must be one of ${DISPOSAL_METHODS.join(", ")}.`);
  }
  return method as DisposalMethod;
}

/** Where the goods are destroyed. The location is what says where the disposal happened. */
function parseDisposalLocation(value: unknown): string {
  const location = String(value ?? "").trim();
  if (!location) {
    throw new HttpError(400, "disposalLocation is required.");
  }
  if (location.length > 255) {
    throw new HttpError(400, "disposalLocation must be 255 characters or fewer.");
  }
  return location;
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

/** The amount recovered from an insurer or a third party. It cannot be negative. */
function parseCompensatedAmount(value: unknown): Prisma.Decimal {
  const amount = new Prisma.Decimal(String(value ?? 0));
  if (amount.isNegative() || !amount.isFinite()) {
    throw new HttpError(400, "compensatedAmount must be zero or more.");
  }
  return amount;
}

/** The provision already set aside for the loss. It cannot be negative. */
function parseProvisionAmount(value: unknown): Prisma.Decimal {
  const amount = new Prisma.Decimal(String(value ?? 0));
  if (amount.isNegative() || !amount.isFinite()) {
    throw new HttpError(400, "provisionAmount must be zero or more.");
  }
  return amount;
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
      disposalMethod?: unknown;
      disposalLocation?: unknown;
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
    if (data.disposalLocation === undefined || data.disposalLocation === null || String(data.disposalLocation).trim() === "") {
      throw new HttpError(400, "Vui lòng nhập địa điểm tiêu hủy.");
    }
    const causeCode = parseCauseCode(data.causeCode);
    const scrapReason = reasonFromCauseCode(causeCode);
    const disposalMethod = parseDisposalMethod(data.disposalMethod);
    const disposalLocation = parseDisposalLocation(data.disposalLocation);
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
      throw new HttpError(409, "This SKU is locked for a stock audit. Finish the count before scrapping its stock.");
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
    // The broken units of the lot: the damaged bucket holds them, and the marker of the units
    // staff pulled off the shelf as defective keeps them visible when the count does not know them.
    const brokenQty = Math.min(stockQty, Math.max(balance.damagedQuantity, lotItem.quarantineDefectiveQty ?? 0));

    // Two flows: an expired lot is scrapped whole, a lot that is still sellable is scrapped only
    // for its broken units. The status is calculated from the expiry date rather than read from
    // the row, because a quarantined lot (a previous order was rejected) still has to be able to
    // get a fresh order.
    const expired = lotStatusService.calculateStatus(lotItem.expirationDate) === "UNUSABLE";
    let scrapScope: ScrapScope = "LOT_EXPIRED";
    let scrapQty = stockQty;

    if (!expired) {
      // Only the broken units of a sellable lot may be scrapped, and the cause has to say so.
      if (!PARTIAL_SCRAP_CAUSE_CODES.includes(causeCode)) {
        const days = lotStatusService.getDaysUntilExpiry(lotItem.expirationDate);
        throw new HttpError(
          409,
          `Chỉ hàng hết hạn mới được lập phiếu hủy toàn bộ lô. Lô này còn ${days} ngày sử dụng, ` +
            `nên chỉ có thể lập phiếu hủy hàng lỗi (nguyên nhân: ${PARTIAL_SCRAP_CAUSE_CODES.join(", ")}).`,
        );
      }
      const quantity = Number(data.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw new HttpError(400, "Số lượng hủy phải là số nguyên lớn hơn 0.");
      }
      if (brokenQty <= 0) {
        throw new HttpError(409, "Lô hàng này không có hàng lỗi để lập phiếu hủy.");
      }
      if (quantity > brokenQty) {
        throw new HttpError(409, `Lô hàng này chỉ có ${brokenQty} đơn vị hàng lỗi, nên không thể hủy ${quantity} đơn vị.`);
      }
      scrapScope = "DEFECTIVE_UNITS";
      scrapQty = quantity;
    }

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

    // The source says which pool the goods came from. A lot that still holds damaged goods is
    // recorded as damaged, the other lot is recorded as sellable stock. The broken units of a
    // lot that is still sellable always come from the broken pool.
    const scrapSource: ScrapSource =
      scrapScope === "DEFECTIVE_UNITS" || balance.damagedQuantity > 0 ? "DAMAGED_STOCK" : "SELLABLE_STOCK";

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
                scrapReason,
                causeCode,
                disposalMethod,
                disposalLocation,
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

            // The order and the quarantine are written in the same transaction: the goods never
            // sit on the shelf without a decision behind them, and the decision never exists
            // without the goods being off the shelf.
            if (scrapScope === "DEFECTIVE_UNITS") {
              // Only the broken units of the lot are scrapped, so the lot itself stays sellable:
              // it keeps its status and the good units stay on the shelf. The broken units are
              // counted as quarantined and as defective, so the lot shows what is off the shelf.
              const current = await tx.productLotItem.findUniqueOrThrow({
                where: { id: lotItemId },
                select: { quarantineQty: true, quarantineDefectiveQty: true },
              });
              const quarantined = Math.max(current.quarantineQty ?? 0, brokenQty);
              const defective = Math.max(current.quarantineDefectiveQty ?? 0, brokenQty);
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
  ) {
    const take = filters?.take || 20;
    const skip = filters?.skip || 0;

    const where: Prisma.ScrapOrderWhereInput = { businessId };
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
      orders: orders.map((order) => {
        const formatted = formatScrapOrder(order) as Record<string, unknown>;
        if (finance) return formatted;
        // F10: gia von va gia tri ton that chi Owner duoc xem.
        const masked = { ...formatted };
        delete masked.unitCost;
        delete masked.totalLossValue;
        delete masked.compensatedAmount;
        delete masked.provisionAmount;
        return masked;
      }),
      total,
    };
  }
  /** One order with its non-deleted photos as 5-minute signed links, so the Owner can review it. */
  async getScrapOrder(businessId: string, scrapOrderId: string, finance = false) {
    assertUuid(scrapOrderId, "Scrap order");
    const order = await prisma.scrapOrder.findFirst({
      where: { id: scrapOrderId, businessId },
      include: orderInclude,
    });
    if (!order) {
      throw new HttpError(404, "Scrap order not found");
    }
    const images: ScrapImageDto[] = await imageService.listImagesForOrder(businessId, scrapOrderId);
    const formatted = formatScrapOrder({ ...order, images }) as Record<string, unknown>;
    if (finance) return formatted;
    // F10: gia von va gia tri ton that chi Owner duoc xem.
    const masked = { ...formatted };
    delete masked.unitCost;
    delete masked.totalLossValue;
    delete masked.compensatedAmount;
    delete masked.provisionAmount;
    return masked;
  }

  /** Only the STAFF member who created the order, and only while it is PENDING. */
  async updateScrapOrder(
    businessId: string,
    actor: ScrapActor,
    scrapOrderId: string,
    data: { scrapQty?: unknown; causeCode?: unknown },
  ) {
    assertStaff(actor);
    assertUuid(scrapOrderId, "Scrap order");

    // The quantity is fixed when the order is written and cannot be changed afterward: an expired
    // lot is always scrapped whole, and a partial order covers the broken units it names.
    if (data.scrapQty !== undefined && data.scrapQty !== null) {
      throw new HttpError(400, "Số lượng hủy không còn sửa được: số lượng được ghi khi lập phiếu.");
    }

    const update: Prisma.ScrapOrderUpdateInput = {};
    if (data.causeCode !== undefined) {
      const causeCode = parseCauseCode(data.causeCode);
      update.causeCode = causeCode;
      // The reason follows the cause, so the two can never disagree.
      update.scrapReason = reasonFromCauseCode(causeCode);
    }
    if (Object.keys(update).length === 0) {
      throw new HttpError(400, "Gửi causeCode để cập nhật phiếu hủy.");
    }

    return prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.created_by !== actor.userId) {
        throw new HttpError(403, "Only the staff member who created this scrap order can change it.");
      }
      if (locked.status !== "PENDING") {
        throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể được sửa.`);
      }

      const updated = await tx.scrapOrder.update({ where: { id: scrapOrderId }, data: update, include: orderInclude });
      return formatScrapOrder(updated);
    });
  }

  /** Only the creating STAFF member, only while PENDING. Removes the order, its photo rows and the stored files. */
  async deleteScrapOrder(businessId: string, actor: ScrapActor, scrapOrderId: string): Promise<void> {
    assertStaff(actor);
    assertUuid(scrapOrderId, "Scrap order");

    const paths = await prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.created_by !== actor.userId) {
        throw new HttpError(403, "Only the staff member who created this scrap order can delete it.");
      }
      if (locked.status !== "PENDING") {
        throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể bị xoá.`);
      }

      // Includes soft-deleted photos: once the order is gone nothing refers to their files.
      const images = await tx.scrapOrderImage.findMany({
        where: { businessId, scrapOrderId },
        select: { storagePath: true },
      });
      await tx.scrapOrder.delete({ where: { id: scrapOrderId } });
      return images.map((image) => image.storagePath);
    });

    // After commit and best effort: a storage hiccup must not undo the delete.
    await deleteObjects(paths);
  }

  /**
   * Owner only. Atomic: checks the photos the Owner saw, reduces stock, writes the ledger row and
   * completes the order. The order row stays locked, so photos cannot change during the approval.
   */
  async approveScrapOrder(
    businessId: string,
    actor: ScrapActor,
    scrapOrderId: string,
    body: { reviewedImageIds?: unknown },
  ) {
    assertOwner(actor);
    assertUuid(scrapOrderId, "Scrap order");

    if (!Array.isArray(body.reviewedImageIds) || body.reviewedImageIds.some((id) => typeof id !== "string")) {
      throw new HttpError(400, "reviewedImageIds must be a list of the photo ids you reviewed.");
    }
    const reviewed = new Set(body.reviewedImageIds as string[]);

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
      // An order that covers the broken units of a lot leaves the lot sellable, so the lot is not
      // quarantined. Every other order takes the whole lot, which is quarantined when it is raised.
      if (order.scrapScope !== "DEFECTIVE_UNITS" && lotItem.status !== "QUARANTINED") {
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

      const { balance } = await this.availableFor(tx, businessId, order.variantId, order.lotItemId);

      // The order covers the whole stock of the lot item, so the write-off may span both pools:
      // the damaged goods go first, the rest comes off the sellable stock. Each decrement is
      // conditional: if the stock changed meanwhile it matches no row and the approval stops.
      const damagedPart = Math.min(balance.damagedQuantity, order.scrapQty);
      const sellablePart = order.scrapQty - damagedPart;
      if (damagedPart > 0) {
        const reduced = await tx.inventoryBalance.updateMany({
          where: { id: balance.id, damagedQuantity: { gte: damagedPart } },
          data: { damagedQuantity: { decrement: damagedPart }, updatedAt: new Date() },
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

      // balanceAfter follows the other ledger writers: the variant's total on hand across lots.
      const variantTotal = await tx.inventoryBalance.aggregate({
        where: { businessId, variantId: order.variantId },
        _sum: { quantityOnHand: true },
      });
      const totalCost = new Prisma.Decimal(order.unitCost).mul(order.scrapQty);
      await tx.inventoryLedger.create({
        data: {
          businessId,
          variantId: order.variantId,
          lotItemId: order.lotItemId,
          transactionType: "SCRAP_DISPOSAL",
          quantityChanged: -order.scrapQty,
          balanceAfter: variantTotal._sum.quantityOnHand ?? 0,
          unitCost: order.unitCost,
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
          _sum: { quantityOnHand: true, damagedQuantity: true },
        });
        const lotRemaining = (lotStock._sum.quantityOnHand ?? 0) + (lotStock._sum.damagedQuantity ?? 0);

        if (lotRemaining === 0) {
          await tx.productLotItem.update({ where: { id: lotItem.id }, data: { status: "SCRAPPED" } });
          lotScrapped = true;
        } else if (order.scrapScope === "DEFECTIVE_UNITS") {
          // Only the broken units went: the lot keeps its status, so the good units of the lot
          // stay sellable, and the quarantine counts lose the units that were scrapped.
          const quarantineLeft = Math.max(0, (lotItem.quarantineQty ?? 0) - order.scrapQty);
          const defectiveLeft = Math.max(0, (lotItem.quarantineDefectiveQty ?? 0) - order.scrapQty);
              await tx.productLotItem.update({
                where: { id: lotItem.id },
                data: {
                  quarantineQty: quarantineLeft > 0 ? quarantineLeft : null,
                  quarantineDefectiveQty: defectiveLeft > 0 ? defectiveLeft : null,
                },
              });
        } else {
          const quarantineLeft = (lotItem.quarantineQty ?? order.scrapQty) - order.scrapQty;
          if (quarantineLeft > 0) {
            // A scrap order takes the defective units first: they are the ones that can only be destroyed.
            const defectiveLeft = Math.min(quarantineLeft, Math.max(0, (lotItem.quarantineDefectiveQty ?? 0) - order.scrapQty));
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

      // The disposal council is the approver (who leads it) and the staff member who wrote the
      // minutes. Both names are needed, because the dossier asks for at least two council members.
      const councilUsers = await tx.user.findMany({
        where: { id: { in: [actor.userId, order.createdBy] } },
        select: { id: true, fullName: true },
      });
      const approverName = councilUsers.find((member) => member.id === actor.userId)?.fullName.trim() ?? "";
      const creatorName = councilUsers.find((member) => member.id === order.createdBy)?.fullName.trim() ?? "";
      // The approver leads the council, so their name comes first.
      const councilNames = [approverName, creatorName].filter(Boolean);
      if (councilNames.length < MIN_DISPOSAL_WITNESSES) {
        throw new HttpError(409, "Không tìm đủ thành viên hội đồng tiêu hủy để lập biên bản.");
      }

      const completed = await tx.scrapOrder.update({
        where: { id: scrapOrderId },
        data: {
          status: "COMPLETED",
          approvedBy: actor.userId,
          approvedAt: new Date(),
          // In this database total_loss_value is a plain column (not generated), so the loss is stored here.
          totalLossValue: totalCost,
          witnessNames: councilNames.join(", "),
        },
        include: orderInclude,
      });

      return {
        scrapOrder: formatScrapOrder(completed),
        inventoryReduced: order.scrapQty,
        lossAmount: Number(totalCost),
        lotScrapped,
        ledgerCreated: true,
      };
    });

    return result;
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
    if (note && note.length > 500) {
      throw new HttpError(400, "note must be 500 characters or fewer.");
    }

    return prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "PENDING") {
        throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể bị từ chối.`);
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
    if (note && note.length > 500) {
      throw new HttpError(400, "note must be 500 characters or fewer.");
    }

    return prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "PENDING") {
        throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể bị huỷ.`);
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

  async getScrapStatistics(businessId: string) {
    const [byStatus, bySource, loss] = await Promise.all([
      prisma.scrapOrder.groupBy({ by: ["status"], where: { businessId }, _count: { _all: true } }),
      prisma.scrapOrder.groupBy({ by: ["scrapSource"], where: { businessId }, _count: { _all: true } }),
      prisma.scrapOrder.aggregate({
        where: { businessId, status: "COMPLETED" },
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
      compensatedAmount?: unknown;
      disposalDate?: unknown;
      disposalMethod?: unknown;
      disposalLocation?: unknown;
      witnessNames?: unknown;
      provisionAmount?: unknown;
    },
  ) {
    if (!actor.userId || !actor.role) {
      throw new HttpError(403, "Only a member of this business can do this.");
    }
    assertUuid(scrapOrderId, "Scrap order");

    const update: Prisma.ScrapOrderUpdateInput = {};
    let compensated: Prisma.Decimal | null = null;

    if (data.causeCode !== undefined && data.causeCode !== null && data.causeCode !== "") {
      const causeCode = parseCauseCode(data.causeCode);
      update.causeCode = causeCode;
      // The reason follows the cause, so the two can never disagree.
      update.scrapReason = reasonFromCauseCode(causeCode);
    }
    if (data.disposalMethod !== undefined && data.disposalMethod !== null && data.disposalMethod !== "") {
      update.disposalMethod = parseDisposalMethod(data.disposalMethod);
    }
    if (data.disposalLocation !== undefined && data.disposalLocation !== null) {
      const location = String(data.disposalLocation).trim();
      if (location.length > 255) {
        throw new HttpError(400, "disposalLocation must be 255 characters or fewer.");
      }
      update.disposalLocation = location || null;
    }
    if (data.witnessNames !== undefined && data.witnessNames !== null && data.witnessNames !== "") {
      update.witnessNames = parseWitnessNames(data.witnessNames).join(", ");
    }
    if (data.compensatedAmount !== undefined && data.compensatedAmount !== null) {
      compensated = parseCompensatedAmount(data.compensatedAmount);
      update.compensatedAmount = compensated;
    }
    if (data.disposalDate !== undefined && data.disposalDate !== null && data.disposalDate !== "") {
      update.disposalDate = parseDisposalDate(data.disposalDate);
    }
    if (data.provisionAmount !== undefined && data.provisionAmount !== null && data.provisionAmount !== "") {
      update.provisionAmount = parseProvisionAmount(data.provisionAmount);
    }

    if (Object.keys(update).length === 0) {
      throw new HttpError(400, "Send at least one dossier field to record.");
    }

    return prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "PENDING") {
        throw new HttpError(409, `Phiếu hủy đang ${scrapStatusLabel(locked.status)} không thể được bổ sung hồ sơ.`);
      }

      // The recovered amount can never be larger than the loss it comes from.
      const order = await tx.scrapOrder.findFirstOrThrow({
        where: { id: scrapOrderId, businessId },
        select: { scrapQty: true, unitCost: true },
      });
      const loss = new Prisma.Decimal(order.unitCost).mul(order.scrapQty);
      const current = compensated ?? (await this.currentCompensatedAmount(tx, businessId, scrapOrderId));
      if (current.gt(loss)) {
        throw new HttpError(400, "compensatedAmount cannot be more than the loss it comes from.");
      }

      const updated = await tx.scrapOrder.update({ where: { id: scrapOrderId }, data: update, include: orderInclude });
      return formatScrapOrder(updated);
    });
  }

  /**
   * Owner only, on an approved order. Records the day the goods were physically destroyed, which
   * completes the disposal minutes (bước 5). The quantity was already written off when the order
   * was approved, so this only writes an audit row in the ledger.
   */
  async confirmPhysicalDisposal(
    businessId: string,
    actor: ScrapActor,
    scrapOrderId: string,
    body: { disposalDate?: unknown },
  ) {
    assertOwner(actor);
    assertUuid(scrapOrderId, "Scrap order");

    const disposalDate = body.disposalDate === undefined || body.disposalDate === null || body.disposalDate === ""
      ? new Date()
      : parseDisposalDate(body.disposalDate);

    return prisma.$transaction(async (tx) => {
      const locked = await lockScrapOrder(tx, businessId, scrapOrderId);
      if (locked.status !== "COMPLETED") {
        throw new HttpError(
          409,
          `Phiếu hủy đang ${scrapStatusLabel(locked.status)} chưa được duyệt nên chưa thể xác nhận tiêu hủy.`,
        );
      }

      const order = await tx.scrapOrder.findFirstOrThrow({ where: { id: scrapOrderId, businessId } });
      if (order.disposalDate) {
        throw new HttpError(409, "This scrap order was already confirmed as disposed of.");
      }

      // The write-off row the approval created, so the audit trail points back at it.
      const disposalEntry = await tx.inventoryLedger.findFirst({
        where: { businessId, referenceDocType: "SCRAP_ORDER", referenceDocId: scrapOrderId },
        orderBy: { createdAt: "asc" },
        select: { id: true, balanceAfter: true },
      });

      const variantTotal = await tx.inventoryBalance.aggregate({
        where: { businessId, variantId: order.variantId },
        _sum: { quantityOnHand: true },
      });

      await tx.inventoryLedger.create({
        data: {
          businessId,
          variantId: order.variantId,
          lotItemId: order.lotItemId,
          transactionType: "SCRAP_PHYSICALLY_DISPOSED",
          // The stock was already written off, so this row moves no quantity.
          quantityChanged: 0,
          balanceAfter: variantTotal._sum.quantityOnHand ?? 0,
          unitCost: order.unitCost,
          totalCostValue: new Prisma.Decimal(0),
          referenceDocType: "SCRAP_ORDER",
          referenceDocId: scrapOrderId,
          createdBy: actor.userId,
        },
      });

      const updated = await tx.scrapOrder.update({
        where: { id: scrapOrderId },
        data: { disposalDate },
        include: orderInclude,
      });

      return {
        scrapOrder: formatScrapOrder(updated),
        disposalDate,
        disposalLedgerId: disposalEntry?.id ?? null,
      };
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
    const compensatedAmount = Number(order.compensatedAmount ?? 0);
    const provisionAmount = Number(order.provisionAmount ?? 0);

    // Nghị định 320/2025/NĐ-CP Điều 9 khoản 2 điểm i7: the loss that was compensated cannot be
    // deducted, and the provision that was already deducted before cannot be deducted again. The
    // rule works with amounts, not with percentages, so nothing is scaled here.
    const deductibleLoss = Math.max(
      0,
      totalLossValue - compensatedAmount - provisionAmount,
    );

    return {
      scrapCode: order.scrapCode,
      businessName: order.business?.name ?? "",
      businessAddress: order.business?.address ?? null,
      step1_council: {
        leader: order.approvedByUser?.fullName ?? order.createdByUser?.fullName ?? "",
        accountant: witnesses[1] ?? null,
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
        disposalMethod: order.disposalMethod as AnyDisposalMethod | null,
        disposalLocation: order.disposalLocation,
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
        ...(finance
          ? {
              totalLossValue,
              compensatedAmount,
              provisionAmount,
              deductibleLoss,
            }
          : {}),
        taxLegislation: TAX_LEGISLATION,
      },
    };
  }

  private async currentCompensatedAmount(
    db: Prisma.TransactionClient,
    businessId: string,
    scrapOrderId: string,
  ): Promise<Prisma.Decimal> {
    const order = await db.scrapOrder.findFirst({ where: { id: scrapOrderId, businessId }, select: { compensatedAmount: true } });
    return order?.compensatedAmount ?? new Prisma.Decimal(0);
  }
}

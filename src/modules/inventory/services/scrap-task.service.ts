import { HttpError } from "../../../shared/http/http-error";
import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import { assertOwner, assertUuid, type ScrapActor } from "./scrap-access";

/**
 * F08: the Owner hands a lot over to one employee, who then files the scrap order.
 *
 * The evidence photos have to come from the person who stands in front of the goods, so the
 * Owner never files the order himself. Handing the lot over is how he puts the work on a desk
 * without touching the goods.
 *
 * The task is optional: a lot nobody was given can still be scrapped by any employee, exactly
 * as before. Only a lot that was given is reserved for the employee it was given to.
 */
export class ScrapTaskService {
  /**
   * The Owner puts a lot on an employee's desk.
   *
   * Any lot that still holds goods can be given over, whatever its expiry date: the owner may
   * want a healthy lot taken off the shelf too. A lot with nothing left has nothing to scrap.
   * A lot that already has an order waiting for review is left alone, because that order is
   * the decision in progress.
   */
  async assignScrapTask(
    businessId: string,
    actor: ScrapActor,
    data: { lotItemId?: unknown; assignedToUserId?: unknown },
  ) {
    assertOwner(actor);
    const lotItemId = assertUuid(data.lotItemId, "Lot item");

    const assignedToUserId = typeof data.assignedToUserId === "string" ? data.assignedToUserId.trim() : "";
    if (!assignedToUserId) {
      throw new HttpError(400, "Chưa chọn nhân viên được giao lập phiếu hủy.");
    }

    const lotItem = await prisma.productLotItem.findFirst({
      where: { id: lotItemId, businessId },
      select: { id: true, variantId: true, status: true, variant: { select: { isLockedForAudit: true } } },
    });
    if (!lotItem) {
      throw new HttpError(404, "Lot item not found");
    }
    if (lotItem.status === "SCRAPPED") {
      throw new HttpError(409, "Lô hàng này đã được hủy.");
    }
    if (lotItem.variant?.isLockedForAudit) {
      throw new HttpError(409, "Không thể giao việc hủy hàng vì lô này còn trong kiểm kê");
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
      throw new HttpError(409, "Không thể giao việc hủy hàng vì lô này còn trong kiểm kê");
    }
    // The lot must still hold goods: a lot with nothing left has nothing to scrap.
    const balance = await prisma.inventoryBalance.findFirst({
      where: { businessId, variantId: lotItem.variantId, lotItemId },
      select: { quantityOnHand: true, damagedQuantity: true },
    });
    const stockQty = (balance?.quantityOnHand ?? 0) + (balance?.damagedQuantity ?? 0);
    if (stockQty <= 0) {
      throw new HttpError(409, "Lô hàng này không còn tồn kho để giao việc hủy.");
    }

    // A waiting order is the decision in progress: handing the lot over now would put two
    // orders on the same goods.
    const pendingOrder = await prisma.scrapOrder.findFirst({
      where: { businessId, lotItemId, status: "PENDING" },
      select: { scrapCode: true },
    });
    if (pendingOrder) {
      throw new HttpError(
        409,
        `Lô hàng này đã có phiếu hủy ${pendingOrder.scrapCode} đang chờ duyệt. ` +
          `Hãy chờ chủ cửa hàng xử lý phiếu đó trước khi giao việc.`,
      );
    }

    await this.assertAssigneeIsStaff(businessId, assignedToUserId);

    await prisma.productLotItem.update({
      where: { id: lotItemId },
      data: {
        scrapAssignedToUserId: assignedToUserId,
        scrapAssignedBy: actor.userId,
        scrapAssignedAt: new Date(),
      },
    });

    return this.getTask(businessId, lotItemId);
  }

  /** The Owner takes the task back, so any employee may file the order again. */
  async unassignScrapTask(businessId: string, actor: ScrapActor, lotItemId: unknown) {
    assertOwner(actor);
    const id = assertUuid(lotItemId, "Lot item");

    const lotItem = await prisma.productLotItem.findFirst({
      where: { id, businessId },
      select: { id: true },
    });
    if (!lotItem) {
      throw new HttpError(404, "Lot item not found");
    }

    await prisma.productLotItem.update({
      where: { id },
      data: { scrapAssignedToUserId: null, scrapAssignedBy: null, scrapAssignedAt: null },
    });

    return this.getTask(businessId, id);
  }

  /** The task of a lot, or null when nobody was given the lot. */
  private async getTask(businessId: string, lotItemId: string) {
    const lotItem = await prisma.productLotItem.findFirst({
      where: { id: lotItemId, businessId },
      select: {
        scrapAssignedToUserId: true,
        scrapAssignedAt: true,
        scrapAssignedToUser: { select: { id: true, fullName: true } },
      },
    });
    if (!lotItem?.scrapAssignedToUserId) {
      return null;
    }
    return {
      assignedToUserId: lotItem.scrapAssignedToUserId,
      assignedToUserName: lotItem.scrapAssignedToUser?.fullName ?? "",
      assignedAt: lotItem.scrapAssignedAt?.toISOString() ?? null,
    };
  }

  /**
   * The task goes to an employee, never to another owner: the shop has one owner, and the
   * owner settles the order himself, so he cannot be the one who files it.
   */
  private async assertAssigneeIsStaff(businessId: string, userId: string) {
    const membership = await prisma.businessMembership.findFirst({
      where: { businessId, userId, status: "ACTIVE" },
      select: { role: { select: { code: true } } },
    });
    if (!membership) {
      throw new HttpError(400, "Người được giao không phải nhân viên đang hoạt động của cửa hàng.");
    }
    if (membership.role.code === "OWNER") {
      throw new HttpError(400, "Chủ cửa hàng duyệt phiếu, nên không giao việc lập phiếu cho chủ cửa hàng.");
    }
  }
}

export const scrapTaskService = new ScrapTaskService();

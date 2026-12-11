import type { Prisma } from "@prisma/client";

import { HttpError } from "../../../shared/http/http-error";

/** The signed-in user as the services see them: users.id plus the business role code. */
export type ScrapActor = { userId: string; role: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertStaff(actor: ScrapActor): void {
  if (!actor.userId || !actor.role || actor.role === "OWNER") {
    throw new HttpError(403, "Only staff members can do this.");
  }
}

export function assertOwner(actor: ScrapActor): void {
  if (!actor.userId || actor.role !== "OWNER") {
    throw new HttpError(403, "Only the business owner can do this.");
  }
}

/**
 * The employee the Owner handed the lot over to. A lot nobody was given can be scrapped by any
 * employee, as before; a lot that was given is reserved for the employee it was given to, so
 * the photos of the order always come from the person who was sent to the goods.
 */
export function assertScrapTaskHolder(actor: ScrapActor, assignedToUserId: string | null): void {
  if (assignedToUserId && assignedToUserId !== actor.userId) {
    throw new HttpError(403, "Lô hàng này đã được giao cho nhân viên khác lập phiếu hủy.");
  }
}

/** Rejects malformed ids early so they become a 4xx instead of a database cast error. */
export function assertUuid(value: unknown, label: string, status = 404): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new HttpError(status, `${label} not found`);
  }
  return value;
}

export type LockedScrapOrder = { id: string; status: string; created_by: string; second_counter_user_id: string | null; second_counter_status: string };

type VariantLockReader = Pick<Prisma.TransactionClient, "productVariant">;

/** Vietnamese label for a scrap order status, so the raw code never reaches the user. */
export function scrapStatusLabel(status: string): string {
  switch (status) {
    case "PENDING":
      return "chờ duyệt";
    case "COMPLETED":
      return "đã duyệt";
    case "REJECTED":
      return "bị từ chối";
    case "CANCELLED":
      return "đã hủy bỏ";
    default:
      return status;
  }
}

/** Vietnamese label for a lot item status, so the raw code never reaches the user. */
export function lotStatusLabel(status: string): string {
  switch (status) {
    case "HEALTHY":
      return "bình thường";
    case "WARNING":
      return "sắp hết hạn";
    case "UNUSABLE":
      return "đã hết hạn";
    case "QUARANTINED":
      return "đang cách ly";
    case "SCRAPPED":
      return "đã hủy hàng";
    default:
      return status;
  }
}

/**
 * A SKU that is being counted must not have its stock or its sale-ability changed underneath the
 * count. Sales refuse a locked SKU for the same reason.
 */
export async function assertVariantNotLockedForAudit(
  db: VariantLockReader,
  businessId: string,
  variantId: string,
): Promise<void> {
  const variant = await db.productVariant.findFirst({
    where: { id: variantId, businessId },
    select: { isLockedForAudit: true },
  });
  if (variant?.isLockedForAudit) {
    throw new HttpError(409, "This SKU is locked for a stock audit. Finish the count before moving its stock.");
  }
}

/**
 * Locks the scrap order row until the transaction ends. Uploads, deletes, approve and reject all
 * take this lock first, so an approval can never run while photos are being added or removed.
 */
export async function lockScrapOrder(
  tx: Prisma.TransactionClient,
  businessId: string,
  scrapOrderId: string,
): Promise<LockedScrapOrder> {
  const rows = await tx.$queryRaw<LockedScrapOrder[]>`
    SELECT id, status, created_by, second_counter_user_id, second_counter_status
    FROM scrap_orders
    WHERE id = ${scrapOrderId}::uuid AND business_id = ${businessId}::uuid
    FOR UPDATE
  `;
  if (!rows[0]) {
    throw new HttpError(404, "Scrap order not found");
  }
  return rows[0];
}

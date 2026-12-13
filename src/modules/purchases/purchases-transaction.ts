import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { setTimeout as retryDelay } from "node:timers/promises";
import { isTransactionConflict } from "../../shared/infrastructure/database/transaction-conflict";

// Retry the whole operation so stock, payments and debt always commit together.
export async function atomic<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });
    } catch (error) {
      if (!isTransactionConflict(error)) throw error;
      if (attempt >= 2) throw new HttpError(409, "Dữ liệu đang được cập nhật đồng thời. Vui lòng thử lại.");
      // Retry the rolled-back transaction, with a short stagger so competing requests can finish.
      await retryDelay(80 * (2 ** attempt) + Math.floor(Math.random() * 40));
    }
  }
}

export async function actor(tx: Prisma.TransactionClient, authUserId: string) {
  const user = await tx.user.findUnique({ where: { authUserId } });
  if (user?.status !== "ACTIVE") throw new HttpError(403, "Active user required.");
  return user.id;
}

// Read the persisted membership: client role fields and development headers are not approval authority.
export async function isPurchaseOwner(tx: Prisma.TransactionClient, businessId: string, userId: string) {
  return Boolean(await tx.businessMembership.findFirst({
    where: { businessId, userId, status: "ACTIVE", role: { code: "OWNER" }, business: { status: "ACTIVE" } },
    select: { id: true },
  }));
}

export async function requirePurchaseOwner(tx: Prisma.TransactionClient, businessId: string, userId: string) {
  if (!await isPurchaseOwner(tx, businessId, userId)) throw new HttpError(403, "Chỉ chủ cửa hàng được duyệt đơn, điều chỉnh tiền hàng hoặc xác nhận khoản chi NCC.");
}

export async function ownerActor(tx: Prisma.TransactionClient, businessId: string, authUserId: string) {
  const userId = await actor(tx, authUserId);
  await requirePurchaseOwner(tx, businessId, userId);
  return userId;
}

export async function supplierInBusiness(tx: Prisma.TransactionClient, businessId: string, id: string) {
  const supplier = await tx.supplier.findFirst({ where: { id, businessId } });
  if (!supplier) throw new HttpError(404, "Supplier not found in this business.");
  return supplier;
}

export async function changeDebt(tx: Prisma.TransactionClient, businessId: string, supplierId: string, delta: Prisma.Decimal) {
  const supplier = await supplierInBusiness(tx, businessId, supplierId);
  const debtAmount = new Prisma.Decimal(supplier.debtAmount ?? 0).plus(delta);
  if (debtAmount.abs().gte("1000000000000")) throw new HttpError(400, "Supplier debt exceeds database precision.");
  await tx.supplier.update({ where: { id: supplier.id }, data: { debtAmount } });
}

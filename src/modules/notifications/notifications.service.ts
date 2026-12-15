import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";

export type NotificationScope = { businessId: string; userId: string; permissions: string[]; checkBankSetup?: boolean };
export type Notification = {
  id: string;
  type: "LOT_EXPIRY" | "SCRAP_PENDING" | "AUDIT_ASSIGNED" | "SCRAP_ASSIGNED" | "SCRAP_RESULT" | "BANK_SETUP_REQUIRED" | "PAYMENT_RECONCILIATION";
  title: string;
  message: string;
  href: string;
  occurredAt: string;
};

// An alert remains in the inbox while its underlying task/risk is active.
// Reading never changes the source document's approval/workflow state.
export async function activeNotifications(scope: NotificationScope, now = new Date()): Promise<Notification[]> {
  const { businessId, userId, permissions } = scope;
  const can = (code: string) => permissions.includes(code);
  const today = new Date(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now) + "T00:00:00Z");
  const cutoff = new Date(today.getTime() + 60 * 86400000);
  // A settled order is an event, not a standing task, so its notice only stays in the inbox for a
  // while instead of every order ever approved showing up again.
  const resultCutoff = new Date(now.getTime() - 30 * 86400000);
  const [lots, scraps, tasks, scrapTasks, secondCounterOrders, scrapResults] = await Promise.all([
    can("inventory.read") && can("inventory.lot.read") ? prisma.productLotItem.findMany({
      where: { businessId, status: { in: ["HEALTHY", "WARNING", "UNUSABLE"] },
        expirationDate: { lte: cutoff }, inventoryBalances: { some: { businessId, quantityOnHand: { gt: 0 } } } },
      include: { lot: { select: { lotNumber: true } }, variant: { select: { sku: true, template: { select: { name: true } } } } },
    }) : [],
    can("inventory.read") && can("inventory.lot.read") && can("inventory.scrap.approve") ? prisma.scrapOrder.findMany({
      where: { businessId, status: "PENDING" },
      select: { id: true, scrapCode: true, scrapQty: true, createdAt: true },
    }) : [],
    can("inventory.read") && can("inventory.audit.count") ? prisma.stockAuditItem.findMany({
      where: { assignedToUserId: userId, itemStatus: "IN_PROGRESS", audit: { businessId, status: "IN_PROGRESS" } },
      select: { id: true, auditId: true, rejectedAt: true, audit: { select: { countStartAt: true } }, variant: { select: { sku: true } } },
    }) : [],
    // F08: the Owner handed this employee a lot, so the lot waits for their scrap order.
    can("inventory.read") && can("inventory.lot.read") ? prisma.productLotItem.findMany({
      where: { businessId, scrapAssignedToUserId: userId },
      select: {
        id: true,
        scrapAssignedAt: true,
        lot: { select: { lotNumber: true } },
        variant: { select: { sku: true, template: { select: { name: true } } } },
      },
    }) : [],
    // F08: the second counter was handed an order, so it waits for their answer.
    can("inventory.read") && can("inventory.lot.read") ? prisma.scrapOrder.findMany({
      where: { businessId, secondCounterUserId: userId, secondCounterStatus: "PENDING", status: "PENDING" },
      select: { id: true, scrapCode: true, scrapQty: true, createdAt: true },
    }) : [],
    // F08: the order this member raised or counted was approved, rejected or cancelled, so they
    // learn the outcome. Only the members on the order hear it, not the whole shop.
    can("inventory.read") ? prisma.scrapOrder.findMany({
      where: {
        businessId,
        OR: [{ createdBy: userId }, { secondCounterUserId: userId }],
        AND: [{ OR: [
          { status: "COMPLETED", approvedAt: { gte: resultCutoff } },
          { status: "REJECTED", rejectedAt: { gte: resultCutoff } },
          { status: "CANCELLED", cancelledAt: { gte: resultCutoff } },
        ] }],
      },
      select: { id: true, scrapCode: true, status: true, approvedAt: true, rejectedAt: true, cancelledAt: true },
    }) : [],
  ]);
  const notifications: Notification[] = [];
  if (scope.checkBankSetup) {
    // Persisted OWNER membership, independent of assignable permissions or client role headers.
    const owner = await prisma.businessMembership.findFirst({
      where: { businessId, userId, status: "ACTIVE", business: { status: "ACTIVE" }, role: { code: "OWNER" } }, select: { id: true },
    });
    if (owner) {
      const settings = await prisma.businessPaymentSettings.findUnique({ where: { businessId } });
      if ((!settings?.bankBin || !settings?.payosConnectionId) && settings?.setupRequestedAt) notifications.push({
        id: `bank-setup:${businessId}:${settings.setupRequestedAt.toISOString()}`,
        type: "BANK_SETUP_REQUIRED", title: settings?.bankBin ? "Cần kết nối thanh toán tự động" : "Cần thêm ngân hàng nhận tiền",
        message: "Thu ngân cần thanh toán chuyển khoản. Vui lòng thiết lập ngân hàng và kết nối PayOS riêng của cửa hàng để tự xác nhận tiền vào.",
        href: "/app/business/payments", occurredAt: settings.setupRequestedAt.toISOString(),
      });
      const payments = await prisma.order.findMany({ where: { businessId, status: "DRAFT", paymentAttentionAt: { not: null } }, select: { id: true, orderCode: true, paymentAttentionAt: true } });
      for (const order of payments) notifications.push({ id: `payment-reconcile:${order.id}`, type: "PAYMENT_RECONCILIATION", title: "Đã nhận tiền, đơn cần xử lý", message: `${order.orderCode}: tiền đã được xác minh nhưng chưa hoàn tất đơn. Kiểm tra ca bán, tồn kho và khuyến mãi; không yêu cầu khách chuyển lại.`, href: `/sales/${order.id}`, occurredAt: order.paymentAttentionAt!.toISOString() });
    }
  }
  for (const lot of lots) {
    const days = Math.round((lot.expirationDate.getTime() - today.getTime()) / 86400000);
    const stage = days < 0 ? "expired" : days <= 7 ? "unusable" : "warning";
    notifications.push({
      id: `lot:${lot.id}:${lot.expirationDate.toISOString().slice(0, 10)}:${stage}`,
      type: "LOT_EXPIRY",
      title: days < 0 ? "Lô hàng đã hết hạn" : days <= 7 ? "Lô hàng cần xử lý ngay" : "Lô hàng sắp hết hạn",
      message: `${lot.variant.template?.name ?? lot.variant.sku} (${lot.variant.sku}), lô ${lot.lot.lotNumber}: ${days < 0 ? `đã hết hạn ${-days} ngày` : `còn ${days} ngày đến hạn`}.`,
      href: "/inventory/lots",
      occurredAt: new Date(lot.expirationDate.getTime() - (stage === "warning" ? 60 : stage === "unusable" ? 7 : -1) * 86400000).toISOString(),
    });
  }
  for (const scrap of scraps) notifications.push({
    id: `scrap:${scrap.id}`, type: "SCRAP_PENDING", title: "Phiếu hủy chờ duyệt",
    message: `${scrap.scrapCode}: ${scrap.scrapQty} đơn vị đang chờ bạn xem xét.`,
    href: `/inventory/scrap/${scrap.id}`, occurredAt: (scrap.createdAt ?? new Date(0)).toISOString(),
  });
  for (const task of tasks) {
    const occurredAt = task.rejectedAt ?? task.audit.countStartAt;
    // Thiếu mốc thời gian nghĩa là dữ liệu kiểm kê hỏng: báo lỗi ngay thay vì âm thầm
    // xếp thông báo xuống cuối danh sách bằng mốc 1970.
    if (!occurredAt) throw new Error(`In-progress stock audit task ${task.id} has no count start time.`);
    notifications.push({
      id: `audit:${task.id}:${task.rejectedAt?.toISOString() ?? "assigned"}`, type: "AUDIT_ASSIGNED",
      title: task.rejectedAt ? "Mục kiểm kê cần đếm lại" : "Bạn có mục kiểm kê được giao",
      message: `Sản phẩm ${task.variant.sku} đang chờ bạn kiểm đếm.`,
      href: `/inventory/audit/${task.auditId}/items/${task.id}`,
      occurredAt: occurredAt.toISOString(),
    });
  }
  for (const task of scrapTasks) notifications.push({
    id: `scrap-task:${task.id}`, type: "SCRAP_ASSIGNED", title: "Bạn có lô hàng cần lập phiếu hủy",
    message: `${task.variant.template?.name ?? task.variant.sku} (${task.variant.sku}), lô ${task.lot.lotNumber} đang chờ bạn lập phiếu hủy.`,
    href: "/inventory/lots",
    occurredAt: (task.scrapAssignedAt ?? new Date(0)).toISOString(),
  });
  for (const order of secondCounterOrders) notifications.push({
    id: `scrap-second-counter:${order.id}`, type: "SCRAP_ASSIGNED",
    title: "Bạn được giao kiểm kê thứ hai",
    message: `${order.scrapCode}: bạn được giao việc kiểm kê thứ hai, đang chờ bạn nhận việc hoặc từ chối.`,
    href: `/inventory/scrap/${order.id}`,
    occurredAt: (order.createdAt ?? new Date(0)).toISOString(),
  });
  for (const order of scrapResults) {
    const at = order.approvedAt ?? order.rejectedAt ?? order.cancelledAt;
    if (!at) continue;
    const [title, message] = order.status === "COMPLETED"
      ? ["Phiếu hủy đã được duyệt", `${order.scrapCode}: phiếu hủy đã được chủ cửa hàng duyệt.`]
      : order.status === "REJECTED"
        ? ["Phiếu hủy bị từ chối", `${order.scrapCode}: phiếu hủy đã bị từ chối. Mở phiếu để xem lý do.`]
        : ["Phiếu hủy đã bị hủy", `${order.scrapCode}: phiếu hủy đã bị chủ cửa hàng hủy.`];
    notifications.push({
      id: `scrap-result:${order.id}:${order.status}`, type: "SCRAP_RESULT", title, message,
      href: `/inventory/scrap/${order.id}`, occurredAt: at.toISOString(),
    });
  }
  return notifications.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id));
}

export async function listNotifications(scope: NotificationScope, page = 1) {
  const active = await activeNotifications(scope);
  const reads = await prisma.notificationRead.findMany({
    where: { businessId: scope.businessId, userId: scope.userId },
    select: { notificationId: true, readAt: true },
  });
  const readMap = new Map(reads.map(read => [read.notificationId, read.readAt.toISOString()]));
  // Keep unread tasks first so the dropdown always offers actionable unseen items.
  active.sort((a, b) => Number(readMap.has(a.id)) - Number(readMap.has(b.id)));
  return {
    items: active.slice((page - 1) * 20, page * 20).map(item => ({ ...item, readAt: readMap.get(item.id) ?? null })),
    total: active.length, unreadCount: active.filter(item => !readMap.has(item.id)).length, page, pageSize: 20,
  };
}

export async function markNotificationsRead(scope: NotificationScope, ids: unknown) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || ids.some(id => typeof id !== "string" || id.length > 200)) {
    throw new HttpError(400, "Danh sách thông báo không hợp lệ (tối đa 100 mục).");
  }
  const active = new Set((await activeNotifications(scope)).map(item => item.id));
  if (ids.some(id => !active.has(id))) throw new HttpError(404, "Thông báo không tồn tại hoặc bạn không có quyền truy cập.");
  await prisma.notificationRead.createMany({
    data: [...new Set(ids as string[])].map(notificationId => ({ businessId: scope.businessId, userId: scope.userId, notificationId })),
    skipDuplicates: true,
  });
}

import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";

export type NotificationScope = { businessId: string; userId: string; permissions: string[]; checkBankSetup?: boolean };
export type Notification = {
  id: string;
  type: "LOT_EXPIRY" | "SCRAP_PENDING" | "AUDIT_ASSIGNED" | "SCRAP_ASSIGNED" | "SCRAP_PROGRESS" | "SCRAP_RESULT" | "BANK_SETUP_REQUIRED" | "PAYMENT_RECONCILIATION";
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
  /** Midnight of the calendar day a date falls on, in the shop's timezone, as a UTC timestamp. */
  const dayKey = (date: Date) => Date.parse(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(date) + "T00:00:00Z");
  const cutoff = new Date(today.getTime() + 60 * 86400000);
  // A settled order is an event, not a standing task, so its notice only stays in the inbox for a
  // while instead of every order ever approved showing up again.
  const resultCutoff = new Date(now.getTime() - 30 * 86400000);
  const [lots, ownerScrapOrders, tasks, scrapTasks, secondCounterOrders, creatorProgressOrders, scrapResults] = await Promise.all([
    can("inventory.read") && can("inventory.lot.read") ? prisma.productLotItem.findMany({
      where: { businessId, status: { in: ["HEALTHY", "WARNING", "UNUSABLE"] },
        expirationDate: { lte: cutoff }, inventoryBalances: { some: { businessId, quantityOnHand: { gt: 0 } } },
        // A lot already in a scrap flow is handled: the scrap notice covers it, so the expiry
        // notice would only ask twice for the same lot.
        scrapOrders: { none: { status: "PENDING" } } },
      include: { lot: { select: { lotNumber: true } }, variant: { select: { sku: true, template: { select: { name: true } } } } },
    }) : [],
    can("inventory.read") && can("inventory.lot.read") && can("inventory.scrap.approve") ? prisma.scrapOrder.findMany({
      where: { businessId, status: "PENDING" },
      select: {
        id: true, scrapCode: true, createdAt: true,
        secondCounterUserId: true, secondCounterStatus: true, secondCounterNote: true,
        lotItem: { select: { id: true, lot: { select: { lotNumber: true } } } },
        counts: { select: { counterUserId: true, submittedAt: true } },
      },
    }) : [],
    can("inventory.read") && can("inventory.audit.count") ? prisma.stockAuditItem.findMany({
      where: {
        OR: [{ assignedToUserId: userId }, { secondCounterUserId: userId }],
        itemStatus: "IN_PROGRESS", audit: { businessId, status: "IN_PROGRESS" },
      },
      select: {
        id: true, auditId: true, rejectedAt: true, assignedToUserId: true, secondCounterUserId: true, lotNumber: true,
        audit: { select: { countStartAt: true } },
        assignedToUser: { select: { fullName: true } },
        secondCounterUser: { select: { fullName: true } },
        variant: { select: { sku: true } },
      },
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
    // F08: the second counter was handed an order. The task stays until they have sent their own
    // count: while the order is PENDING they either still have to accept it, or accepted and still
    // have to count it.
    can("inventory.read") && can("inventory.lot.read") && can("inventory.scrap.create") ? prisma.scrapOrder.findMany({
      where: {
        businessId, secondCounterUserId: userId, status: "PENDING",
        counts: { none: { counterUserId: userId, submittedAt: { not: null } } },
      },
      select: {
        id: true, scrapCode: true, createdAt: true, secondCounterStatus: true,
        secondCounterUserId: true,
        lotItem: { select: { id: true, lot: { select: { lotNumber: true } } } },
        counts: { select: { counterUserId: true, submittedAt: true } },
      },
    }) : [],
    // F08: the order this member raised moves on once the second counter accepted or sent their
    // number. The notice says only that, never the other counter's number.
    can("inventory.read") && can("inventory.lot.read") ? prisma.scrapOrder.findMany({
      where: { businessId, createdBy: userId, status: "PENDING", secondCounterUserId: { not: null } },
      select: {
        id: true, scrapCode: true, createdAt: true, secondCounterStatus: true,
        secondCounterUserId: true,
        lotItem: { select: { id: true, lot: { select: { lotNumber: true } } } },
        counts: { select: { counterUserId: true, submittedAt: true } },
      },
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
      select: { id: true, scrapCode: true, status: true, approvedAt: true, rejectedAt: true, cancelledAt: true, lotItemId: true, lotItem: { select: { id: true } } },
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
    // Date-only math in the shop's timezone: the expiry is a day, not an instant, so a lot that
    // expired hours ago is "expired", never "0 days left".
    const days = Math.round((dayKey(lot.expirationDate) - dayKey(today)) / 86400000);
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
  for (const scrap of ownerScrapOrders) {
    const lotNumber = scrap.lotItem?.lot.lotNumber;
    const lotText = lotNumber ? `, lô ${lotNumber}` : "";
    const submittedCount = scrap.counts.filter(count => count.submittedAt).length;
    // The time of the event the notice reports: the second counter's number is the latest one,
    // so the notice sorts by what just happened and not by when the order was raised.
    const lastSubmittedAt = scrap.counts.reduce<Date | null>(
      (latest, count) => count.submittedAt && (!latest || count.submittedAt > latest) ? count.submittedAt : latest,
      null,
    );
    // The second counter declined: the order keeps the note and is waiting for someone else.
    if (!scrap.secondCounterUserId && scrap.secondCounterStatus === "PENDING" && scrap.secondCounterNote) {
      notifications.push({
        id: `scrap-needs-reassignment:${scrap.id}`, type: "SCRAP_PENDING", title: "Phiếu hủy cần giao lại người đếm thứ hai",
        message: `${scrap.scrapCode}${lotText}: người đếm thứ hai đã từ chối (${scrap.secondCounterNote}). Cần giao lại người đếm thứ hai hoặc tự duyệt.`,
        href: scrap.lotItem?.id ? `/inventory/lots?focus=${scrap.lotItem.id}` : `/inventory/scrap/${scrap.id}`, occurredAt: (scrap.createdAt ?? new Date(0)).toISOString(),
      });
      continue;
    }
    const readyToApprove = scrap.secondCounterUserId && scrap.secondCounterStatus === "ACCEPTED" && submittedCount > 0;
    const state = !scrap.secondCounterUserId
      ? "đang chờ giao người đếm thứ hai"
      : scrap.secondCounterStatus !== "ACCEPTED"
        ? "đang chờ người đếm thứ hai nhận việc"
        : submittedCount === 0
          ? "đang chờ số đếm của người đếm thứ hai"
          : "đã đủ hai số đếm, sẵn sàng duyệt";
    notifications.push({
      id: `scrap:${scrap.id}:${readyToApprove ? "ready" : "pending"}`,
      type: "SCRAP_PENDING",
      title: readyToApprove ? "Phiếu hủy sẵn sàng duyệt" : "Phiếu hủy chờ duyệt",
      message: `${scrap.scrapCode}${lotText}: ${state}.`,
      href: scrap.lotItem?.id ? `/inventory/lots?focus=${scrap.lotItem.id}` : `/inventory/scrap/${scrap.id}`, occurredAt: (lastSubmittedAt ?? scrap.createdAt ?? new Date(0)).toISOString(),
    });
  }
  for (const task of tasks) {
    const occurredAt = task.rejectedAt ?? task.audit.countStartAt;
    // A row without a timestamp is broken data. Skip it instead of failing the whole inbox: one
    // bad row must not hide every other notice of the member.
    if (!occurredAt) {
      console.warn(`In-progress stock audit task ${task.id} has no count start time; skipping its notice.`);
      continue;
    }
    // Mỗi dòng có thể có hai người đếm: mỗi người chỉ thấy vai trò của mình và tên người kia,
    // không bao giờ thấy số đếm của người kia.
    const viewerIsFirst = task.assignedToUserId === userId;
    const viewerRole = viewerIsFirst ? "Người đếm 1" : "Người đếm 2";
    const otherName = viewerIsFirst ? task.secondCounterUser?.fullName : task.assignedToUser?.fullName;
    const otherRole = viewerIsFirst ? "người đếm 2" : "người đếm 1";
    const lot = `lô ${task.lotNumber ?? "chưa xác định"}`;
    notifications.push({
      // The pair of counters is part of the identity: the row has no assignment timestamp, so a
      // different pair is the only reassignment that can be told apart from the old notice.
      id: `audit:${task.id}:${task.rejectedAt?.toISOString() ?? `assigned:${task.assignedToUserId}:${task.secondCounterUserId ?? "none"}`}`, type: "AUDIT_ASSIGNED",
      title: task.rejectedAt ? "Mục kiểm kê cần đếm lại" : "Bạn có mục kiểm kê được giao",
      message: `Sản phẩm ${task.variant.sku}, ${lot} đang chờ bạn kiểm đếm với vai trò ${viewerRole}${otherName ? `, cùng ${otherRole} ${otherName}` : ""}.`,
      href: `/inventory/audit/${task.auditId}`,
      occurredAt: occurredAt.toISOString(),
    });
  }
  for (const task of scrapTasks) notifications.push({
    id: `scrap-task:${task.id}`, type: "SCRAP_ASSIGNED", title: "Bạn có lô hàng cần lập phiếu hủy",
    message: `${task.variant.template?.name ?? task.variant.sku} (${task.variant.sku}), lô ${task.lot.lotNumber} đang chờ bạn lập phiếu hủy.`,
    href: `/inventory/lots?focus=${task.id}`,
    occurredAt: (task.scrapAssignedAt ?? new Date(0)).toISOString(),
  });
  for (const order of secondCounterOrders) {
    const lot = order.lotItem?.lot.lotNumber;
    const needsAccept = order.secondCounterStatus !== "ACCEPTED";
    // The second counter's own count is the newest thing that happened on the order.
    const ownCount = order.counts.find(count => count.counterUserId === userId && count.submittedAt);
    notifications.push({
      id: `scrap-second-counter:${order.id}:${needsAccept ? "accept" : "count"}:${order.secondCounterUserId}`, type: "SCRAP_ASSIGNED",
      title: needsAccept ? "Bạn được giao kiểm kê thứ hai" : "Bạn cần đếm lần hai",
      message: `${order.scrapCode}${lot ? `, lô ${lot}` : ""}: ${needsAccept
        ? "bạn được giao việc kiểm kê thứ hai, đang chờ bạn nhận việc hoặc từ chối."
        : "bạn đã nhận việc, đang chờ bạn gửi số đếm thứ hai kèm ảnh."}`,
      href: order.lotItem?.id ? `/inventory/lots?focus=${order.lotItem.id}` : `/inventory/scrap/${order.id}`,
      occurredAt: (ownCount?.submittedAt ?? order.createdAt ?? new Date(0)).toISOString(),
    });
  }
  for (const order of creatorProgressOrders) {
    const submittedCount = order.counts.filter(count => count.submittedAt).length;
    const accepted = order.secondCounterStatus === "ACCEPTED";
    if (!accepted && submittedCount === 0) continue;
    const lot = order.lotItem?.lot.lotNumber;
    const lastSubmittedAt = order.counts.reduce<Date | null>(
      (latest, count) => count.submittedAt && (!latest || count.submittedAt > latest) ? count.submittedAt : latest,
      null,
    );
    notifications.push({
      id: `scrap-progress:${order.id}:${submittedCount > 0 ? "counted" : "accepted"}:${order.secondCounterUserId}`, type: "SCRAP_PROGRESS",
      title: submittedCount > 0 ? "Phiếu hủy đã có số đếm thứ hai" : "Người đếm thứ hai đã nhận việc",
      message: `${order.scrapCode}${lot ? `, lô ${lot}` : ""}: ${submittedCount > 0
        ? "người đếm thứ hai đã gửi số đếm, phiếu đang chờ chủ cửa hàng duyệt."
        : "người đếm thứ hai đã nhận việc và đang đếm."}`,
      href: order.lotItem?.id ? `/inventory/lots?focus=${order.lotItem.id}` : `/inventory/scrap/${order.id}`,
      occurredAt: (lastSubmittedAt ?? order.createdAt ?? new Date(0)).toISOString(),
    });
  }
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
      href: order.lotItem?.id ? `/inventory/lots?focus=${order.lotItem.id}` : `/inventory/scrap/${order.id}`, occurredAt: at.toISOString(),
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

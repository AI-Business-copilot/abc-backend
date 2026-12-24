import { HttpError } from "../../shared/http/http-error";
import { object } from "./purchases.input";
import { requiredText, orderEvent } from "./purchase-evidence";
import { uuid } from "./purchases.query";
import { atomic, ownerActor } from "./purchases-transaction";
import { lockSupplier } from "./supplier-debt";
import { parseReceiptLimit, receivingProgress } from "./purchase-receiving-policy";

export class PurchasesReceivingService {
  async extend(businessId: string, authUserId: string, orderId: string, value: unknown) {
    const id = uuid(orderId, "orderId");
    const body = object(value);
    if (Object.keys(body).some(key => !["maxReceipts", "expectedMaxReceipts", "expectedReceiptCount", "reason"].includes(key))) {
      throw new HttpError(400, "Thông tin cho phép nhận thêm đợt không hợp lệ.");
    }
    const maxReceipts = parseReceiptLimit(body.maxReceipts);
    const expectedMaxReceipts = parseReceiptLimit(body.expectedMaxReceipts);
    const expectedReceiptCount = body.expectedReceiptCount;
    if (typeof expectedReceiptCount !== "number" || !Number.isSafeInteger(expectedReceiptCount) || expectedReceiptCount < 0) {
      throw new HttpError(400, "Số đợt đã nhận để đối chiếu không hợp lệ.");
    }
    const reason = requiredText(body.reason, "lý do cho nhận thêm đợt", 1000);
    return atomic(async tx => {
      const userId = await ownerActor(tx, businessId, authUserId);
      const order = await tx.purchaseOrder.findFirst({ where: { id, businessId }, include: {
        purchaseOrderItems: true, purchaseReceipts: { select: { status: true } },
      } });
      if (!order) throw new HttpError(404, "Không tìm thấy đơn mua trong cửa hàng.");
      await lockSupplier(tx, businessId, order.supplierId);
      if (!["ORDERED", "PARTIALLY_RECEIVED"].includes(order.status)) throw new HttpError(409, "Chỉ cho nhận thêm đợt khi đơn còn mở và chưa nhận đủ hàng.");
      const current = receivingProgress(order);
      if (!current.receiving.remainingQty) throw new HttpError(409, "Đơn đã nhận đủ hàng, không cần thêm đợt nhận.");
      if (current.maxReceipts !== expectedMaxReceipts || current.receiving.receiptCount !== expectedReceiptCount) {
        throw new HttpError(409, "Kế hoạch hoặc số đợt đã nhận đã thay đổi. Tải lại đơn trước khi cho phép nhận thêm.");
      }
      if (current.maxReceipts == null) throw new HttpError(409, "Đơn đang không giới hạn số đợt nhận hàng.");
      if (maxReceipts != null && (maxReceipts <= current.maxReceipts || maxReceipts <= current.receiving.receiptCount)) {
        throw new HttpError(400, "Số đợt nhận mới phải lớn hơn giới hạn cũ và số đợt đã nhận.");
      }
      const lifecycleHistory = await orderEvent(tx, order.lifecycleHistory, userId, "RECEIVING_LIMIT_EXTENDED", {
        previousMaxReceipts: String(current.maxReceipts), maxReceipts: maxReceipts == null ? null : String(maxReceipts),
        receiptCount: String(current.receiving.receiptCount), reason,
      });
      await tx.purchaseOrder.update({ where: { id }, data: { lifecycleHistory } });
      return { id, ...receivingProgress({ ...order, lifecycleHistory }) };
    });
  }
}

export const purchasesReceivingService = new PurchasesReceivingService();

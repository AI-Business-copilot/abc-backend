import { Router } from "express";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { requirePermission } from "../../shared/auth/require-permission.middleware";
import { uuid } from "../purchases/purchases.query";
import { HttpError } from "../../shared/http/http-error";

export const inventoryCostRouter = Router();
inventoryCostRouter.get("/costs/:variantId", requirePermission("finance.read"), async (req, res, next) => {
  try {
    const businessId = String(res.locals.businessId);
    const variantId = uuid(String(req.params.variantId), "variantId");
    const offset = Math.max(0, Math.min(100000, Math.trunc(Number(req.query.offset) || 0)));
    const result = await prisma.$transaction(async tx => {
      const variant = await tx.productVariant.findFirst({ where: { id: variantId, businessId }, select: { id: true, sku: true, costPrice: true, basePrice: true } });
      if (!variant) throw new HttpError(404, "Không tìm thấy SKU.");
      const total = await tx.inventoryBalance.aggregate({ where: { businessId, variantId }, _sum: { quantityOnHand: true, damagedQuantity: true, heldQuantity: true } });
      const quantity = (total._sum.quantityOnHand ?? 0) + (total._sum.damagedQuantity ?? 0) + (total._sum.heldQuantity ?? 0);
      const [events, count] = await Promise.all([
        tx.inventoryCostEvent.findMany({ where: { businessId, variantId }, orderBy: { sequence: "desc" }, take: 30, skip: offset }),
        tx.inventoryCostEvent.count({ where: { businessId, variantId } }),
      ]);
      return { ...variant, quantity, value: variant.costPrice.mul(quantity).toFixed(2), balances: total._sum, events: events.map(event => ({ ...event, sequence: event.sequence.toString() })), count, offset,
        policy: "MOVING_AVERAGE", baselineNotice: "Lịch sử giá vốn bắt đầu từ khi áp dụng GA-07. Tồn và giá vốn cũ là số dư chuyển tiếp, chưa được tính lại hoặc xác nhận lại." };
    }, { isolationLevel: "RepeatableRead" });
    res.json(result);
  } catch (error) { next(error); }
});

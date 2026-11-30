import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";
import { money, quantity, requiredText } from "./purchases.input";

type Defaults = { purchaseUnit?: string | null; unitsPerPurchase?: number | null; supplyPrice?: Prisma.Decimal; purchasePrice?: Prisma.Decimal | null };

// supplyPrice always remains a base-unit price for inventory and forecasting.
export function supplierPricing(body: Record<string, unknown>, current?: Defaults | null) {
  const fields = ["purchaseUnit", "unitsPerPurchase", "purchasePrice"];
  const explicit = fields.some(key => Object.prototype.hasOwnProperty.call(body, key));
  if (explicit && fields.some(key => body[key] === undefined)) throw new HttpError(400, "Cần gửi đủ đơn vị mua, số sản phẩm mỗi đơn vị mua và giá mua; hoặc gửi cả ba null để mua lẻ.");
  if (explicit && fields.some(key => body[key] != null)) {
    const purchaseUnit = requiredText(body.purchaseUnit, "Đơn vị mua", 50);
    const unitsPerPurchase = quantity(body.unitsPerPurchase);
    const purchasePrice = money(body.purchasePrice, "Giá mỗi đơn vị mua");
    const supplyPrice = purchasePrice.div(unitsPerPurchase).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (body.supplyPrice !== undefined && !money(body.supplyPrice, "supplyPrice").equals(supplyPrice)) {
      throw new HttpError(400, "Giá mỗi sản phẩm không khớp giá và quy cách mua.");
    }
    return { supplyPrice, purchaseUnit, unitsPerPurchase, purchasePrice };
  }
  const supplyPrice = money(body.supplyPrice, "supplyPrice");
  // Older clients and files still submit a base-unit price. Preserve existing
  // packaging, updating its price too so the two prices cannot drift apart.
  if (!explicit && current?.purchaseUnit && current.unitsPerPurchase) {
    return { supplyPrice, purchaseUnit: current.purchaseUnit, unitsPerPurchase: current.unitsPerPurchase,
      purchasePrice: current.purchasePrice != null && current.supplyPrice?.equals(supplyPrice) ? current.purchasePrice
        : money(supplyPrice.mul(current.unitsPerPurchase).toFixed(2), "Giá mỗi đơn vị mua") };
  }
  return { supplyPrice, purchaseUnit: null, unitsPerPurchase: null, purchasePrice: null };
}

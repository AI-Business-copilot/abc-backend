import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";

const decimal = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value);
const amount = (value: Prisma.Decimal.Value) => decimal(value).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

/** Lock all SKUs before reading stock, always in the same order across workflows. */
export async function lockCostVariants(tx: Prisma.TransactionClient, businessId: string, ids: string[]) {
  for (const id of [...new Set(ids)].sort()) {
    await tx.$queryRaw`SELECT id FROM product_variants WHERE business_id = ${businessId}::uuid AND id = ${id}::uuid FOR UPDATE`;
  }
}

/** Currency is rounded once per movement. Twelve unit-cost decimals retain the cent remainder. */
export function calculateInventoryCost(quantityBefore: number, costBefore: Prisma.Decimal.Value, quantityChanged: number, valueChanged?: Prisma.Decimal.Value) {
  const quantityAfter = quantityBefore + quantityChanged;
  if (![quantityBefore, quantityChanged, quantityAfter].every(Number.isSafeInteger) || quantityBefore < 0 || quantityAfter < 0 || quantityAfter > 2_147_483_647) {
    throw new HttpError(409, "Số lượng định giá tồn kho không hợp lệ. Cần đối chiếu tồn trước khi tiếp tục.");
  }
  const startingCost = decimal(costBefore);
  if (!startingCost.isFinite() || startingCost.lt(0)) throw new HttpError(409, "Giá vốn hiện tại không hợp lệ. Cần đối chiếu dữ liệu trước khi tiếp tục.");
  const valueBefore = amount(startingCost.mul(quantityBefore));
  const delta = valueChanged !== undefined ? amount(valueChanged)
    : quantityChanged === -quantityBefore ? valueBefore.negated()
    : amount(decimal(costBefore).mul(quantityChanged));
  if (!delta.isFinite()) throw new HttpError(400, "Giá trị biến động kho không hợp lệ.");
  if (delta.abs().gte("1000000000000")) throw new HttpError(400, "Giá trị biến động kho vượt giới hạn hỗ trợ.");
  const valueAfter = valueBefore.plus(delta);
  if (valueAfter.lt(0) || (quantityAfter === 0 && !valueAfter.isZero())) {
    throw new HttpError(409, "Giá trị tồn kho không khớp số lượng. Cần đối chiếu chứng từ trước khi tiếp tục.");
  }
  const costAfter = quantityAfter ? valueAfter.div(quantityAfter).toDecimalPlaces(12, Prisma.Decimal.ROUND_HALF_UP) : decimal(0);
  if (costAfter.gte("10000000000")) throw new HttpError(400, "Giá vốn vượt giới hạn hỗ trợ.");
  const unitCost = quantityChanged ? delta.div(quantityChanged).toDecimalPlaces(12, Prisma.Decimal.ROUND_HALF_UP) : decimal(costBefore);
  return { quantityBefore, quantityChanged, quantityAfter, valueBefore, valueChanged: delta, valueAfter, costBefore: decimal(costBefore), costAfter, unitCost };
}

/** Call BEFORE changing an owned-stock bucket, inside the same transaction. Bucket transfers do not call this. */
export async function postInventoryCost(tx: Prisma.TransactionClient, input: {
  businessId: string; variantId: string; quantityChanged: number; valueChanged?: Prisma.Decimal.Value;
  referenceDocType: string; referenceDocId: string; createdBy?: string | null; reason?: string | null;
}) {
  await lockCostVariants(tx, input.businessId, [input.variantId]);
  const variant = await tx.productVariant.findFirst({ where: { businessId: input.businessId, id: input.variantId }, select: { id: true, costPrice: true } });
  if (!variant) throw new HttpError(404, "Không tìm thấy SKU để tính giá vốn.");
  const balances = await tx.inventoryBalance.aggregate({
    where: { businessId: input.businessId, variantId: input.variantId },
    _sum: { quantityOnHand: true, damagedQuantity: true, heldQuantity: true },
  });
  const owned = (balances._sum.quantityOnHand ?? 0) + (balances._sum.damagedQuantity ?? 0) + (balances._sum.heldQuantity ?? 0);
  const result = calculateInventoryCost(owned, variant.costPrice, input.quantityChanged, input.valueChanged);
  await tx.productVariant.update({ where: { id: variant.id }, data: { costPrice: result.costAfter, updatedAt: new Date() } });
  const { unitCost, ...snapshot } = result;
  await tx.inventoryCostEvent.create({ data: {
    businessId: input.businessId, variantId: input.variantId, ...snapshot,
    referenceDocType: input.referenceDocType, referenceDocId: input.referenceDocId,
    createdBy: input.createdBy ?? null, reason: input.reason ?? null,
  } });
  return result;
}

export async function assertOpeningStockAllowed(tx: Prisma.TransactionClient, businessId: string, variantId: string) {
  await lockCostVariants(tx, businessId, [variantId]);
  const movement = await tx.inventoryLedger.findFirst({ where: { businessId, variantId, transactionType: { not: "OPENING_STOCK" } }, select: { id: true } });
  if (movement) throw new HttpError(409, "SKU đã phát sinh nghiệp vụ. Hãy dùng kiểm kê/điều chỉnh tồn, không nạp lại tồn đầu.");
}

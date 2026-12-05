import type { Prisma } from "@prisma/client";

import { prisma } from "../../../shared/infrastructure/database/prisma.client";

/**
 * Sinh ma vach EAN-13 cho don vi cua bien the (vd tem in tren thung hang).
 *
 * Ma phai duy nhat trong mot cua hang tren ca ba bang co ma vach: bien the, lo hang va
 * don vi bien the. Ham nhan transaction de tranh cap trung khi tao nhieu dong trong cung
 * mot lan ghi.
 */
function calcEan13CheckDigit(d12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = Number.parseInt(d12[i], 10);
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  const mod = sum % 10;
  return (mod === 0 ? 0 : 10 - mod).toString();
}

function randomDigits(length: number): string {
  let value = "";
  for (let i = 0; i < length; i++) value += Math.floor(Math.random() * 10).toString();
  return value;
}

export async function generateUnitBarcode(
  businessId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<string> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const body = `200${randomDigits(9)}`;
    const barcode = `${body}${calcEan13CheckDigit(body)}`;

    const [variant, lotItem, variantUnit] = await Promise.all([
      db.productVariant.findFirst({ where: { businessId, barcode }, select: { id: true } }),
      db.productLotItem.findFirst({ where: { businessId, barcode }, select: { id: true } }),
      db.productVariantUnit.findFirst({ where: { businessId, barcode }, select: { id: true } }),
    ]);
    if (!variant && !lotItem && !variantUnit) return barcode;
  }

  return `UNIT${Date.now()}${randomDigits(3)}`;
}

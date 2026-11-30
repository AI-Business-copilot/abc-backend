import type { Prisma } from "@prisma/client";

import { prisma } from "../../../shared/infrastructure/database/prisma.client";

/**
 * Next code for a lot item label, like LI-2026-00001. Unique inside one business.
 *
 * The number sits next to the SCRAP-2026-00001 numbering the scrap orders already use, so the
 * two kinds of document in the shop are told apart by their prefix.
 *
 * The code is generated when the lot item is created and never changes afterwards: it is
 * printed on the label of the goods, so a printed label must keep pointing at the same row.
 *
 * The database client is a parameter, because the lot item is usually created inside a
 * transaction. The transaction must be the one used here: a lot item created earlier in the
 * same transaction is not visible from outside it, so the outside client would hand out the
 * same code twice and the unique index would refuse the second row.
 */
export async function generateLotItemBarcode(
  businessId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<string> {
  const prefix = `LI-${new Date().getFullYear()}`;
  const last = await db.productLotItem.findFirst({
    where: { businessId, barcode: { startsWith: prefix } },
    orderBy: { barcode: "desc" },
    select: { barcode: true },
  });
  const lastSequence = last ? parseInt(last.barcode!.split("-")[2], 10) || 0 : 0;
  return `${prefix}-${String(lastSequence + 1).padStart(5, "0")}`;
}

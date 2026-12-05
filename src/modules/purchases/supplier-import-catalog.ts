import type { Prisma } from "@prisma/client";

type CatalogLine = { variantId: string; supplierSku: string; name: string; price: string; purchaseUnit: string | null; unitsPerPurchase: number | null; purchasePrice: string | null };

// Retail prices always use one inventory unit, independently of purchase packaging.
export async function updateImportedSellingPrices(tx: Prisma.TransactionClient, businessId: string, lines: { variantId: string; price: string }[]) {
  if (!lines.length) return 0;
  const payload = JSON.stringify(lines);
  return tx.$executeRaw`
    UPDATE product_variants AS variant
    SET base_price = item.price, updated_at = CURRENT_TIMESTAMP
    FROM jsonb_to_recordset(${payload}::jsonb) AS item("variantId" uuid, price numeric(12, 2))
    WHERE variant.business_id = ${businessId}::uuid AND variant.id = item."variantId"
  `;
}

// One parameterized statement for the entire file. Only imported catalog fields
// change on conflict; purchasing rules, preferred supplier and notes stay intact.
export async function upsertImportedCatalog(tx: Prisma.TransactionClient, businessId: string, supplierId: string, lines: CatalogLine[]) {
  if (!lines.length) return;
  const payload = JSON.stringify(lines);
  await tx.$executeRaw`
    INSERT INTO supplier_products (
      business_id, supplier_id, variant_id, supplier_sku,
      supplier_product_name, supply_price, purchase_unit, units_per_purchase, purchase_price, is_active, price_updated_at, updated_at
    )
    SELECT ${businessId}::uuid, ${supplierId}::uuid, item."variantId",
      item."supplierSku", item.name, item.price, item."purchaseUnit", item."unitsPerPurchase", item."purchasePrice", true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    FROM jsonb_to_recordset(${payload}::jsonb) AS item(
      "variantId" uuid, "supplierSku" text, name text, price numeric(12, 2), "purchaseUnit" text, "unitsPerPurchase" integer, "purchasePrice" numeric(12, 2)
    )
    ORDER BY item."variantId"
    ON CONFLICT (business_id, supplier_id, variant_id) DO UPDATE SET
      supplier_sku = EXCLUDED.supplier_sku,
      supplier_product_name = EXCLUDED.supplier_product_name,
      supply_price = EXCLUDED.supply_price,
      purchase_unit = EXCLUDED.purchase_unit,
      units_per_purchase = EXCLUDED.units_per_purchase,
      purchase_price = EXCLUDED.purchase_price,
      is_active = EXCLUDED.is_active,
      price_updated_at = EXCLUDED.price_updated_at,
      updated_at = EXCLUDED.updated_at
  `;
}

-- F08: persist whether an order was created from the F07 audit-broken pool, so the
-- "Hàng hỏng từ kiểm kê" stock type survives Owner approval consuming damaged_from_audit.
ALTER TABLE "scrap_orders"
  ADD COLUMN IF NOT EXISTS "from_audit" BOOLEAN NOT NULL DEFAULT false;

-- Backfill already-approved orders whose creator count row took units from the audit pool.
UPDATE "scrap_orders" o
SET "from_audit" = true
WHERE o."scrap_scope" = 'DEFECTIVE_UNITS'
  AND o."scrap_source" = 'DAMAGED_STOCK'
  AND EXISTS (
    SELECT 1 FROM "scrap_order_counts" c
    WHERE c."order_id" = o."id"
      AND c."counter_user_id" = o."created_by"
      AND c."counted_damaged_qty" > 0
  );

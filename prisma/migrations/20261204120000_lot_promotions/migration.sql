BEGIN;

-- Promotions on a single lot: the discount reaches only the units sold from that lot.
CREATE UNIQUE INDEX "uq_product_lot_items_tenant_id" ON "product_lot_items"("business_id", "id");

ALTER TABLE "promotions" DROP CONSTRAINT "promotions_scope_check";
ALTER TABLE "promotions"
  ADD CONSTRAINT "promotions_scope_check" CHECK ("scope" IN ('STORE', 'CATEGORY', 'PRODUCT', 'LOT')),
  ADD CONSTRAINT "promotions_lot_scope_check" CHECK ("scope" <> 'LOT' OR ("min_order_amount" IS NULL AND "usage_limit" IS NULL));

ALTER TABLE "promotion_targets" ADD COLUMN "lot_item_id" UUID;
ALTER TABLE "promotion_targets" DROP CONSTRAINT "promotion_targets_type_target_check";
ALTER TABLE "promotion_targets"
  ADD CONSTRAINT "promotion_targets_type_target_check" CHECK (
    ("target_type" = 'CATEGORY' AND "category_id" IS NOT NULL AND "product_template_id" IS NULL AND "lot_item_id" IS NULL) OR
    ("target_type" = 'PRODUCT' AND "product_template_id" IS NOT NULL AND "category_id" IS NULL AND "lot_item_id" IS NULL) OR
    ("target_type" = 'LOT' AND "lot_item_id" IS NOT NULL AND "category_id" IS NULL AND "product_template_id" IS NULL)
  ),
  ADD CONSTRAINT "promotion_targets_business_id_lot_item_id_fkey"
    FOREIGN KEY ("business_id", "lot_item_id") REFERENCES "product_lot_items"("business_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION;
CREATE UNIQUE INDEX "uq_promotion_targets_lot"
  ON "promotion_targets"("promotion_id", "lot_item_id") WHERE "lot_item_id" IS NOT NULL;
CREATE INDEX "idx_promotion_targets_lot"
  ON "promotion_targets"("business_id", "lot_item_id") WHERE "lot_item_id" IS NOT NULL;

-- Which promotion gave a sold line its discount, so a lot promotion can be measured by what it sold.
ALTER TABLE "order_items"
  ADD COLUMN "promotion_id" UUID,
  ADD CONSTRAINT "order_items_promotion_id_fkey"
    FOREIGN KEY ("promotion_id") REFERENCES "promotions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
CREATE INDEX "idx_order_items_promotion" ON "order_items"("promotion_id") WHERE "promotion_id" IS NOT NULL;

COMMIT;

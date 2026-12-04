BEGIN;

-- Expiry thresholds of one product (SKU), in days before a lot expires. An empty column means the shop's default applies.
CREATE TABLE "sku_expiry_thresholds" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "variant_id" UUID NOT NULL,
  "plan_days" INTEGER,
  "discount_days" INTEGER,
  "clearance_days" INTEGER,
  "updated_by" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "sku_expiry_thresholds_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "sku_expiry_thresholds_plan_check" CHECK ("plan_days" IS NULL OR "plan_days" BETWEEN 30 AND 365),
  CONSTRAINT "sku_expiry_thresholds_discount_check" CHECK ("discount_days" IS NULL OR "discount_days" BETWEEN 15 AND 364),
  CONSTRAINT "sku_expiry_thresholds_clearance_check" CHECK ("clearance_days" IS NULL OR "clearance_days" BETWEEN 8 AND 120),
  CONSTRAINT "sku_expiry_thresholds_any_check" CHECK ("plan_days" IS NOT NULL OR "discount_days" IS NOT NULL OR "clearance_days" IS NOT NULL),
  CONSTRAINT "sku_expiry_thresholds_business_id_fkey"
    FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "sku_expiry_thresholds_variant_id_fkey"
    FOREIGN KEY ("variant_id") REFERENCES "product_variants"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX "uq_sku_expiry_thresholds_variant" ON "sku_expiry_thresholds"("business_id", "variant_id");
ALTER TABLE "sku_expiry_thresholds" ENABLE ROW LEVEL SECURITY;

COMMIT;

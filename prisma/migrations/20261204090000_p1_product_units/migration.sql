-- P1: don vi quy doi cua san pham va barcode theo don vi.
--
-- Mot san pham co mot don vi co so (factor = 1) va nhieu don vi lon hon quy doi ve no
-- (vd 1 thung = 100 tuýp). Gia ban va ma vach cua don vi lon khac nhau theo tung bien the,
-- nen chung nam o product_variant_units, khong nam o product_units.
--
-- Ton kho van luu theo don vi co so (product_variants.base_price va inventory_balances).
-- Khi ban/nhap theo don vi lon, so luong duoc nhan voi factor truoc khi ghi.
--
-- Idempotent de co the chay lai tren database da co mot phan.

CREATE TABLE IF NOT EXISTS "product_units" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "template_id" UUID NOT NULL,
  "name" VARCHAR(50) NOT NULL,
  "factor" INTEGER NOT NULL DEFAULT 1,
  "is_base" BOOLEAN NOT NULL DEFAULT false,
  "sale_price" DECIMAL(12, 2),
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) DEFAULT now(),

  CONSTRAINT "product_units_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "product_units_factor_check" CHECK ("factor" > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_product_unit_template_name"
  ON "product_units" ("template_id", "name");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_product_unit_tenant_id"
  ON "product_units" ("business_id", "id");
CREATE INDEX IF NOT EXISTS "idx_product_units_business_template"
  ON "product_units" ("business_id", "template_id");
-- Moi mau san pham chi co dung mot don vi co so.
CREATE UNIQUE INDEX IF NOT EXISTS "uq_product_unit_single_base"
  ON "product_units" ("template_id") WHERE "is_base" = true;

ALTER TABLE "product_units" DROP CONSTRAINT IF EXISTS "product_units_business_id_fkey";
ALTER TABLE "product_units"
  ADD CONSTRAINT "product_units_business_id_fkey"
  FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE "product_units" DROP CONSTRAINT IF EXISTS "product_units_template_id_fkey";
ALTER TABLE "product_units"
  ADD CONSTRAINT "product_units_template_id_fkey"
  FOREIGN KEY ("template_id") REFERENCES "product_templates"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

CREATE TABLE IF NOT EXISTS "product_variant_units" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "variant_id" UUID NOT NULL,
  "unit_id" UUID NOT NULL,
  "barcode" VARCHAR(100),
  "sale_price" DECIMAL(12, 2),
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) DEFAULT now(),

  CONSTRAINT "product_variant_units_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_product_variant_unit"
  ON "product_variant_units" ("variant_id", "unit_id");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_product_variant_unit_barcode"
  ON "product_variant_units" ("business_id", "barcode");
CREATE INDEX IF NOT EXISTS "idx_product_variant_units_business_variant"
  ON "product_variant_units" ("business_id", "variant_id");

ALTER TABLE "product_variant_units" DROP CONSTRAINT IF EXISTS "product_variant_units_business_id_fkey";
ALTER TABLE "product_variant_units"
  ADD CONSTRAINT "product_variant_units_business_id_fkey"
  FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE "product_variant_units" DROP CONSTRAINT IF EXISTS "product_variant_units_variant_id_fkey";
ALTER TABLE "product_variant_units"
  ADD CONSTRAINT "product_variant_units_variant_id_fkey"
  FOREIGN KEY ("variant_id") REFERENCES "product_variants"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "product_variant_units" DROP CONSTRAINT IF EXISTS "product_variant_units_unit_id_fkey";
ALTER TABLE "product_variant_units"
  ADD CONSTRAINT "product_variant_units_unit_id_fkey"
  FOREIGN KEY ("unit_id") REFERENCES "product_units"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- Backfill: moi mau san pham hien co duoc mot don vi co so lay tu unit_of_measure.
INSERT INTO "product_units" ("business_id", "template_id", "name", "factor", "is_base", "sort_order", "is_active")
SELECT t."business_id", t."id", COALESCE(NULLIF(TRIM(t."unit_of_measure"), ''), 'Cai'), 1, true, 0, true
FROM "product_templates" t
WHERE NOT EXISTS (
  SELECT 1 FROM "product_units" u
  WHERE u."template_id" = t."id" AND u."is_base" = true
);

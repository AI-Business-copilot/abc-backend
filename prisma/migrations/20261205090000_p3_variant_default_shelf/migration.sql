-- P3: o ke mac dinh theo SKU (bien the).
-- Khi nap ton / tao lo hang moi, neu lo chua duoc chon vi tri thi lay o ke nay.
-- Idempotent de co the chay lai tren database da co mot phan.

ALTER TABLE "product_variants"
  ADD COLUMN IF NOT EXISTS "default_shelf_cell_id" UUID;

CREATE INDEX IF NOT EXISTS "idx_product_variants_default_shelf"
  ON "product_variants" ("default_shelf_cell_id");

ALTER TABLE "product_variants"
  DROP CONSTRAINT IF EXISTS "product_variants_default_shelf_cell_id_fkey";

ALTER TABLE "product_variants"
  ADD CONSTRAINT "product_variants_default_shelf_cell_id_fkey"
  FOREIGN KEY ("default_shelf_cell_id") REFERENCES "inventory_shelf_cells"("id")
  ON DELETE SET NULL ON UPDATE NO ACTION;

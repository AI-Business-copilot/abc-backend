-- Keep filed history photos when live count rows are deleted on reject/recount.

ALTER TABLE "stock_audit_item_count_images"
  ALTER COLUMN "count_id" DROP NOT NULL;

ALTER TABLE "stock_audit_item_count_images" DROP CONSTRAINT IF EXISTS "stock_audit_item_count_images_count_id_fkey";
ALTER TABLE "stock_audit_item_count_images"
  ADD CONSTRAINT "stock_audit_item_count_images_count_id_fkey"
  FOREIGN KEY ("count_id") REFERENCES "stock_audit_item_counts"("id")
  ON DELETE SET NULL ON UPDATE NO ACTION;

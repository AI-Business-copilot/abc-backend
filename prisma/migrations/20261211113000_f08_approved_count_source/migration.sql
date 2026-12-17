-- F08: when the two counters disagree, the Owner picks one count as the quantity
-- actually written off. approved_qty records that number and count_source_chosen
-- records whose count it was, without overwriting either employee's original count
-- (scrap_qty and scrap_order_counts keep what each person submitted).
ALTER TABLE "scrap_orders"
  ADD COLUMN IF NOT EXISTS "approved_qty" INTEGER,
  ADD COLUMN IF NOT EXISTS "count_source_chosen" VARCHAR(20);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scrap_orders_count_source_chosen_check'
  ) THEN
    ALTER TABLE "scrap_orders"
      ADD CONSTRAINT "scrap_orders_count_source_chosen_check"
      CHECK ("count_source_chosen" IS NULL OR "count_source_chosen" IN ('CREATOR', 'SECOND_COUNTER'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scrap_orders_approved_qty_check'
  ) THEN
    ALTER TABLE "scrap_orders"
      ADD CONSTRAINT "scrap_orders_approved_qty_check"
      CHECK ("approved_qty" IS NULL OR "approved_qty" > 0);
  END IF;
END $$;

-- F08: two independent counters for scrap orders.
--
-- The creator's number stays in scrap_orders.scrap_qty. The second counter (assigned by the
-- Owner, or volunteered) writes their own number into scrap_order_counts, one row per
-- (order, counter), so neither counter ever sees the other's number. The order only carries
-- who the second counter is, whether they accepted, and their decline reason.
--
-- Additive only: no existing column is dropped or changed, so orders raised before this
-- migration keep behaving exactly as before (no second counter assigned).

ALTER TABLE "scrap_orders"
  ADD COLUMN IF NOT EXISTS "second_counter_user_id" UUID,
  ADD COLUMN IF NOT EXISTS "secondCounterStatus" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS "secondCounterNote" VARCHAR(500);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scrap_orders_second_counter_user_id_fkey'
  ) THEN
    ALTER TABLE "scrap_orders"
      ADD CONSTRAINT "scrap_orders_second_counter_user_id_fkey"
      FOREIGN KEY ("second_counter_user_id") REFERENCES "users"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scrap_orders_second_counter_status_check'
  ) THEN
    ALTER TABLE "scrap_orders"
      ADD CONSTRAINT "scrap_orders_second_counter_status_check"
      CHECK ("secondCounterStatus" IN ('PENDING', 'ACCEPTED', 'DECLINED'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "scrap_order_counts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "order_id" UUID NOT NULL,
  "counter_user_id" UUID NOT NULL,
  "counted_qty" INTEGER NOT NULL,
  "counted_damaged_qty" INTEGER NOT NULL DEFAULT 0,
  "note" VARCHAR(500),
  "submitted_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "pk_scrap_order_counts" PRIMARY KEY ("id"),
  CONSTRAINT "scrap_order_counts_counted_qty_check" CHECK ("counted_qty" >= 0),
  CONSTRAINT "scrap_order_counts_counted_damaged_qty_check" CHECK ("counted_damaged_qty" >= 0)
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scrap_order_counts_order_id_fkey'
  ) THEN
    ALTER TABLE "scrap_order_counts"
      ADD CONSTRAINT "scrap_order_counts_order_id_fkey"
      FOREIGN KEY ("order_id") REFERENCES "scrap_orders"("id")
      ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scrap_order_counts_counter_user_id_fkey'
  ) THEN
    ALTER TABLE "scrap_order_counts"
      ADD CONSTRAINT "scrap_order_counts_counter_user_id_fkey"
      FOREIGN KEY ("counter_user_id") REFERENCES "users"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "uq_scrap_order_counts_order_counter"
  ON "scrap_order_counts"("order_id", "counter_user_id");

CREATE INDEX IF NOT EXISTS "idx_scrap_order_counts_order"
  ON "scrap_order_counts"("order_id");

-- F08 two-counter fix: the first migration created the columns with quoted camelCase
-- names ("secondCounterStatus", "secondCounterNote") while the Prisma schema maps them
-- to snake_case (second_counter_status, second_counter_note). Rename so Prisma queries
-- match the database. Idempotent: only renames when the old name still exists.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'scrap_orders' AND column_name = 'secondCounterStatus'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'scrap_orders' AND column_name = 'second_counter_status'
  ) THEN
    ALTER TABLE "scrap_orders" RENAME COLUMN "secondCounterStatus" TO "second_counter_status";
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'scrap_orders' AND column_name = 'secondCounterNote'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'scrap_orders' AND column_name = 'second_counter_note'
  ) THEN
    ALTER TABLE "scrap_orders" RENAME COLUMN "secondCounterNote" TO "second_counter_note";
  END IF;
END $$;

-- Safety net: add the snake_case columns if neither name exists (fresh DBs get them
-- from the previous migration, but keep this migration self-sufficient).
ALTER TABLE "scrap_orders"
  ADD COLUMN IF NOT EXISTS "second_counter_status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS "second_counter_note" VARCHAR(500);

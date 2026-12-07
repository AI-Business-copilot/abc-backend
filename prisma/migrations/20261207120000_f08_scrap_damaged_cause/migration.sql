-- The cause of the loss gets a single "Hư hỏng" code, and the orders raised before it keep
-- reading through the legacy code.
-- The enum value is added inside a DO block: a value cannot be added inside a transaction that
-- already used the enum, so the block keeps the migration re-runnable.
DO $$ BEGIN
  ALTER TYPE "stock_transaction_type" ADD VALUE IF NOT EXISTS 'SCRAP_HELD';
EXCEPTION WHEN others THEN NULL;
END $$;

-- The old code is folded into the new one. The old CHECK has to go first: it only allows
-- DAMAGED_TRANSIT, so writing DAMAGED while it is still in place would break the constraint.
ALTER TABLE "scrap_orders" DROP CONSTRAINT IF EXISTS "scrap_orders_cause_code_check";

UPDATE "scrap_orders" SET "cause_code" = 'DAMAGED' WHERE "cause_code" = 'DAMAGED_TRANSIT';

ALTER TABLE "scrap_orders"
  ADD CONSTRAINT "scrap_orders_cause_code_check"
  CHECK ("cause_code" IS NULL OR "cause_code" IN ('EXPIRED', 'OLD_STOCK', 'DAMAGED', 'QUALITY_FAIL'));

-- SELLABLE_UNITS: N good units of a lot that is still sellable, taken off the shelf because they
-- are old. The lot itself stays sellable.
ALTER TABLE "scrap_orders" DROP CONSTRAINT IF EXISTS "scrap_orders_scrap_scope_check";
ALTER TABLE "scrap_orders"
  ADD CONSTRAINT "scrap_orders_scrap_scope_check"
  CHECK ("scrap_scope" IN ('LOT_EXPIRED', 'DEFECTIVE_UNITS', 'SELLABLE_UNITS'));

-- The detail of the loss, in the words of the staff. Needed for the causes that mean physical
-- damage, hidden for the others.
ALTER TABLE "scrap_orders"
  ADD COLUMN IF NOT EXISTS "cause_detail" VARCHAR(500);

-- The units pulled off the shelf and waiting for a scrap decision. They are not broken and not
-- lost yet, but they are not sellable either.
ALTER TABLE "inventory_balances"
  ADD COLUMN IF NOT EXISTS "held_quantity" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "inventory_balances"
  DROP CONSTRAINT IF EXISTS "inventory_balances_held_quantity_check";
ALTER TABLE "inventory_balances"
  ADD CONSTRAINT "inventory_balances_held_quantity_check" CHECK ("held_quantity" >= 0);

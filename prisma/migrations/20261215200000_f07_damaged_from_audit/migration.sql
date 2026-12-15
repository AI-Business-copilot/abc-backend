-- F07: track the broken units a stock audit counted, so F08 can tell them apart from the ones
-- it approved or the staff quarantined. F08 lowers this number as those units are settled.
ALTER TABLE "inventory_balances" ADD COLUMN "damaged_from_audit" INTEGER NOT NULL DEFAULT 0;

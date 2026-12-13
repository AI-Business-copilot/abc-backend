-- Supplier debt can exceed 10 billion: widen to match the total-amount columns
-- used by purchase receipts and orders. Existing values are unaffected.
ALTER TABLE "suppliers"
  ALTER COLUMN "debt_amount" TYPE DECIMAL(14,2);

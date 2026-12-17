-- Cash in the drawer can exceed 10 billion (one 57 billion supplier payment was
-- rejected). Widen the cash columns of the shift, its transactions, the handoff
-- between shifts and the close-review snapshot. Existing values are unaffected.
ALTER TABLE "cash_shifts"
  ALTER COLUMN "opening_cash" TYPE DECIMAL(14,2),
  ALTER COLUMN "expected_cash" TYPE DECIMAL(14,2),
  ALTER COLUMN "actual_cash" TYPE DECIMAL(14,2),
  ALTER COLUMN "difference_cash" TYPE DECIMAL(14,2);

ALTER TABLE "cash_transactions"
  ALTER COLUMN "amount" TYPE DECIMAL(14,2);

ALTER TABLE "cash_shift_handoffs"
  ALTER COLUMN "handed_over_cash" TYPE DECIMAL(14,2),
  ALTER COLUMN "received_cash" TYPE DECIMAL(14,2),
  ALTER COLUMN "difference_cash" TYPE DECIMAL(14,2);

ALTER TABLE "cash_shift_close_reviews"
  ALTER COLUMN "expected_cash" TYPE DECIMAL(14,2),
  ALTER COLUMN "actual_cash" TYPE DECIMAL(14,2),
  ALTER COLUMN "difference_cash" TYPE DECIMAL(14,2);

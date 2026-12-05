-- Historical payments have no recorded tender or change. Keep those values unknown.
ALTER TABLE "order_payments"
  ADD COLUMN "cash_received" DECIMAL(12, 2),
  ADD COLUMN "change_amount" DECIMAL(12, 2);

ALTER TABLE "order_payments"
  ADD CONSTRAINT "order_payments_cash_change_check" CHECK (
    ("cash_received" IS NULL AND "change_amount" IS NULL)
    OR (
      "payment_method" = 'CASH'
      AND "cash_received" IS NOT NULL
      AND "change_amount" IS NOT NULL
      AND "cash_received" >= "amount"
      AND "change_amount" = "cash_received" - "amount"
    )
  );

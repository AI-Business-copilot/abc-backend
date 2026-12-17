ALTER TABLE "purchase_orders"
  ADD COLUMN "payment_terms" VARCHAR(1000),
  ADD COLUMN "payment_due_date" DATE,
  ADD COLUMN "lifecycle_history" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "purchase_orders" ALTER COLUMN "status" SET DEFAULT 'DRAFT';

ALTER TABLE "purchase_receipts"
  ADD COLUMN "delivery_reference" VARCHAR(255),
  ADD COLUMN "delivery_note" VARCHAR(1000),
  ADD COLUMN "recorded_at" TIMESTAMPTZ(6);
-- Do not invent a recording time for old receipts.
ALTER TABLE "purchase_receipts" ALTER COLUMN "recorded_at" SET DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "cash_transactions"
  ADD COLUMN "payment_request_id" UUID,
  ADD COLUMN "paid_at" TIMESTAMPTZ(6),
  ADD COLUMN "payment_method" VARCHAR(20),
  ADD COLUMN "payment_reference" VARCHAR(255);
CREATE UNIQUE INDEX "uq_supplier_payment_request" ON "cash_transactions"("payment_request_id");

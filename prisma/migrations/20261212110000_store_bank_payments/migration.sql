CREATE TABLE "business_payment_settings" (
  "business_id" UUID NOT NULL PRIMARY KEY REFERENCES "businesses"("id") ON DELETE CASCADE,
  "bank_bin" VARCHAR(6),
  "bank_name" VARCHAR(100),
  "account_number" VARCHAR(19),
  "account_name" VARCHAR(100),
  "setup_requested_at" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "complete_bank_account" CHECK (
    (bank_bin IS NULL AND bank_name IS NULL AND account_number IS NULL AND account_name IS NULL)
    OR (bank_bin IS NOT NULL AND bank_name IS NOT NULL AND account_number IS NOT NULL AND account_name IS NOT NULL)
  )
);
-- No browser policies: private settings are only read/written by the authorized backend.
ALTER TABLE "business_payment_settings" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "business_payment_settings" FROM anon, authenticated;

ALTER TABLE "orders" ADD COLUMN "bank_transfer_qr" TEXT;
ALTER TABLE "orders" ADD COLUMN "bank_transfer_reference" VARCHAR(25);

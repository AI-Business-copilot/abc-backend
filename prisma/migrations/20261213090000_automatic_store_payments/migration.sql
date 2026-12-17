CREATE TABLE "business_payment_connections" (
  "id" UUID NOT NULL PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL REFERENCES "businesses"("id") ON DELETE RESTRICT,
  "encrypted_credentials" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "business_payment_connections_business_id_idx" ON "business_payment_connections"("business_id");
ALTER TABLE "business_payment_connections" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "business_payment_connections" FROM anon, authenticated;
ALTER TABLE "business_payment_settings" ADD COLUMN "payos_connection_id" UUID REFERENCES "business_payment_connections"("id") ON DELETE RESTRICT;
ALTER TABLE "orders" ADD COLUMN "payos_connection_id" UUID REFERENCES "business_payment_connections"("id") ON DELETE RESTRICT;
ALTER TABLE "orders" ADD COLUMN "payment_attention_at" TIMESTAMPTZ(6);

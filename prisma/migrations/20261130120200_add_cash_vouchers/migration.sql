-- Sổ quỹ: phiếu thu/chi tách riêng ca kiểm kê, hỗ trợ cả quỹ tiền mặt và ngân hàng.
CREATE TABLE IF NOT EXISTS "cash_vouchers" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "fund_type" VARCHAR(10) NOT NULL DEFAULT 'CASH',
  "direction" VARCHAR(3) NOT NULL,
  "code" VARCHAR(50) NOT NULL,
  "category" VARCHAR(100) NOT NULL,
  "category_description" VARCHAR(255),
  "recipient_or_payer" VARCHAR(255),
  "phone" VARCHAR(20),
  "amount" DECIMAL(12,2) NOT NULL,
  "notes" TEXT,
  "status" VARCHAR(20) NOT NULL DEFAULT 'COMPLETED',
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) DEFAULT NOW(),
  CONSTRAINT "uq_cash_vouchers_tenant_code" UNIQUE ("business_id", "code"),
  CONSTRAINT "ck_cash_vouchers_fund_type" CHECK ("fund_type" IN ('CASH', 'BANK')),
  CONSTRAINT "ck_cash_vouchers_direction" CHECK ("direction" IN ('IN', 'OUT')),
  CONSTRAINT "ck_cash_vouchers_amount" CHECK ("amount" > 0)
);
CREATE INDEX IF NOT EXISTS "idx_cash_vouchers_tenant_fund_date" ON "cash_vouchers" ("business_id", "fund_type", "created_at");
ALTER TABLE "cash_vouchers" ADD CONSTRAINT "fk_cash_vouchers_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "cash_vouchers" ADD CONSTRAINT "fk_cash_vouchers_creator" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE TABLE IF NOT EXISTS "cash_voucher_categories" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "direction" VARCHAR(3) NOT NULL,
  "code" VARCHAR(100) NOT NULL,
  "name" VARCHAR(100) NOT NULL,
  "description" VARCHAR(255),
  "is_system" BOOLEAN NOT NULL DEFAULT FALSE,
  "created_at" TIMESTAMPTZ(6) DEFAULT NOW(),
  CONSTRAINT "uq_cash_voucher_categories_tenant_direction_name" UNIQUE ("business_id", "direction", "name"),
  CONSTRAINT "ck_cash_voucher_categories_direction" CHECK ("direction" IN ('IN', 'OUT'))
);
ALTER TABLE "cash_voucher_categories" ADD CONSTRAINT "fk_cash_voucher_categories_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE TABLE IF NOT EXISTS "cash_voucher_recipients" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "name" VARCHAR(150) NOT NULL,
  "phone" VARCHAR(20),
  "created_at" TIMESTAMPTZ(6) DEFAULT NOW(),
  CONSTRAINT "uq_cash_voucher_recipients_tenant_name" UNIQUE ("business_id", "name")
);
ALTER TABLE "cash_voucher_recipients" ADD CONSTRAINT "fk_cash_voucher_recipients_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

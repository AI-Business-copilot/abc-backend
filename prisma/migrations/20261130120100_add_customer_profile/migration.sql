-- Ho so khach hang phuc vu man hinh chi tiet mobile.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "code" VARCHAR(50);
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "address" VARCHAR(255);
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "note" TEXT;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "avatar_url" TEXT;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMPTZ(6) DEFAULT NOW();

-- Ma khach hang neu co phai la duy nhat trong cung cua hang; cho phep nhieu khach khong co ma.
CREATE UNIQUE INDEX IF NOT EXISTS "uq_customer_tenant_code"
  ON "customers" ("business_id", "code")
  WHERE "code" IS NOT NULL;

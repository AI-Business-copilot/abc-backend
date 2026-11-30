-- Phi tra hang duoc luu rieng, khong lam doi tong tien hoan khach.
ALTER TABLE "customer_returns" ADD COLUMN IF NOT EXISTS "fee_amount" DECIMAL(12,2) NOT NULL DEFAULT 0;

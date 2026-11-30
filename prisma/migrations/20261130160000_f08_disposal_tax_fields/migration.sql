-- F08: the tax fields of the disposal dossier and the full list of disposal methods.
--
-- Nghị định 320/2025/NĐ-CP Điều 9 khoản 2 điểm i7 lets a business deduct the cost of goods it
-- destroyed, but only the part that was not compensated and not already covered by a provision.
-- The dossier therefore records the deduction rate, the provision and the share of the provision
-- that may still be deducted, and prints the tax code of the business.

ALTER TABLE "scrap_orders"
  ADD COLUMN IF NOT EXISTS "deduction_rate" DECIMAL(5,2) NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS "provision_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "provision_deduction_rate" DECIMAL(5,2) NOT NULL DEFAULT 0;

ALTER TABLE "scrap_orders"
  DROP CONSTRAINT IF EXISTS "scrap_orders_deduction_rate_check";
ALTER TABLE "scrap_orders"
  ADD CONSTRAINT "scrap_orders_deduction_rate_check"
  CHECK ("deduction_rate" >= 0 AND "deduction_rate" <= 100);

ALTER TABLE "scrap_orders"
  DROP CONSTRAINT IF EXISTS "scrap_orders_provision_deduction_rate_check";
ALTER TABLE "scrap_orders"
  ADD CONSTRAINT "scrap_orders_provision_deduction_rate_check"
  CHECK ("provision_deduction_rate" >= 0 AND "provision_deduction_rate" <= 100);

-- The tax code of the business, printed on the dossier.
ALTER TABLE "businesses"
  ADD COLUMN IF NOT EXISTS "tax_code" VARCHAR(30);

-- The constraint is widened to every method Điều 4 Thông tư 173/2013/TT-BTC accepts. CHEMICAL and
-- CONTRACTOR stay in the list even though the shop may no longer pick them, so the orders that were
-- written with them keep their value and stay readable. The server refuses them on any new request.
ALTER TABLE "scrap_orders" DROP CONSTRAINT IF EXISTS "scrap_orders_disposal_method_check";
ALTER TABLE "scrap_orders"
  ADD CONSTRAINT "scrap_orders_disposal_method_check"
  CHECK ("disposal_method" IS NULL OR "disposal_method" IN
    ('INCINERATION', 'BURIAL', 'LANDFILL', 'MECHANICAL', 'CHEMICAL', 'CONTRACTOR'));

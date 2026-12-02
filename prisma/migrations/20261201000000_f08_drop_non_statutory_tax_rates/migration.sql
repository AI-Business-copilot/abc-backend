-- F08: the deduction rates were not in the tax rules. Nghị định 320/2025/NĐ-CP Điều 9 khoản 2
-- điểm i7 deducts the cost of the goods at their book value, minus the part already covered by a
-- provision. There is no percentage in the rule, so the two rate columns go.

ALTER TABLE "scrap_orders"
  DROP COLUMN IF EXISTS "deduction_rate",
  DROP COLUMN IF EXISTS "provision_deduction_rate";

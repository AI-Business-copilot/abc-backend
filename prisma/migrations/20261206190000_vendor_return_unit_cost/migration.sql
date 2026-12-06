-- The cost of each returned unit when the slip was made: the lot's receipt cost, or the SKU's cost when the lot has no
-- receipt. The sales analysis compares it with what the supplier refunds (return_unit_price). Older slips keep NULL and
-- are estimated from the lot's receipt or the SKU's current cost.
ALTER TABLE "vendor_return_items"
  ADD COLUMN "unit_cost" NUMERIC(12, 2),
  ADD CONSTRAINT "vendor_return_items_unit_cost_check" CHECK ("unit_cost" IS NULL OR "unit_cost" >= 0);

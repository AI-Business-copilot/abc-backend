-- A supplier's return cap can now run per 7 days or 14 days (counted back from today), besides per calendar month or
-- year; the quarter is no longer offered. A quarterly cap left over becomes a monthly one with the same number, which
-- the shop should check against the supplier's document.
ALTER TABLE "supplier_return_policies" DROP CONSTRAINT "supplier_return_policies_cap_check";
UPDATE "supplier_return_policies" SET "return_cycle" = 'MONTH' WHERE "return_cycle" = 'QUARTER';
ALTER TABLE "supplier_return_policies" ADD CONSTRAINT "supplier_return_policies_cap_check" CHECK (
  ("max_return_qty" IS NULL AND "return_cycle" IS NULL)
  OR ("max_return_qty" > 0 AND "return_cycle" IN ('DAYS_7', 'DAYS_14', 'MONTH', 'YEAR'))
);

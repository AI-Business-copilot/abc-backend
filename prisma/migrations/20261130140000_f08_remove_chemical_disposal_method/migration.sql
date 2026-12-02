-- F08: "Hóa chất" and "Thuê đơn vị tiêu hủy" are no longer methods the shop may choose.
--
-- The check constraint on the column listed them, so the two methods are taken out of the allowed
-- set. The column itself stays: "Đốt cháy" and "Chôn lập" still use it.
--
-- The constraint is dropped and re-added, so the migration can be re-run safely.
--
-- The constraint is widened to every method the code used to accept, so an order that was written
-- before the methods were taken off the list keeps its value and stays readable. The server
-- refuses the two retired methods on any new request, so nothing new is written with them.

ALTER TABLE "scrap_orders" DROP CONSTRAINT IF EXISTS "scrap_orders_disposal_method_check";
ALTER TABLE "scrap_orders"
  ADD CONSTRAINT "scrap_orders_disposal_method_check"
  CHECK ("disposal_method" IS NULL OR "disposal_method" IN ('INCINERATION', 'BURIAL', 'CONTRACTOR'));

-- F08: the code of the label the staff scanned when the order was raised.
--
-- A lot is only scrapped when the label points at the lot item of the order, so the code is
-- kept on the order and checked again when the Owner approves it. The order then carries the
-- proof that the goods in front of the staff were the goods the order is about.
--
-- The column is nullable: an order raised before this column existed carries no code, and the
-- server approves such an order without a scan.
--
-- Idempotent so it can be re-run safely on a database that already has part of it.

ALTER TABLE "scrap_orders" ADD COLUMN IF NOT EXISTS "scanned_barcode" VARCHAR(100);

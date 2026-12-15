-- F08: the disposal location is no longer collected. The disposal method still records how the
-- goods were destroyed, so the column and its contractor constraint are dropped.
ALTER TABLE "scrap_orders" DROP CONSTRAINT IF EXISTS "scrap_orders_disposal_location_check";
ALTER TABLE "scrap_orders" DROP COLUMN IF EXISTS "disposal_location";

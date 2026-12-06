-- What the scrap order covers: LOT_EXPIRED (the whole lot of an expired lot item) or DEFECTIVE_UNITS
-- (only the broken units of a lot that is still sellable). The tax dossier reads the two flows apart.
ALTER TABLE "scrap_orders"
  ADD COLUMN "scrap_scope" VARCHAR(30) NOT NULL DEFAULT 'LOT_EXPIRED',
  ADD CONSTRAINT "scrap_orders_scrap_scope_check" CHECK ("scrap_scope" IN ('LOT_EXPIRED', 'DEFECTIVE_UNITS'));

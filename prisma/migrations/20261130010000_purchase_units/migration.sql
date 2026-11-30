-- Add purchase-unit snapshots without interpreting or rewriting legacy quantities.
ALTER TABLE "purchase_order_items"
  ADD COLUMN "purchase_unit" VARCHAR(50),
  ADD COLUMN "purchase_qty" INTEGER,
  ADD COLUMN "units_per_purchase" INTEGER,
  ADD COLUMN "purchase_price" DECIMAL(12,2),
  ADD COLUMN "purchase_group" VARCHAR(100);

ALTER TABLE "purchase_receipt_items"
  ADD COLUMN "purchase_unit" VARCHAR(50),
  ADD COLUMN "purchase_qty" INTEGER,
  ADD COLUMN "units_per_purchase" INTEGER,
  ADD COLUMN "purchase_price" DECIMAL(12,2),
  ADD COLUMN "purchase_group" VARCHAR(100);

-- Keep exact document amounts: a package price need not divide evenly into base units.
ALTER TABLE "purchase_order_items" DROP COLUMN "subtotal";
ALTER TABLE "purchase_order_items" ADD COLUMN "subtotal" DECIMAL(14,2)
  GENERATED ALWAYS AS (COALESCE("purchase_qty" * "purchase_price", "ordered_qty" * "unit_price")) STORED;
ALTER TABLE "purchase_receipt_items" DROP COLUMN "subtotal";
ALTER TABLE "purchase_receipt_items" ADD COLUMN "subtotal" DECIMAL(14,2)
  GENERATED ALWAYS AS (COALESCE("purchase_qty" * "purchase_price", "received_qty" * "actual_cost")) STORED;

ALTER TABLE "purchase_order_items" ADD CONSTRAINT "chk_po_purchase_units" CHECK (
  ("purchase_unit" IS NULL AND "purchase_qty" IS NULL AND "units_per_purchase" IS NULL AND "purchase_price" IS NULL)
  OR ("purchase_unit" IS NOT NULL AND length(trim("purchase_unit")) > 0
    AND "purchase_qty" IS NOT NULL AND "purchase_qty" > 0
    AND "units_per_purchase" IS NOT NULL AND "units_per_purchase" > 0
    AND "purchase_price" IS NOT NULL AND "purchase_price" >= 0
    AND "ordered_qty"::BIGINT = "purchase_qty"::BIGINT * "units_per_purchase"::BIGINT
    AND "unit_price" = round("purchase_price" / NULLIF("units_per_purchase", 0), 2))
);
ALTER TABLE "purchase_receipt_items" ADD CONSTRAINT "chk_receipt_purchase_units" CHECK (
  ("purchase_unit" IS NULL AND "purchase_qty" IS NULL AND "units_per_purchase" IS NULL AND "purchase_price" IS NULL)
  OR ("purchase_unit" IS NOT NULL AND length(trim("purchase_unit")) > 0
    AND "purchase_qty" IS NOT NULL AND "purchase_qty" > 0
    AND "units_per_purchase" IS NOT NULL AND "units_per_purchase" > 0
    AND "purchase_price" IS NOT NULL AND "purchase_price" >= 0
    AND "received_qty"::BIGINT = "purchase_qty"::BIGINT * "units_per_purchase"::BIGINT
    AND "actual_cost" = round("purchase_price" / NULLIF("units_per_purchase", 0), 2))
);

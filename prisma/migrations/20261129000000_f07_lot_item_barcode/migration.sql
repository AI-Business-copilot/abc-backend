-- F07: a scannable code on every lot item.
--
-- A lot item is one SKU inside one batch, and it is the unit a stock audit counts: an audit row
-- points at a lot item id. So the code has to live here and not on product_lots, which is only
-- the batch header and can hold several variants.
--
-- The code is printed on the label of the goods, so scanning it identifies exactly one lot item
-- and therefore one audit row, with no need to pick a SKU by hand.
--
-- The code is LI-<year>-<5 digits>, unique inside a business, next to the SCRAP-2026-00001
-- numbering the scrap orders already use.
--
-- Idempotent so it can be re-run safely on a database that already has part of it.

ALTER TABLE "product_lot_items" ADD COLUMN IF NOT EXISTS "barcode" VARCHAR(100);

-- Clear the codes of a previous run, so the numbering below always starts from a clean slate.
-- The column is new, so nothing the staff depends on is lost here.
UPDATE "product_lot_items" SET "barcode" = NULL WHERE "barcode" IS NOT NULL;

-- Backfill the rows that exist already, numbering each business separately and oldest first.
-- The row number comes from a CTE, so it counts the whole partition instead of a single row.
WITH numbered AS (
  SELECT
    t."id",
    'LI-' || to_char(now(), 'YYYY') || '-' || lpad(
      row_number() OVER (PARTITION BY t."business_id" ORDER BY t."created_at" NULLS LAST, t."id")::text,
      5,
      '0'
    ) AS code
  FROM "product_lot_items" t
)
UPDATE "product_lot_items" AS t
SET "barcode" = numbered.code
FROM numbered
WHERE t."id" = numbered."id";

CREATE UNIQUE INDEX IF NOT EXISTS "uq_product_lot_item_barcode"
  ON "product_lot_items" ("business_id", "barcode");

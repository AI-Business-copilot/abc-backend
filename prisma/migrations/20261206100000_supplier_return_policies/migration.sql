BEGIN;

-- Near-expiry return policies, typed in by the shop from the documents its suppliers send (each supplier words them
-- its own way, so they cannot be looked up from the tax code). A row with no SKU is the supplier's default for every
-- product; a row for a SKU overrides it.
--   returnable      does the supplier take a lot back when it nears its expiry
--   refund_pct      share of the cost it refunds
--   min/max_days    the lot can be returned while it has between min and max days left before its expiry
--   pack_size       units in one pack (12 for a pack of 12); only on a SKU row
--   min_order_qty   a purchase order line must order at least this many units for its lots to be returnable;
--                   a whole number of packs (12, 24, 36...); only on a SKU row
--   max_return_qty  at most this many units of a SKU go back to the supplier per return_cycle
CREATE TABLE "supplier_return_policies" (
  "id"             UUID          NOT NULL DEFAULT gen_random_uuid(),
  "business_id"    UUID          NOT NULL,
  "supplier_id"    UUID          NOT NULL,
  "variant_id"     UUID,
  "returnable"     BOOLEAN       NOT NULL,
  "refund_pct"     DECIMAL(5, 2),
  "min_days_left"  INTEGER,
  "max_days_left"  INTEGER,
  "pack_size"      INTEGER,
  "min_order_qty"  INTEGER,
  "max_return_qty" INTEGER,
  "return_cycle"   VARCHAR(10),
  "document_ref"   VARCHAR(255),
  "note"           VARCHAR(1000),
  "updated_by"     UUID,
  "created_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "supplier_return_policies_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "supplier_return_policies_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "supplier_return_policies_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "supplier_return_policies_variant_id_fkey" FOREIGN KEY ("variant_id") REFERENCES "product_variants"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "supplier_return_policies_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
  -- Yes comes with a refund and a window; no comes with nothing else.
  CONSTRAINT "supplier_return_policies_terms_check" CHECK (
    ("returnable" AND "refund_pct" BETWEEN 0 AND 100
      AND "min_days_left" IS NOT NULL AND "max_days_left" IS NOT NULL
      AND "min_days_left" >= 0 AND "min_days_left" <= "max_days_left" AND "max_days_left" <= 3650)
    OR (NOT "returnable" AND "refund_pct" IS NULL AND "min_days_left" IS NULL AND "max_days_left" IS NULL
      AND "min_order_qty" IS NULL AND "max_return_qty" IS NULL AND "return_cycle" IS NULL)
  ),
  -- The minimum order is a whole number of packs and is stated per SKU only.
  CONSTRAINT "supplier_return_policies_order_check" CHECK (
    ("pack_size" IS NULL OR ("pack_size" >= 1 AND "variant_id" IS NOT NULL))
    AND ("min_order_qty" IS NULL OR ("pack_size" IS NOT NULL AND "min_order_qty" >= "pack_size" AND "min_order_qty" % "pack_size" = 0))
  ),
  -- A cap comes with its cycle.
  CONSTRAINT "supplier_return_policies_cap_check" CHECK (
    ("max_return_qty" IS NULL AND "return_cycle" IS NULL)
    OR ("max_return_qty" > 0 AND "return_cycle" IN ('MONTH', 'QUARTER', 'YEAR'))
  )
);

CREATE UNIQUE INDEX "uq_supplier_return_policy_default" ON "supplier_return_policies" ("business_id", "supplier_id") WHERE ("variant_id" IS NULL);
CREATE UNIQUE INDEX "uq_supplier_return_policy_variant" ON "supplier_return_policies" ("business_id", "supplier_id", "variant_id") WHERE ("variant_id" IS NOT NULL);
CREATE INDEX "idx_supplier_return_policies_variant" ON "supplier_return_policies" ("business_id", "variant_id");

-- The terms move from the catalog line to the policy table; the catalog keeps prices and ordering only.
INSERT INTO "supplier_return_policies" ("business_id", "supplier_id", "variant_id", "returnable", "refund_pct", "min_days_left", "max_days_left")
SELECT "business_id", "supplier_id", "variant_id", "near_expiry_returnable",
       CASE WHEN "near_expiry_returnable" THEN "near_expiry_refund_pct" END,
       CASE WHEN "near_expiry_returnable" THEN 0 END,
       CASE WHEN "near_expiry_returnable" THEN 30 END
FROM "supplier_products"
WHERE "near_expiry_returnable" IS NOT NULL;

ALTER TABLE "supplier_products"
  DROP CONSTRAINT IF EXISTS "supplier_products_near_expiry_terms_check",
  DROP COLUMN "near_expiry_returnable",
  DROP COLUMN "near_expiry_refund_pct";

-- Each received lot line keeps the window and the order condition it was bought on, next to the refund. A line whose
-- order fell short of the policy's minimum is kept as not returnable, with that minimum, so the screen can say why.
ALTER TABLE "purchase_receipt_items"
  ADD COLUMN "near_expiry_min_days" INTEGER,
  ADD COLUMN "near_expiry_max_days" INTEGER,
  ADD COLUMN "near_expiry_min_order_qty" INTEGER,
  ADD CONSTRAINT "purchase_receipt_items_near_expiry_window_check" CHECK (
    ("near_expiry_min_days" IS NULL AND "near_expiry_max_days" IS NULL)
    OR ("near_expiry_returnable" IS TRUE AND "near_expiry_min_days" >= 0 AND "near_expiry_min_days" <= "near_expiry_max_days")
  ),
  ADD CONSTRAINT "purchase_receipt_items_near_expiry_min_order_check" CHECK ("near_expiry_min_order_qty" IS NULL OR "near_expiry_min_order_qty" > 0);

-- Every time staff confirm they pulled units of a lot off the shelf. The lot keeps the running total in quarantine_qty.
CREATE TABLE "lot_quarantine_events" (
  "id"          UUID          NOT NULL DEFAULT gen_random_uuid(),
  "business_id" UUID          NOT NULL,
  "lot_item_id" UUID          NOT NULL,
  "quantity"    INTEGER       NOT NULL,
  "total_after" INTEGER       NOT NULL,
  "note"        VARCHAR(500),
  "created_by"  UUID          NOT NULL,
  "created_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "lot_quarantine_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "lot_quarantine_events_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lot_quarantine_events_lot_item_id_fkey" FOREIGN KEY ("lot_item_id") REFERENCES "product_lot_items"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "lot_quarantine_events_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lot_quarantine_events_quantity_check" CHECK ("quantity" > 0 AND "total_after" >= "quantity")
);
CREATE INDEX "idx_lot_quarantine_events_lot" ON "lot_quarantine_events" ("lot_item_id", "created_at" DESC);

COMMIT;

ALTER TABLE purchase_order_items
  ADD COLUMN extra_qty INTEGER,
  ADD COLUMN extra_price NUMERIC(12,2);

ALTER TABLE purchase_order_items DROP CONSTRAINT chk_po_purchase_units;
ALTER TABLE purchase_order_items ADD CONSTRAINT chk_po_purchase_units CHECK (
  (purchase_unit IS NULL AND purchase_qty IS NULL AND units_per_purchase IS NULL AND purchase_price IS NULL)
  OR (purchase_unit IS NOT NULL AND length(trim(purchase_unit)) > 0
    AND purchase_qty IS NOT NULL AND purchase_qty >= 0
    AND units_per_purchase IS NOT NULL AND units_per_purchase > 0
    AND purchase_price IS NOT NULL AND purchase_price >= 0
    AND ordered_qty::BIGINT = purchase_qty::BIGINT * units_per_purchase::BIGINT + COALESCE(extra_qty, 0)::BIGINT
    AND unit_price = round(purchase_price / NULLIF(units_per_purchase, 0), 2))
);
ALTER TABLE purchase_order_items ADD CONSTRAINT chk_po_extra_units CHECK (
  (extra_qty IS NULL AND extra_price IS NULL)
  OR (extra_qty IS NOT NULL AND extra_qty > 0 AND extra_price IS NOT NULL AND extra_price >= 0
    AND purchase_unit IS NOT NULL AND purchase_qty IS NOT NULL AND purchase_qty >= 0)
);

ALTER TABLE purchase_order_items DROP COLUMN subtotal;
ALTER TABLE purchase_order_items ADD COLUMN subtotal NUMERIC(14,2)
  GENERATED ALWAYS AS (COALESCE(purchase_qty * purchase_price, ordered_qty * unit_price) + COALESCE(extra_qty * extra_price, 0)) STORED;

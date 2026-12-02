ALTER TABLE supplier_products
  ADD COLUMN purchase_unit VARCHAR(50),
  ADD COLUMN units_per_purchase INTEGER,
  ADD COLUMN purchase_price NUMERIC(12, 2),
  ADD CONSTRAINT supplier_products_purchase_defaults_check CHECK (
    (purchase_unit IS NULL AND units_per_purchase IS NULL AND purchase_price IS NULL)
    OR (purchase_unit IS NOT NULL AND length(trim(purchase_unit)) > 0
      AND units_per_purchase IS NOT NULL AND units_per_purchase > 0
      AND purchase_price IS NOT NULL AND purchase_price >= 0
      AND supply_price = round(purchase_price / NULLIF(units_per_purchase, 0), 2))
  );

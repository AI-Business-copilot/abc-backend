BEGIN;

-- Near-expiry return terms: does the supplier take a lot back when it reaches the handling mark, and what share of the
-- cost it refunds. Kept on the supplier's catalog line (the default) and copied onto each received receipt line (the
-- terms that lot was bought on). NULL means "not stated", which the shop treats as no return.
ALTER TABLE "supplier_products"
  ADD COLUMN "near_expiry_returnable" BOOLEAN,
  ADD COLUMN "near_expiry_refund_pct" DECIMAL(5, 2),
  ADD CONSTRAINT "supplier_products_near_expiry_terms_check" CHECK (
    ("near_expiry_returnable" IS TRUE AND "near_expiry_refund_pct" BETWEEN 0 AND 100)
    OR ("near_expiry_returnable" IS NOT TRUE AND "near_expiry_refund_pct" IS NULL)
  );

ALTER TABLE "purchase_receipt_items"
  ADD COLUMN "near_expiry_returnable" BOOLEAN,
  ADD COLUMN "near_expiry_refund_pct" DECIMAL(5, 2),
  ADD CONSTRAINT "purchase_receipt_items_near_expiry_terms_check" CHECK (
    ("near_expiry_returnable" IS TRUE AND "near_expiry_refund_pct" BETWEEN 0 AND 100)
    OR ("near_expiry_returnable" IS NOT TRUE AND "near_expiry_refund_pct" IS NULL)
  );

COMMIT;

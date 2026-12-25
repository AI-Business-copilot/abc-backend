-- Preserve each counter's corrected lot dates in the audit item history snapshot.
ALTER TABLE "stock_audit_item_history_counts"
  ADD COLUMN "new_lot_expiration_date" DATE,
  ADD COLUMN "new_lot_manufacturing_date" DATE;

-- Preserve the lot's own dates at the moment of the history record.
ALTER TABLE "stock_audit_item_histories"
  ADD COLUMN "lot_expiration_date" DATE,
  ADD COLUMN "lot_manufacturing_date" DATE;

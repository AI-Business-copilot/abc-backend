-- Why goods of a lot were pulled off the shelf. NEAR_EXPIRY: the lot reached its handling mark (it may still go back to
-- the supplier). DEFECTIVE: the goods are faulty, so they are kept off the shelf instead of being returned near expiry.
-- The lot keeps how many of its quarantined units are defective; a vendor return takes the others first.
ALTER TABLE "lot_quarantine_events"
  ADD COLUMN "reason" VARCHAR(20) NOT NULL DEFAULT 'NEAR_EXPIRY',
  ADD CONSTRAINT "lot_quarantine_events_reason_check" CHECK ("reason" IN ('NEAR_EXPIRY', 'DEFECTIVE'));

ALTER TABLE "product_lot_items"
  ADD COLUMN "quarantine_defective_qty" INTEGER,
  ADD CONSTRAINT "product_lot_items_quarantine_defective_qty_check" CHECK ("quarantine_defective_qty" IS NULL OR "quarantine_defective_qty" >= 0);

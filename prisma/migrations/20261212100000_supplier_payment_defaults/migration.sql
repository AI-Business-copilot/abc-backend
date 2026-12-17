ALTER TABLE "suppliers"
  ADD COLUMN "payment_terms" VARCHAR(1000),
  ADD COLUMN "payment_due_days" INTEGER,
  ADD CONSTRAINT "chk_supplier_payment_due_days" CHECK ("payment_due_days" IS NULL OR "payment_due_days" BETWEEN 0 AND 3650);

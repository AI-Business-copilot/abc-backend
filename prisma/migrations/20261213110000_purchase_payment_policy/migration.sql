ALTER TABLE "suppliers" ADD COLUMN "payment_policy" VARCHAR(30), ADD COLUMN "max_payments" INTEGER;
ALTER TABLE "purchase_orders" ADD COLUMN "payment_policy" VARCHAR(30), ADD COLUMN "max_payments" INTEGER;
ALTER TABLE "suppliers" ADD CONSTRAINT "chk_supplier_payment_policy" CHECK (
  CASE WHEN payment_policy IS NULL THEN max_payments IS NULL
       WHEN payment_policy = 'FULL_ON_RECEIPT' THEN max_payments IS NULL
       WHEN payment_policy = 'INSTALLMENTS' THEN max_payments IS NOT NULL AND max_payments BETWEEN 1 AND 1000
       ELSE FALSE END
);
ALTER TABLE "purchase_orders" ADD CONSTRAINT "chk_po_payment_policy" CHECK (
  CASE WHEN payment_policy IS NULL THEN max_payments IS NULL
       WHEN payment_policy = 'FULL_ON_RECEIPT' THEN max_payments IS NULL
       WHEN payment_policy = 'INSTALLMENTS' THEN max_payments IS NOT NULL AND max_payments BETWEEN 1 AND 1000
       ELSE FALSE END
);
-- Do not invent past installment counts or reinterpret historical free-text agreements.
ALTER TABLE "purchase_receipts" ADD COLUMN "payment_count" INTEGER;
ALTER TABLE "purchase_receipts" ALTER COLUMN "payment_count" SET DEFAULT 0;
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "chk_receipt_payment_count" CHECK (payment_count IS NULL OR payment_count >= 0);

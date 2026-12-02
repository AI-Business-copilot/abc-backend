-- Existing receipts retain NULL: their original names/addresses cannot be reconstructed.
ALTER TABLE "purchase_receipts" ADD COLUMN "document_snapshot" JSONB;

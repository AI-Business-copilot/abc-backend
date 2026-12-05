-- P5: chứng từ đính kèm lô nạp tồn (metadata + file ảnh/PDF).
CREATE TABLE IF NOT EXISTS "opening_stock_documents" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "sheet_id" UUID NOT NULL,
  "lot_id" UUID,
  "lot_number" VARCHAR(100),
  "name" VARCHAR(255) NOT NULL,
  "doc_type" VARCHAR(50) NOT NULL DEFAULT 'OTHER',
  "note" TEXT,
  "storage_path" VARCHAR(500) NOT NULL,
  "mime_type" VARCHAR(100) NOT NULL,
  "file_size" INTEGER NOT NULL,
  "uploaded_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "opening_stock_documents_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "idx_opening_stock_documents_sheet"
  ON "opening_stock_documents" ("business_id", "sheet_id");

CREATE INDEX IF NOT EXISTS "idx_opening_stock_documents_lot"
  ON "opening_stock_documents" ("business_id", "lot_id");

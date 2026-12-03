BEGIN;

-- Threshold plans the owner saved to apply again later. A plan holds thresholds only, not the closed days.
CREATE TABLE "ai_setting_plans" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "name" VARCHAR(50) NOT NULL,
  "settings" JSONB NOT NULL,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_setting_plans_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ai_setting_plans_name_check" CHECK (char_length(btrim("name")) BETWEEN 1 AND 50),
  CONSTRAINT "ai_setting_plans_business_id_fkey"
    FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX "uq_ai_setting_plans_name" ON "ai_setting_plans"("business_id", lower("name"));
CREATE INDEX "idx_ai_setting_plans_business" ON "ai_setting_plans"("business_id");
ALTER TABLE "ai_setting_plans" ENABLE ROW LEVEL SECURITY;

COMMIT;

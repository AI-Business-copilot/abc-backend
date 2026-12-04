BEGIN;

-- The owner can hide an alert for a number of days (at most 28, the forecast horizon). Hiding only
-- changes how the alert is shown: the alert keeps being recalculated like any other.
CREATE TABLE "ai_alert_hides" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "variant_id" UUID NOT NULL,
  "alert_group" VARCHAR(20) NOT NULL,
  "lot_item_id" UUID,
  -- The first day the alert shows again. It is hidden while today is before this date.
  "hidden_until" DATE NOT NULL,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_alert_hides_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ai_alert_hides_group_check" CHECK ("alert_group" IN ('out_of_stock', 'expiry', 'excess', 'declining')),
  CONSTRAINT "ai_alert_hides_business_id_fkey"
    FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "ai_alert_hides_variant_fkey"
    FOREIGN KEY ("business_id", "variant_id")
    REFERENCES "product_variants"("business_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "ai_alert_hides_lot_item_id_fkey"
    FOREIGN KEY ("lot_item_id") REFERENCES "product_lot_items"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- One hide per product and alert group (and per lot for lot alerts). The expression makes NULL lots compare equal.
CREATE UNIQUE INDEX "uq_ai_alert_hides_scope"
  ON "ai_alert_hides"("business_id", "variant_id", "alert_group", COALESCE("lot_item_id", '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX "idx_ai_alert_hides_business" ON "ai_alert_hides"("business_id", "hidden_until");
ALTER TABLE "ai_alert_hides" ENABLE ROW LEVEL SECURITY;

-- The manual alert statuses are gone. A dismissed alert becomes a hide that ends within 28 days,
-- so it comes back instead of staying out of sight for good.
INSERT INTO "ai_alert_hides" ("business_id", "variant_id", "alert_group", "lot_item_id", "hidden_until", "created_by")
SELECT i."business_id", i."variant_id",
       CASE
         WHEN i."type" IN ('STOCKOUT_RISK', 'LOW_STOCK') THEN 'out_of_stock'
         WHEN i."type" = 'EXPIRATION_RISK' THEN 'expiry'
         WHEN i."type" IN ('OVERSTOCK', 'SLOW_MOVING') THEN 'excess'
         ELSE 'declining'
       END,
       i."lot_item_id",
       LEAST(COALESCE(i."snooze_until", d."today" + 28), d."today" + 28),
       i."handled_by"
FROM "ai_insights" i
CROSS JOIN LATERAL (SELECT (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS "today") d
WHERE i."status" = 'DISMISSED' AND (i."snooze_until" IS NULL OR i."snooze_until" > d."today")
ON CONFLICT DO NOTHING;

INSERT INTO "ai_alert_hides" ("business_id", "variant_id", "alert_group", "lot_item_id", "hidden_until", "created_by")
SELECT r."business_id", r."variant_id", 'out_of_stock', NULL,
       LEAST(COALESCE(r."snooze_until", d."today" + 28), d."today" + 28),
       r."handled_by"
FROM "ai_replenishment_items" r
CROSS JOIN LATERAL (SELECT (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS "today") d
WHERE r."status" = 'DISMISSED' AND (r."snooze_until" IS NULL OR r."snooze_until" > d."today")
ON CONFLICT DO NOTHING;

UPDATE "ai_insights"
   SET "status" = 'OPEN', "snooze_until" = NULL, "handled_by" = NULL, "handled_at" = NULL
 WHERE "status" IN ('ACKNOWLEDGED', 'DISMISSED');

UPDATE "ai_replenishment_items"
   SET "status" = 'PENDING', "snooze_until" = NULL, "handled_by" = NULL, "handled_at" = NULL
 WHERE "status" = 'DISMISSED';

COMMIT;

-- F08: the Owner hands an expired lot to one employee, who then files the scrap order.
--
-- The evidence photos of a scrap order have to be taken by the person who is in front of the
-- goods, so the Owner never files the order himself. He can, however, put the lot on someone's
-- desk: the task then travels with the lot item until the order exists.
--
-- The task lives on the lot item and not on the scrap order, because a scrap order already has
-- a status a CHECK constraint and a unique index that allow only one PENDING order per lot.
-- Adding an ASSIGNED status there would mean changing both. A lot item carries the task as
-- three nullable columns, so a lot nobody was given keeps behaving exactly as before.
--
-- The task is optional: a lot nobody was given can still be scrapped by any employee, as
-- before. Only a lot that was given to somebody is reserved for them.

ALTER TABLE "product_lot_items"
  ADD COLUMN IF NOT EXISTS "scrap_assigned_to_user_id" UUID,
  ADD COLUMN IF NOT EXISTS "scrap_assigned_by" UUID,
  ADD COLUMN IF NOT EXISTS "scrap_assigned_at" TIMESTAMPTZ(6);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_lot_items_scrap_assigned_to_user_id_fkey'
  ) THEN
    ALTER TABLE "product_lot_items"
      ADD CONSTRAINT "product_lot_items_scrap_assigned_to_user_id_fkey"
      FOREIGN KEY ("scrap_assigned_to_user_id") REFERENCES "users"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_lot_items_scrap_assigned_by_fkey'
  ) THEN
    ALTER TABLE "product_lot_items"
      ADD CONSTRAINT "product_lot_items_scrap_assigned_by_fkey"
      FOREIGN KEY ("scrap_assigned_by") REFERENCES "users"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "idx_product_lot_items_scrap_assigned_to_user_id"
  ON "product_lot_items"("scrap_assigned_to_user_id")
  WHERE "scrap_assigned_to_user_id" IS NOT NULL;

-- F08: the permission that lets the Owner hand a lot to an employee. It is separate from
-- inventory.scrap.approve, because assigning the work and settling the order are two different
-- decisions, the same way F07 splits inventory.audit.create from inventory.audit.approve_item.
INSERT INTO "permissions" ("code", "scope", "description")
SELECT 'inventory.scrap.assign', 'BUSINESS', 'Assign an expired lot to an employee to file the scrap order.'
WHERE NOT EXISTS (SELECT 1 FROM "permissions" WHERE "code" = 'inventory.scrap.assign');

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."code" = 'inventory.scrap.assign'
WHERE r."code" = 'OWNER'
  AND NOT EXISTS (
    SELECT 1 FROM "role_permissions" rp
    WHERE rp."role_id" = r."id" AND rp."permission_id" = p."id"
  );

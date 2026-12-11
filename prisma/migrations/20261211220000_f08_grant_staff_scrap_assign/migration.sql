-- F08: staff may hand the second count of a scrap order to a colleague out of the box.
--
-- The permission inventory.scrap.assign was added with the F08 scrap task and granted to the
-- Owner only, so a shop had to tick it for its employees by hand before anyone but the Owner
-- could assign. This grants it to the employee roles that already exist:
--   - the default employee role of every business (one per business, is_default),
--   - the STAFF template the role of a new business is copied from.
-- The Owner keeps the permission and may still take it back from any role.

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."code" = 'inventory.scrap.assign'
WHERE r."is_default" = TRUE
  AND r."is_archived" = FALSE
  AND NOT EXISTS (
    SELECT 1 FROM "role_permissions" rp
    WHERE rp."role_id" = r."id" AND rp."permission_id" = p."id"
  );

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."code" = 'inventory.scrap.assign'
WHERE r."code" = 'STAFF'
  AND NOT EXISTS (
    SELECT 1 FROM "role_permissions" rp
    WHERE rp."role_id" = r."id" AND rp."permission_id" = p."id"
  );

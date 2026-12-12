-- F10: `finance.read` la quyen chi danh cho Owner (xem business-role-policy.ts).
-- Rut quyen nay khoi moi vai tro doanh nghiep (BIZ_*) de nhan vien khong the
-- xem gia von / loi nhuan cua cua hang.
BEGIN;

DELETE FROM "role_permissions" rp
USING "roles" r, "permissions" p
WHERE rp."role_id" = r."id"
  AND rp."permission_id" = p."id"
  AND r."business_id" IS NOT NULL
  AND p."code" = 'finance.read';

COMMIT;

-- Realtime cho F07 (kiểm kê tồn kho) và F08 (lô hàng / phiếu hủy).
--
-- Ba phần:
--   1. Đưa 5 bảng vào publication supabase_realtime để Supabase đẩy thay đổi qua WebSocket.
--   2. Bật RLS + policy SELECT cho role `authenticated`, giới hạn theo cửa hàng của người đang
--      đăng nhập. Không có policy thì postgres_changes không gửi event nào cho client.
--   3. REPLICA IDENTITY FULL để event DELETE cũng mang theo các cột được filter
--      (mặc định old record chỉ có primary key, nên filter audit_id=eq. sẽ không khớp).
--
-- Backend ghi dữ liệu qua Prisma với role postgres (owner bảng) nên không bị RLS chặn.
-- Client chỉ đọc qua Data API của Realtime, mọi thao tác ghi vẫn đi qua backend.

BEGIN;

-- 1. Publication: đẩy thay đổi của 5 bảng này qua Realtime.
DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'stock_audits',
    'stock_audit_items',
    'stock_audit_item_counts',
    'product_lot_items',
    'scrap_orders'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables pt
      WHERE pt.pubname = 'supabase_realtime'
        AND pt.schemaname = 'public'
        AND pt.tablename = target
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', target);
    END IF;
  END LOOP;
END $$;

-- 2. Old record đầy đủ cho event UPDATE / DELETE.
ALTER TABLE "stock_audits" REPLICA IDENTITY FULL;
ALTER TABLE "stock_audit_items" REPLICA IDENTITY FULL;
ALTER TABLE "stock_audit_item_counts" REPLICA IDENTITY FULL;
ALTER TABLE "product_lot_items" REPLICA IDENTITY FULL;
ALTER TABLE "scrap_orders" REPLICA IDENTITY FULL;

-- 3. Hàm phân quyền.
--
-- SECURITY DEFINER để các hàm này tự đọc được business_memberships / users / roles,
-- vì những bảng đó cũng bật RLS mà không có policy cho `authenticated`.
CREATE OR REPLACE FUNCTION public.app_business_ids()
RETURNS SETOF uuid
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT bm.business_id
  FROM business_memberships bm
  JOIN users u ON u.id = bm.user_id
  WHERE u.auth_user_id = auth.uid()
    AND u.status = 'ACTIVE'
    AND bm.status = 'ACTIVE';
$$;

-- Chủ cửa hàng của một business cụ thể.
CREATE OR REPLACE FUNCTION public.app_is_owner(p_business_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM business_memberships bm
    JOIN users u ON u.id = bm.user_id
    JOIN roles r ON r.id = bm.role_id
    WHERE u.auth_user_id = auth.uid()
      AND u.status = 'ACTIVE'
      AND bm.status = 'ACTIVE'
      AND bm.business_id = p_business_id
      AND r.code = 'OWNER'
  );
$$;

-- Đợt kiểm kê mà người đang đăng nhập được phép thấy.
-- Nháp (DRAFT) là phần chuẩn bị của chủ cửa hàng nên nhân viên không thấy,
-- khớp với quy tắc trong audit.service.ts.
CREATE OR REPLACE FUNCTION public.app_can_access_audit(p_audit_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM stock_audits sa
    WHERE sa.id = p_audit_id
      AND sa.business_id IN (SELECT public.app_business_ids())
      AND (sa.status <> 'DRAFT' OR public.app_is_owner(sa.business_id))
  );
$$;

CREATE OR REPLACE FUNCTION public.app_can_access_audit_item(p_item_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM stock_audit_items sai
    WHERE sai.id = p_item_id
      AND public.app_can_access_audit(sai.audit_id)
  );
$$;

-- 4. RLS + policy SELECT.
ALTER TABLE "stock_audits" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "stock_audits_read" ON "stock_audits";
CREATE POLICY "stock_audits_read" ON "stock_audits"
  FOR SELECT TO authenticated
  USING (
    "business_id" IN (SELECT public.app_business_ids())
    AND ("status" <> 'DRAFT' OR public.app_is_owner("business_id"))
  );

ALTER TABLE "stock_audit_items" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "stock_audit_items_read" ON "stock_audit_items";
CREATE POLICY "stock_audit_items_read" ON "stock_audit_items"
  FOR SELECT TO authenticated
  USING (public.app_can_access_audit("audit_id"));

ALTER TABLE "stock_audit_item_counts" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "stock_audit_item_counts_read" ON "stock_audit_item_counts";
CREATE POLICY "stock_audit_item_counts_read" ON "stock_audit_item_counts"
  FOR SELECT TO authenticated
  USING (public.app_can_access_audit_item("item_id"));

ALTER TABLE "product_lot_items" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "product_lot_items_read" ON "product_lot_items";
CREATE POLICY "product_lot_items_read" ON "product_lot_items"
  FOR SELECT TO authenticated
  USING ("business_id" IN (SELECT public.app_business_ids()));

ALTER TABLE "scrap_orders" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "scrap_orders_read" ON "scrap_orders";
CREATE POLICY "scrap_orders_read" ON "scrap_orders"
  FOR SELECT TO authenticated
  USING ("business_id" IN (SELECT public.app_business_ids()));

-- 5. Quyền cho role `authenticated`.
GRANT SELECT ON "stock_audits" TO authenticated;
GRANT SELECT ON "stock_audit_items" TO authenticated;
GRANT SELECT ON "stock_audit_item_counts" TO authenticated;
GRANT SELECT ON "product_lot_items" TO authenticated;
GRANT SELECT ON "scrap_orders" TO authenticated;

GRANT EXECUTE ON FUNCTION public.app_business_ids() TO authenticated;
GRANT EXECUTE ON FUNCTION public.app_is_owner(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.app_can_access_audit(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.app_can_access_audit_item(uuid) TO authenticated;

COMMIT;

-- F07: mỗi người đếm chỉ đọc được số đếm của chính mình qua Data API / Realtime.
--
-- Migration 20261201100000_f07_f08_realtime đã GRANT SELECT trên stock_audit_item_counts cho
-- role `authenticated`, với policy chỉ kiểm tra quyền xem đợt kiểm kê. Như vậy bất kỳ thành viên
-- nào của cửa hàng cũng đọc được số đếm của người còn lại qua Supabase client, trái với quy tắc
-- hai người đếm không được thấy số của nhau (API đã che, Data API thì chưa).
--
-- Sửa: policy chỉ cho đọc dòng của chính mình. Quyền SELECT ở mức bảng được giữ lại vì Realtime
-- cần nó để gửi event; policy mới giới hạn những dòng được gửi.
-- Backend ghi/đọc bằng role postgres (owner bảng) nên không bị ảnh hưởng.
--
-- stock_audit_item_count_images và stock_audit_item_histories* không có GRANT cho
-- `authenticated` nên client không đọc được; không cần sửa.

BEGIN;

DROP POLICY IF EXISTS "stock_audit_item_counts_read" ON "stock_audit_item_counts";
CREATE POLICY "stock_audit_item_counts_read" ON "stock_audit_item_counts"
  FOR SELECT TO authenticated
  USING (
    public.app_can_access_audit_item("item_id")
    AND EXISTS (
      SELECT 1
      FROM users u
      WHERE u.id = "counter_user_id"
        AND u.auth_user_id = auth.uid()
        AND u.status = 'ACTIVE'
    )
  );

COMMIT;

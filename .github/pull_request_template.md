<!--
PR template — abc-backend.
Điền đủ 6 mục. Mục không áp dụng ghi "Không áp dụng", đừng xoá mục.
Mục 5: dán output thật, không viết "đã test OK".
-->

## 1. Mục đích thay đổi

<!-- Vì sao cần PR này? Sửa lỗi gì, thêm năng lực gì? 1-3 câu. -->

## 2. Hạng mục / issue liên quan

- Hạng mục trong `IMPLEMENTATION_PLAN.md`: `F0x` / `MOB-xx`
- Issue: #

## 3. Những gì đã thực hiện

| Loại | Nội dung |
|---|---|
| Module | `src/modules/...` |
| Route | `POST /api/...` (method + path) |
| Prisma | có / không |

- [ ] Sửa lỗi
- [ ] Tính năng mới
- [ ] Refactor (không đổi hành vi)
- [ ] **Thay đổi API contract** → bắt buộc điền mục 6
- [ ] **Migration / đổi schema** → bắt buộc điền mục 6

## 4. Ảnh / video minh hoạ

<!-- Bắt buộc khi: endpoint trả file (DOCX/Excel/PDF), thay đổi ảnh hưởng UI, hoặc sửa báo cáo.
Nếu ảnh sẽ dùng cho báo cáo DOCX: chụp ở scale 2x để đạt >= 300 DPI tại đúng chiều rộng hiển thị. -->

## 5. Kết quả kiểm tra

```bash
npx tsc --noEmit
npm test
```

- [ ] `npx tsc --noEmit` exit 0
- [ ] `npm test` pass hết (… / …) — không còn dòng `fail N`

## 6. Rủi ro cần lưu ý

- **API contract**: field nào thêm/đổi/xoá? App Flutter và web admin dùng chung API này — đã thông báo cho ai?
- **Migration**: có cần `npm run prisma:deploy` trước khi chạy code mới? Có phá dữ liệu cũ không? Rollback thế nào?
- **Tiền tệ**: field tiền vẫn là chuỗi decimal (`"100000.00"`), không chuyển sang number?
- **Phân quyền**: route mới giữ đúng thứ tự `requireSupabaseIdentity` → `requireBusinessScope` → `requirePermission`?
- **Timeout**: timeout client vẫn lớn hơn timeout server (backend 1,5s × 2 địa chỉ, Dio 25s)?
- **Bảo mật**: có đụng `x-test-auth-id` hoặc `supabase-auth.middleware.ts` không?

## Checklist reviewer

- [ ] Không đổi `fetch` trơn trong `supabase-auth.middleware.ts`
- [ ] Không nới điều kiện `NODE_ENV !== "production"` của `x-test-auth-id`
- [ ] Không hard-code credential, không commit `.env`
- [ ] Không log dữ liệu nhạy cảm (token, mật khẩu, SĐT khách)
- [ ] Test cũ không bị sửa để "chạy cho qua"

# Ngân hàng nhận tiền theo cửa hàng

> Luồng hiện tại đã dùng [xác nhận tự động qua kết nối PayOS riêng](AUTOMATIC-STORE-PAYMENTS.md). Phần xác nhận thủ công dưới đây mô tả QR lịch sử, không còn là màn thanh toán mới.

Chủ cửa hàng mở **Doanh nghiệp & Đội ngũ → Ngân hàng nhận tiền** (`/app/business/payments`), chọn ngân hàng, nhập số tài khoản và tên chủ tài khoản, kiểm tra rồi lưu.

Tại màn bán hàng, chủ cũng có nút **Ngân hàng nhận tiền** ngay trên thanh điều hướng. Form mở tại chỗ, giữ nguyên đơn/giỏ hàng. Chọn chuyển khoản mở hộp thanh toán riêng với QR, số tiền, nội dung và xác nhận tiền nhận. Đóng hộp không hủy đơn, có thể bấm **Mở mã QR thanh toán** để tiếp tục. Nếu chưa có ngân hàng, chủ thêm ngay trong luồng này; lưu xong quay về hộp QR của đơn hiện tại.

Nhân viên không thấy mục này. API `GET/PUT /api/businesses/payment-settings` kiểm tra vai trò OWNER từ thành viên đang hoạt động trong đúng cửa hàng; quyền có thể gán và header khai vai trò không cấp quyền truy cập. Bảng `business_payment_settings` bật RLS và thu hồi quyền của `anon`/`authenticated`; không truy vấn bảng này từ trình duyệt. Nhật ký chỉ lưu BIN và bốn ký tự cuối tài khoản.

Khi chọn chuyển khoản, web gọi `POST /api/sales/orders/:id/bank-transfer`. Server chỉ dùng ngân hàng của cửa hàng hiện tại, giữ QR và nội dung chuyển khoản riêng trên đơn. Nhân viên chỉ nhận QR, số tiền và nội dung; QR chứa tài khoản nhận để ứng dụng ngân hàng quét được. Không thể giấu tài khoản khỏi người giải mã QR.

Chưa có ngân hàng thì đơn giữ nháp, không xuất kho hay ghi nhận tiền. Server ghi một yêu cầu bổ sung, hiện ở chuông của chủ cửa hàng, có liên kết đến màn thiết lập. Các lần thử tiếp theo không tạo thông báo trùng. Chuông của chủ kiểm tra lại mỗi 30 giây khi tab đang hiển thị, khi lấy focus hoặc mở danh sách; không gửi email/SMS. Lưu tài khoản sẽ giải quyết thông báo. Nhân viên bấm **Kiểm tra lại ngân hàng nhận tiền** để tạo QR.

QR được tạo tại chỗ, không gửi tài khoản đến dịch vụ ảnh bên ngoài. Danh sách ngân hàng được lấy từ `https://api.vietqr.io/v2/banks`, lọc `transferSupported = 1`, lưu snapshot trong `bank-catalog.ts` để không phụ thuộc mạng lúc bán hàng. Định dạng theo [NAPAS VietQR](https://www.kiemtrabank.com/documents/QR_Format_T%26C_v1.5.2_EN_102022.pdf).

Chuyển khoản ngân hàng hiện là xác nhận thủ công: thu ngân kiểm tra tiền thực nhận, tích xác nhận rồi bấm hoàn tất. `POST /api/sales/orders/:id/bank-transfer/confirm` yêu cầu `confirmed: true`; server kiểm tra đúng cửa hàng, thu ngân, ca mở, QR đã tạo và tồn kho trước khi ghi thanh toán/xuất kho bằng transaction. Không tự coi hiển thị QR là đã nhận tiền. Bấm lại sau thành công không ghi thêm thanh toán.

Thay đổi tài khoản chỉ áp dụng QR mới. QR đã tạo giữ nguyên tài khoản nhận để giao dịch đang thực hiện không bị đổi đích. Các giao dịch PayOS cũ đã có `payosOrderCode` tiếp tục đối soát qua PayOS; API không cho tạo giao dịch mới bằng cấu hình PayOS dùng chung. Không cần khóa PayOS để dùng ngân hàng riêng.

## Cài đặt

Áp dụng migration `20261212110000_store_bank_payments`, chạy `npm run prisma:generate`, rồi khởi động lại backend. Nếu môi trường có migration khác chưa triển khai, kiểm tra chúng trước khi dùng `npm run prisma:deploy`. Build/restart frontend để hiện màn mới.

Chưa thực hiện giao dịch ngân hàng thật. Trước khi sử dụng, chủ kiểm tra QR bằng ứng dụng ngân hàng và đối chiếu đúng ngân hàng, số tài khoản, số tiền và nội dung.

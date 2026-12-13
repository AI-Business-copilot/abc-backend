# Thanh toán tự động theo cửa hàng

Chủ cửa hàng mở **Ngân hàng nhận tiền** trên thanh bán hàng hoặc tại `/app/business/payments`, nhập ngân hàng, số tài khoản và tên chủ tài khoản. Giao diện không có ô nhập khóa hay hướng dẫn webhook. Kết nối PayOS riêng được quản lý ở backend; API cấu hình vẫn chỉ nhận thay đổi từ OWNER đang hoạt động trong đúng cửa hàng. Không gửi khóa qua chat và không đưa vào biến `VITE_*`.

Khi chưa có kết nối riêng, backend có thể dùng ba khóa `PAYOS_CLIENT_ID`, `PAYOS_API_KEY`, `PAYOS_CHECKSUM_KEY` trong `.env` để tạo yêu cầu cho đơn mới. Kết nối được lưu thành phiên bản mã hóa gắn với đơn; **chỉ trả QR/link và kích hoạt kết nối của cửa hàng sau khi phản hồi có chữ ký từ PayOS khớp chính xác BIN ngân hàng và số tài khoản mà chủ đã lưu**. Kênh `.env` thuộc tài khoản khác hoặc thiếu dữ liệu người nhận sẽ bị chặn, không hiển thị QR nhận tiền sai. Đơn đã có kết nối riêng tiếp tục dùng phiên bản đó. Mỗi cửa hàng có tài khoản nhận khác vẫn cần kênh tương ứng ở backend.

Khóa được mã hóa AES-256-GCM, ràng buộc với business ID. Bảng `business_payment_connections` bật RLS, thu hồi quyền của `anon`/`authenticated`; GET cấu hình không trả khóa. Mỗi lần cập nhật tạo phiên bản kết nối mới. Đơn đang chờ giữ phiên bản cũ để việc thay khóa/tài khoản không đổi đích thanh toán đang thực hiện. Nhật ký không chứa khóa.

## Luồng tại quầy

1. Web tạo/khôi phục yêu cầu PayOS bằng kết nối của đúng cửa hàng. Mã giao dịch và phiên bản kết nối được lưu trước khi gọi bên ngoài để phục hồi khi mất phản hồi.
2. Khách quét QR. Nhân viên không thấy checkbox nhận đủ tiền hoặc nút hoàn tất thủ công.
3. Web tự gọi `POST /api/sales/orders/:id/bank-transfer/check` mỗi 5 giây khi tab hiển thị và khi lấy focus. Server kiểm tra chữ ký, mã giao dịch, tổng tiền, `PAID`, `amountPaid` đủ và `amountRemaining = 0` từ PayOS.
4. Server hoàn tất đơn, ghi payment và xuất kho trong transaction hiện có. Lần kiểm tra/webhook lặp không ghi nhận hai lần. Web nhận `completed: true`, tải lại hóa đơn và gọi in nếu **Tự in bill sau thanh toán** đang bật. Chống gọi in lặp dùng cơ chế receipt hiện có. Chrome thường vẫn có thể yêu cầu chọn máy in; việc in giấy cần trình khởi chạy/máy in đã cấu hình.

Nếu chuyển thiếu tiền, đơn giữ nháp và QR toàn bộ số tiền được ẩn để tránh khách trả lại toàn bộ. Nếu đã xác minh đủ tiền nhưng ca đóng, thiếu tồn hoặc khuyến mãi không còn hợp lệ, đơn giữ nháp và hiện thông báo cần xử lý cho chủ; không yêu cầu khách chuyển thêm. Mất kết nối không được coi là thanh toán thành công.

Nếu mất phản hồi chứa QR, web có thể mở link PayOS đã được xác minh và tiếp tục tự kiểm tra giao dịch. Return URL chỉ điều hướng, không phải bằng chứng nhận tiền.

## Nhận thông báo khi POS đóng

Đặt `PAYOS_WEBHOOK_BASE_URL` thành tiền tố HTTPS công khai, ví dụ `https://api.example.vn/api/payments/payos/webhook`. Backend trả địa chỉ webhook tương ứng với phiên bản kết nối qua API cấu hình được bảo vệ; quản trị viên dùng địa chỉ đó cho kênh PayOS. Địa chỉ kỹ thuật này không hiển thị trong form ngân hàng.

Endpoint `POST /api/payments/payos/webhook/:businessId/:connectionId` kiểm tra HMAC bằng checksum key của đúng phiên bản, chỉ tìm đơn khớp cửa hàng + phiên bản + mã PayOS, rồi gọi API PayOS để xác minh trước khi hoàn tất. Không tin trực tiếp số tiền/trạng thái trong payload. Webhook kiểm tra đăng ký không khớp đơn được xác nhận tiếp nhận mà không thay đổi dữ liệu đơn.

Chưa cấu hình webhook công khai thì tự xác nhận hoạt động khi màn thanh toán đang mở. Trình duyệt đã đóng không thể tự in giấy; cần mở lại hóa đơn để in nếu thanh toán được webhook xử lý trong lúc POS đóng.

## Xung đột giao dịch

`atomic()` thử lại toàn bộ transaction đã rollback tối đa ba lần, có khoảng chờ ngắn, cho `P2034` và các dạng driver adapter bọc `40001`/`40P01`/`TransactionWriteConflict`. Bao gồm lỗi xảy ra ở COMMIT. Không tự lặp lỗi timeout mạng hoặc kết quả commit chưa rõ. Xung đột kéo dài trả 409 thay vì 500. Khi PayOS đã trả dữ liệu QR được xác minh nhưng commit DB xung đột, cùng lần gọi giữ lại phản hồi đó cho lần thử lại để không tạo link mới hoặc làm mất QR.

## Triển khai và kích hoạt

- Áp dụng migration `20261213090000_automatic_store_payments`, chạy `npm run prisma:generate`, build và khởi động lại backend.
- Đặt `PAYMENT_CREDENTIALS_KEY` là 32 byte ngẫu nhiên mã hóa base64. Giữ ổn định và sao lưu cùng cấu hình; thay khóa này sẽ không đọc được các kết nối cũ. Workspace phát triển đã tạo khóa tại `.env`, không ghi vào repository.
- `PAYOS_RETURN_URL` và `PAYOS_CANCEL_URL` trỏ đến frontend; đây là URL điều hướng chung, không phải cấu hình người nhận tiền.
- Backend cần được gán bộ khóa PayOS thật cho đúng cửa hàng. Code và migration không tự đăng ký/kích hoạt kênh thanh toán. Chưa thực hiện giao dịch ngân hàng thật khi phát triển tính năng này.

QR thủ công cũ đã hiển thị cho khách không tự chuyển thành một giao dịch PayOS mới: khách có thể đã trả theo nội dung cũ. Màn này hiện yêu cầu đối soát và không yêu cầu khách chuyển lại. Endpoint xác nhận thủ công cũ chỉ dành cho OWNER để xử lý dữ liệu lịch sử; không dùng trong luồng mới.

Nguồn tích hợp: [PayOS API](https://payos.vn/docs/api/), [chữ ký thông báo](https://payos.vn/docs/tich-hop-webhook/kiem-tra-du-lieu-voi-signature/).

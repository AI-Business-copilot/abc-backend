# Chuyển khoản PayOS tại quầy

> Luồng đơn mới đã chuyển sang [ngân hàng riêng theo cửa hàng](STORE-BANK-PAYMENTS.md). Cấu hình PayOS chung bên dưới chỉ phục vụ khôi phục/đối soát giao dịch cũ đã có mã; không tạo giao dịch mới.

Cấu hình trong `abc-backend/.env` (mẫu có sẵn trong `.env.example`):

```dotenv
PAYOS_CLIENT_ID=
PAYOS_API_KEY=
PAYOS_CHECKSUM_KEY=
PAYOS_RETURN_URL=http://localhost:5173
PAYOS_CANCEL_URL=http://localhost:5173
PAYOS_SESSION_RETURN_URL=http://localhost:5173/vehicle-exit
PAYOS_SESSION_CANCEL_URL=http://localhost:5173/vehicle-exit
PAYOS_MONTHLY_RETURN_URL=http://localhost:5173/user/my-monthly-subscriptions
PAYOS_MONTHLY_CANCEL_URL=http://localhost:5173/user/my-monthly-subscriptions
```

Điền ba khóa từ kênh thanh toán PayOS. Khởi động lại backend sau khi sửa `.env`. Các khóa chỉ nằm ở backend, không dùng tiền tố `VITE_`. Để trống khóa thì web hiển thị PayOS chưa cấu hình và khóa nút tạo QR. Trong `.env` viết URL bình thường như `http://localhost:5173`, mỗi biến một dòng.

| Nhóm | URL được dùng |
| --- | --- |
| Bán hàng (`sale`, mặc định) | `PAYOS_RETURN_URL`, `PAYOS_CANCEL_URL` |
| Phiên (`session`) | `PAYOS_SESSION_RETURN_URL`, `PAYOS_SESSION_CANCEL_URL` |
| Theo tháng (`monthly`) | `PAYOS_MONTHLY_RETURN_URL`, `PAYOS_MONTHLY_CANCEL_URL` |

Client PayOS giữ nguyên đường dẫn, query và hash của các URL được cấu hình. Với bán hàng, thêm query `payosSaleId` để frontend đưa thu ngân về đúng `/sales/:orderId` kể cả khi URL quay về là trang chủ. Đây chỉ là điều hướng; backend vẫn tự kiểm tra giao dịch, không tin trạng thái trên URL. Link cũ trả trực tiếp về `/sales/:orderId` vẫn dùng được.

Các URL `SESSION` và `MONTHLY` là tùy chọn, để trống sẽ dùng URL chung tương ứng. Chỉ dùng khi code gọi client với nhóm `session` hoặc `monthly`. Dự án hiện chỉ nối luồng bán hàng; chưa có chức năng phiên gửi xe, đăng ký tháng hay các màn `/vehicle-exit` và `/user/my-monthly-subscriptions`. Việc khai báo URL không tạo các chức năng này.

Áp dụng migration trước khi chạy phiên bản mới:

```powershell
npm --prefix abc-backend run prisma:generate
npm --prefix abc-backend run prisma:deploy
```

Web: chọn **Chuyển khoản → Tiếp tục chuyển khoản** để lưu nháp, sau đó **Tạo / khôi phục mã QR chuyển khoản**. Khách quét QR hoặc mở trang PayOS. Bấm **Kiểm tra & hoàn tất đơn** sau khi chuyển. Backend kiểm tra chữ ký, mã giao dịch, đúng tổng tiền, trạng thái `PAID`, `amountPaid` đủ và `amountRemaining = 0`; tham số trên return URL không chứng minh đã thanh toán. Ghi thanh toán, xuất kho và hoàn tất đơn dùng transaction hiện có.

API đều yêu cầu `orders.read`, `orders.create`, đúng cửa hàng và đúng thu ngân:

| API | Chức năng |
| --- | --- |
| `GET /api/sales/orders/:id/payos` | Xem cấu hình, QR/link và trạng thái; không ghi thanh toán |
| `POST /api/sales/orders/:id/payos` | Tạo hoặc khôi phục yêu cầu cùng mã đã lưu |
| `POST /api/sales/orders/:id/payos/confirm` | Xác minh rồi hoàn tất; gọi lại sau thành công không ghi thêm |

Yêu cầu PayOS tồn tại sẽ chặn thu tiền mặt và hủy đơn nếu còn chờ, đã nhận tiền hoặc chưa xác định được trạng thái. Hủy đơn nháp sẽ hủy link PayOS trước nếu chưa nhận tiền. Link đã hủy/hết hạn và chưa nhận tiền cho phép thanh toán tiền mặt; muốn chuyển khoản lại thì hủy nháp và tạo đơn mới. Trường hợp tạo link bị timeout, khôi phục dùng cùng mã đã lưu để tránh tạo giao dịch khác; nếu mất phản hồi chứa QR thì dùng link trang PayOS để thanh toán.

PayOS chỉ nhận số nguyên dương VND; tổng tiền có phần lẻ bị từ chối. Đơn miễn phí vẫn hoàn tất theo luồng hiện có. Đơn nháp không giữ kho; nếu đã nhận tiền nhưng tồn/khuyến mãi/ca không còn hợp lệ, đơn được giữ nháp để đối soát, không yêu cầu khách trả thêm. Giữ ca gốc mở đến khi xử lý xong.

Hiện dùng kiểm tra API từ web, chưa đăng ký webhook; cần quay lại đơn và bấm hoàn tất nếu đã đóng trang. Ứng dụng Flutter chưa có màn QR PayOS. API thanh toán thủ công cũ vẫn dùng được khi chưa cấu hình PayOS và đơn chưa có yêu cầu PayOS; khi đã cấu hình đủ, backend yêu cầu PayOS xác nhận cho chuyển khoản.

Chưa kiểm tra giao dịch thật do các khóa còn trống. Trước khi dùng thực tế, kiểm tra bằng tài khoản PayOS của bạn: tạo/khôi phục QR, thanh toán thiếu/đủ, refresh, quay lại từ PayOS, bấm hoàn tất hai lần, hết hạn/hủy và đối chiếu đơn/payment/ledger.

Tài liệu tích hợp: [PayOS API](https://payos.vn/docs/api/), [kiểm tra chữ ký](https://payos.vn/docs/tich-hop-webhook/kiem-tra-du-lieu-voi-signature/).

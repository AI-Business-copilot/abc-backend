# Cửa hàng demo

Bộ script tạo một cửa hàng demo có cả mỹ phẩm (quản lý theo lô, hạn dùng) và thời trang (không theo lô). Mọi dữ liệu
đi qua đúng các service của ứng dụng: mở ca, nhập hàng, bán, trả hàng, cách ly, hủy, kiểm kê, chi phí, trả lương và phân
tích AI hằng tuần. Không có dòng nào được ghi thẳng vào sổ kho hay sổ tiền.

## Chạy

1. Tạo một cửa hàng mới, sạch (chưa có sản phẩm, đơn, ca), rồi lấy `business_id` của nó.
2. Bật dịch vụ dự báo (abc-ml) để các lần phân tích AI có dự báo.
3. Chạy sau 7 giờ 15 sáng (giờ Việt Nam):

```bash
npm run demo:run -- --business <business_id>            # mặc định 100 ngày lịch sử, seed 2026
npm run demo:verify -- --business <business_id>         # chỉ đọc: kiểm tra trước khi demo
```

`demo:run` tự tạo dữ liệu nền: đừng chạy `demo:base` trước, vì khi đó cửa hàng đã có sản phẩm và `demo:run` sẽ từ chối.

`--days` (60–200) đổi độ dài lịch sử, `--seed` đổi bộ số ngẫu nhiên. Cùng seed thì ra cùng câu chuyện. Một lần chạy mất
khoảng 5–6 giờ, vì mỗi đơn đi qua service thật trên database từ xa (mỗi truy vấn khoảng 0,2 giây).

## Nối tiếp tới hôm nay (sáng ngày demo)

Dữ liệu chạy từ hôm trước sẽ có "hôm nay" là ngày hôm trước. Sáng ngày demo, sau 7 giờ 15, chạy:

```bash
npm run demo:run -- --business <business_id> --extend
npm run demo:verify -- --business <business_id>
```

Lệnh này hoàn tất nốt ngày đã dừng (bán buổi chiều, trả nhà cung cấp, đóng ca), chạy các ngày ở giữa, rồi bán buổi sáng
hôm nay và chạy phân tích AI. Mỗi ngày mất khoảng 3–5 phút. Câu chuyện giữ mốc ngày của lần tạo: lô "hết hạn hôm qua" khi
tạo thì giờ đã hết hạn vài ngày. Vì vậy nên tạo cửa hàng chính thức 1–2 ngày trước buổi demo.

Script từ chối chạy trên cửa hàng đã có dữ liệu. Nếu chạy hỏng giữa chừng, tạo cửa hàng sạch khác rồi chạy lại.

`npm run demo:base -- --business <id> [--at YYYY-MM-DD]` (không cần cho một lần chạy đầy đủ) chỉ tạo dữ liệu nền (nhân viên, danh mục, sản phẩm, SKU, nhà cung
cấp, chính sách trả hàng, bảng giá). Chạy lại thì chỉ thêm phần còn thiếu.

## Thời gian

Mọi ngày trong kịch bản tính tương đối theo ngày chạy (hôm nay là ngày 0), nên chạy ngày nào cũng ra cùng một câu chuyện.
Script đặt đồng hồ của tiến trình về từng thời điểm trong quá khứ trước khi gọi service, nên `created_at`, ngày bán, ngày
nhập đều đúng ngày mô phỏng. Vài truy vấn hỏi giờ của database (`NOW()`) đọc qua `src/shared/dates/demo-clock.ts`. Chỉ
script này bật nó; server chạy bình thường vẫn dùng giờ của database như cũ.

Hôm nay có các đơn từ 7 giờ đến 15 phút trước lúc chạy, và ca vẫn mở.

## Câu chuyện (T = hôm nay)

Mỹ phẩm, theo lô:
- Tẩy trang: lô hạn T+40 đã qua mốc xử lý từ T−5, trả được nhà cung cấp ngay bây giờ.
- Sữa rửa mặt: lô hạn T−18 bị cách ly ở T−47 và trả nhà cung cấp ở T−36 (lỗ). Lô hạn T+28 cách ly hôm qua, chờ cửa sổ trả
  mở ở T+8.
- Toner (nhà cung cấp không nhận trả): lô hạn T−4, nhân viên lập phiếu hủy ở T−3, chủ duyệt ở T−2.
- Mặt nạ: lô hết hạn T−2 có phiếu hủy chờ duyệt. Lô hạn T+48 có nguy cơ bán không kịp.
- Kem dưỡng ẩm: lô hết hạn hôm qua, chưa ai xử lý.
- Xịt khoáng: trả nhà cung cấp ở T−4, đang xả hàng 45% nên bán dưới giá vốn.
- Kem dưỡng đêm: giá nhập tăng qua ba lần nhập. Serum: có nhà cung cấp khác chào giá rẻ hơn.
- Dầu gội: sản phẩm mới, bán từ T−18.
- Kiểm kê nhóm "Dưỡng da" ở T−7: thiếu 2 chai serum, thiếu 1 và hỏng 1 hũ kem dưỡng đêm.

Thời trang, không theo lô:
- Áo thun bán chạy nhất, size L bán nhiều nhất.
- Hoodie tăng nhu cầu từ T−40, có đơn mua đang về (dự kiến T+2).
- Sơ mi hết hàng từ T−5 (một văn phòng mua hết số còn lại lúc mở cửa), đơn mua trễ hẹn (dự kiến T−2, chưa về).
- Quần jean có đơn mua nháp tạo hôm qua.
- Áo khoác gió bán 2 cái đầu kỳ rồi đứng, gây tồn vốn.
- Nón giảm 30% từ T−20 nên biên lãi mỏng. Sneaker giảm nửa nhu cầu từ T−30.

Tiền và nhân sự:
- Mỗi tháng: tiền thuê 8 triệu vào ngày 1; điện nước và internet vào ngày 5 (chuyển khoản).
- Hai nhân viên nhận lương vào ngày 5. Mỗi thứ Hai có một khoản chi nhỏ trong ca.
- Mỗi thứ Năm có một khách trả hàng, sáng nay cũng có một khách trả.
- Ngày đôi gần nhất (ví dụ 11/11) có giảm giá 10% toàn cửa hàng.
- Hàng nhập đầu kỳ được trả bằng vốn chủ nạp vào két. Từ đó phiếu nhập được trả bằng tiền mặt trong ca sau khoảng một
  tuần, nên công nợ còn lại là hàng của tuần gần nhất. Cuối ngày giữ 2 triệu trong két, phần còn lại nộp ngân hàng.

Hai nhân viên demo có tài khoản Supabase Auth (mỗi user phải có) được tạo qua Admin API của dự án. Tài khoản dùng email đuôi
`.invalid` và không có mật khẩu, nên không ai đăng nhập được. Họ chỉ có để phiếu hủy và kiểm kê có người làm thật. Khi dọn
dữ liệu demo, xóa cả hai tài khoản này trong Supabase Auth.

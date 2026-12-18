# Thiết lập giá chung

Nút **Thiết lập giá chung** ở thanh hành động của danh sách Sản phẩm. Phạm vi là toàn cửa hàng, không phụ thuộc bộ lọc hay trang danh sách đang xem. Số lượng được đếm theo mã mặt hàng (biến thể).

## Cách dùng màn hình chung

- Màn chính gồm tự đặt giá từng món hoặc cộng phần trăm trên tiền nhập. Tỷ lệ trên giá bán nằm trong phần nâng cao. Tiền nhập không phải một giá trị nhập chung; mỗi mã tự lấy căn cứ riêng và hiển thị nguồn khi xem trước.
- Thiết lập chung theo phần trăm và tự đặt giá luôn làm tròn lên bội số 5.000đ. Ví dụ 2.000đ, 3.000đ, 4.000đ → 5.000đ; 6.000đ, 7.000đ → 10.000đ; 130.769,23đ → 135.000đ; 146.153,85đ → 150.000đ. Giá đã tròn 5.000đ giữ nguyên. Quy tắc dùng Decimal khi tính và lưu giá thực tế, không chỉ đổi định dạng hiển thị.
- Khi mở màn chung, các cấu hình tự đặt giá/Markup/Margin được chuyển sang luôn lên 5.000đ ở bản đang chỉnh. Backend cũng chuẩn hóa quy tắc này khi xem trước/lưu. Cấu hình trong cơ sở dữ liệu và giá đang bán chỉ thay đổi khi chủ lưu/áp dụng. Cấu hình cũ theo nhà cung cấp/chi phí và các thiết lập riêng vẫn được giữ nguyên.
- Với “Tôi tự đặt giá từng món”, xem trước lấy giá đang bán để làm tròn, không tính lại lợi nhuận từ tiền nhập. Món thiếu tiền nhập hoặc giá vốn bằng 0 vẫn làm tròn được. Chỉ lưu cách tính giữ giá cũ; chọn áp dụng giá đã xem trước mới ghi giá mới cùng nhật ký. Nhận hàng/báo giá không tự đổi giá của chế độ này.
- Nhà cung cấp, chi phí cố định và phí bán hàng được điều chỉnh tại thiết lập riêng từng món. Không cho tạo mới các cách này ở cấp cửa hàng. Cấu hình chung loại này đã lưu trước đây vẫn được giữ và vận hành; màn chung hiển thị chỉ đọc, không tự đổi hoặc sao chép thành ngoại lệ. Backend vẫn đọc/xem trước được cấu hình cũ không thay đổi.
- Tỷ lệ trên tiền nhập và tỷ lệ trên giá bán dùng mẫu số khác nhau; khi đổi cách tính, chủ cửa hàng phải nhập lại tỷ lệ.
- Số mã trong phạm vi dùng chung khác số mã thực sự đổi giá. Xem trước tách các nhóm: đổi giá, giữ giá, đặt riêng, thiếu tiền nhập/0đ, cần xem xét và không tính được vì lý do khác.
- Bộ lọc/tìm kiếm kết quả chỉ phục vụ đối chiếu; thao tác áp dụng vẫn xử lý toàn bộ mã có trạng thái đổi giá trên toàn cửa hàng.
- Màn chung và từng món báo lỗi ngay dưới ô nhập khi có số âm, chữ/ký hiệu, quá 12 chữ số thập phân hoặc vượt giới hạn backend. Ô nhập giữ nguyên nội dung sai để người dùng sửa, kể cả khi dán hoặc chỉ mới nhập dấu trừ.
- Không gọi API lưu/xem trước khi biểu mẫu có lỗi. Lãi trên giá bán và từng tỷ lệ phí phải nhỏ hơn 100%; tổng phí và lãi phải nhỏ hơn 100%; chiết khấu được từ 0 đến 100%. Tính tỷ lệ từ giá mẫu yêu cầu giá nhập lớn hơn 0 và giá bán không thấp hơn giá nhập. Các kiểm tra frontend dùng số nguyên có hệ số để không làm sai giới hạn thập phân; kiểm tra backend được giữ nguyên.

## Triển khai

Áp dụng migration `20261218100000_store_selling_price_policy` sau migration chính sách giá từng SKU bằng quy trình triển khai cơ sở dữ liệu của dự án. Migration chỉ thêm bảng cấu hình, không cập nhật giá hoặc dữ liệu sản phẩm cũ. Cập nhật Prisma Client theo quy trình build của dự án khi schema thay đổi.

Chưa có bảng mới: các thiết lập riêng vẫn hoạt động như trước, màn thiết lập chung trả thông báo cần cập nhật cơ sở dữ liệu. Chưa lưu thiết lập chung: không thay đổi cách xử lý các SKU hiện có.

## Phạm vi thay đổi

- Giá từng SKU ưu tiên thiết lập riêng, sau đó mới lấy thiết lập chung. Không sao chép cấu hình chung thành cấu hình riêng; SKU mới tự kế thừa.
- Chỉ lưu cách tính không đổi giá bán hiện tại. Cách tính mới dùng trong các sự kiện nhận hàng/báo giá hiện có; không sửa luồng mua, thanh toán, bán hàng hay tồn kho.
- Đổi giá ngay phải xem trước. Backend tính lại toàn bộ kết quả và đối chiếu digest trước khi ghi; thay đổi toàn bộ cùng nhật ký nằm trong một transaction.
- Xem trước theo công thức dùng tiền nhập theo phiếu nhận gần nhất, cùng cơ sở tính trên màn từng SKU; chưa có phiếu thì dùng giá vốn hiện tại. Giá nhập 0 hoặc không tính được được giữ nguyên khi tính theo phần trăm. Chế độ tự đặt giá dùng giá đang bán làm căn cứ làm tròn, giá bán 0 giữ nguyên 0. Không lấy báo giá làm giá đã thực nhận.
- Nếu giá tính theo thiết lập chung thấp hơn tiền nhập/giá vốn làm căn cứ (ví dụ làm tròn món giá thấp về 0đ), xem trước giữ giá cũ và báo cần xem xét. Không tự nâng giá, đổi công thức hoặc tự áp dụng giá này khi cập nhật hàng loạt.
- Với sự kiện nhận hàng/báo giá dùng thiết lập chung, trường hợp dưới giá làm căn cứ được chuyển sang đề xuất chờ duyệt ngay cả khi đã bật tự động. Chỉ chủ cửa hàng lựa chọn áp dụng rõ ràng mới được ghi giá đó. Cách tính và hành vi tự động của các thiết lập riêng không thay đổi.
- Món có thiết lập riêng hoặc ngừng kinh doanh không bị đổi giá hàng loạt. Giá nhà cung cấp trong màn xem trước chỉ tính theo tỷ lệ dự phòng; giá đề xuất mới vẫn qua luồng báo giá hiện có.
- Dùng lại thiết lập chung chỉ xóa ngoại lệ của SKU, ghi nhật ký và giữ nguyên giá đang bán. Thiết lập của SKU khác không thay đổi.
- Quyền tài chính/quản lý sản phẩm và kiểm tra chủ cửa hàng ở backend áp dụng cho các thao tác mới. Phạm vi cửa hàng lấy từ phiên xác thực.

Không chạy migration, generate, build, test hay ứng dụng trong phiên chỉnh sửa theo yêu cầu của người dùng.

# Nhập tồn đầu kỳ từ Excel

## Luồng sử dụng

1. Vào trang **Phiếu kiểm kê & nạp tồn** → bấm **Nhập Excel**.
2. Chọn file `.xlsx` (tối đa 5 MB, tối đa 500 dòng SKU).
3. Backend đọc file, đối chiếu SKU/biến thể, lô, ngày sản xuất, hạn sử dụng và giá vốn.
4. Backend tạo phiếu **DRAFT**.
5. Frontend mở lại màn hình nạp tồn với phiếu vừa tạo để người dùng xem, sửa và bấm **Lưu & Áp dụng**.

Endpoint: `POST /api/inventory/opening-sheets/import`
- Permission: `inventory.receive`
- Multipart field: `file`
- Tùy chọn: `apply=true` để áp dụng ngay, `note` để ghi chú phiếu.
- Mặc định không truyền `apply` → chỉ tạo phiếu nháp.

## Cột trong file

File có thể có nhiều sheet. Backend tự chọn sheet có cột **Mã SKU** (hoặc **Mã biến thể**) và **Số lượng**, ưu tiên sheet tên `Nhap ton dau ky` / `Nạp tồn đầu kỳ`.

Các cột được nhận diện theo alias, không phân biệt dấu/hoa thường:

| Trường | Alias gợi ý |
|---|---|
| SKU | `Mã SKU`, `SKU`, `Mã hàng` |
| Biến thể | `Mã biến thể`, `Variant ID` |
| Số lượng | `Số lượng`, `SL`, `Quantity`, `Tồn đầu kỳ` |
| Giá vốn | `Giá vốn`, `Đơn giá`, `Giá nhập` |
| Số lô | `Số lô`, `Mã lô`, `Lot` |
| Ngày sản xuất | `Ngày sản xuất`, `NSX` |
| Hạn sử dụng | `Hạn sử dụng`, `HSD`, `Expiry date` |

## Quy tắc kiểm tra

- Mỗi dòng phải có **Mã SKU** hoặc **Mã biến thể**.
- Dòng không có số lượng hoặc số lượng `0` được bỏ qua (dùng cho dòng mẫu).
- Số lượng phải là số nguyên dương.
- SKU có `hasLotTracking = true` bắt buộc nhập **Số lô**, **Ngày sản xuất**, **Hạn sử dụng**; hạn sử dụng phải bằng hoặc sau ngày sản xuất.
- SKU không theo dõi lô: bỏ qua số lô/ngày nếu có.
- Không cho trùng cùng một SKU + cùng số lô trong một file.
- Giá vốn để trống → lấy `costPrice` hiện tại của biến thể.
- Ngày nhận `YYYY-MM-DD`, `DD/MM/YYYY`, `YYYYMMDD`, số serial Excel hoặc ô Date của Excel.

## Lưu ý

- Phiếu nạp tồn **cộng thêm** vào tồn hiện tại, không ghi đè.
- Phiếu đã áp dụng không thể quay lại trạng thái nháp.
- File mẫu lot-aware: `nap-ton-dau-ky-shine67.xlsx` ở thư mục gốc dự án.

# Đơn vị mua và số lượng tồn kho

Đơn đặt mua, nhận hàng và sửa phiếu hỗ trợ quy đổi trên từng dòng. Danh mục NCC lưu quy cách mua mặc định cho từng cặp NCC–SKU; số sản phẩm mỗi đơn vị mua là số nguyên chính xác, không phải trung bình. Quy cách thùng/hộp độc lập với lô sản xuất và hạn sử dụng. `supplyPrice` vẫn là giá cơ sở cho tồn kho và dự báo; `packSize` và cấu trúc quản lý lô không thay đổi.

## Quy cách mặc định của nhà cung cấp

- `SupplierProduct.purchaseUnit`, `unitsPerPurchase`, `purchasePrice` phải cùng có giá trị hợp lệ hoặc cùng null. Ví dụ Thùng, 12, 1500000 tương ứng giá cơ sở `supplyPrice = 125000.00`.
- Backend tính giá cơ sở bằng Decimal, làm tròn HALF_UP đến 2 số lẻ. Nếu client gửi cả `supplyPrice`, giá này phải khớp. Giá mua nguyên thùng được giữ chính xác, kể cả khi chia giá cơ sở bị lẻ.
- Excel chỉ cần thêm cột `Số sản phẩm mỗi lô` (alias của `unitsPerPurchase`); tên mặc định là Lô, có thể thêm cột `Đơn vị mua` để dùng tên Thùng/Hộp. FE yêu cầu chọn giá trong file theo sản phẩm (`priceBasis=base`, mặc định) hay thùng/lô (`purchase`). Digest bảo vệ cả cách hiểu giá. Quy cách trống xóa mặc định, không có cột quy cách giữ thiết lập hiện có. Client cũ không gửi priceBasis vẫn được đọc theo hợp đồng cũ: có mapping purchaseUnit thì giá là giá thùng, còn lại giá cơ sở.
- Chọn SKU trong form đặt mua hoặc tạo đơn từ danh sách SKU NCC đều dùng quy cách mặc định, giá mua và lượng nguyên đơn vị mua nhỏ nhất thỏa mức tối thiểu/bội số cơ sở. Có thể chọn mua lẻ hoặc khai báo quy cách khác cho đơn đó.
- Form nhận hàng dùng snapshot của đơn mua, không đọc lại quy cách mới của danh mục. Kiện trộn SKU nằm trong phần nâng cao.

## Hợp đồng dữ liệu

- `orderedQty`, `receivedQty`, `remainingQty`, ledger và tồn kho luôn tính theo đơn vị cơ sở của SKU.
- Mua theo đơn vị cơ sở: gửi lượng và giá như trước, bỏ bốn trường quy cách hoặc để cả bốn null.
- Mua theo quy cách: gửi đầy đủ `purchaseUnit`, `purchaseQty`, `unitsPerPurchase`, `purchasePrice`. PO có thể thêm cặp `extraQty` và `extraPrice` cho hàng lẻ đi kèm. Lượng cơ sở = lượng thùng/lô × hệ số + lượng lẻ. Giá cơ sở của thùng/lô = giá mua / hệ số, làm tròn HALF_UP đến 2 số lẻ; giá lẻ lưu riêng. Nếu gửi cả lượng/giá cơ sở, backend kiểm tra chúng khớp quy đổi.
- Tổng tiền dòng PO = `purchaseQty × purchasePrice + extraQty × extraPrice`. Cho phép purchaseQty = 0 nếu có lượng lẻ dương. Hai trường hàng lẻ phải cùng null hoặc cùng có giá trị hợp lệ, không dùng trên PO thuần đơn vị cơ sở.
- Nhận hàng có nút Thêm hàng lẻ ngay dưới số thùng/lô. FE gửi hai thành phần thành hai dòng chung `poItemId` trong cùng một payload/phiếu nhận; cùng thông tin lô sản xuất. Backend cộng tổng số lượng để kiểm tra còn thiếu và ghi kho, ledger, công nợ trong một transaction. Không nhân ngược giá cơ sở đã làm tròn để tính tiền thùng.
- `purchaseGroup` là nhãn tùy chọn để gom các SKU trong một kiện. Mỗi dòng chỉ chứa một SKU. Giá mỗi đơn vị mua trên dòng là phần giá phân bổ cho SKU đó; tổng các phần là giá kiện. Người dùng kiểm tra phân bổ, hệ thống không tự đoán cơ cấu size/màu hoặc chia đều giá.
- Ví dụ: 2 kiện, mỗi kiện 5 áo S và 8 áo M: hai dòng với purchaseQty = 2, unitsPerPurchase = 5 và 8; số tồn tăng 10 áo S và 16 áo M. Dùng cùng purchaseGroup để nhận diện nhóm.
- Quy cách được lưu ngay trên chứng từ; đơn cũ không bị diễn giải lại theo danh mục mới.
- Một phiếu nhận có thể dùng quy cách khác đơn mua hoặc nhận sản phẩm lẻ. Đối chiếu phần còn thiếu luôn dùng lượng cơ sở. Chia nhiều lô bằng nhiều dòng cùng poItemId, mỗi dòng ghi đúng lượng và giá thực tế.
- Chọn quy cách khác giữ giá hiện tại và tự quy đổi theo hệ số mới bằng số nguyên xu, làm tròn HALF_UP. Giá gốc cả thùng được dùng trực tiếp, không nhân ngược giá cơ sở đã làm tròn. Người dùng vẫn có thể ghi đè bằng giá thỏa thuận; đổi hệ số sau đó không ghi đè giá tự nhập. Chuyển về mua lẻ khôi phục lượng/giá trước đó; quy cách mặc định điền sẵn giá đã khai báo. Không dùng giá cả thùng làm giá một sản phẩm.
- Quần áo theo SKU màu/size và có thể không theo dõi lô. Mỹ phẩm bật quản lý lô khi cần: số lô và hạn dùng vẫn được kiểm tra độc lập với quy cách mua.
- File danh mục NCC là báo giá, không tạo phiếu nhận hàng hay tồn kho. Cột đơn vị tính là đơn vị tồn; cột đơn vị mua và số sản phẩm mỗi đơn vị mua khai báo riêng. Với SKU đã có, quy cách phải tính theo đơn vị tồn kho thực tế.
- Trả NCC tiếp tục nhận lượng theo đơn vị cơ sở và giá trả mỗi đơn vị cơ sở; hàng đã nhập bằng thùng vẫn được trả lẻ. Không truyền số thùng vào returnQty.

## Triển khai

Migration `20261130010000_purchase_units` bổ sung snapshot nullable vào dòng PO/phiếu nhận và thay biểu thức cột subtotal sinh tự động. Các dòng cũ giữ nguyên lượng/giá/giá trị; không đoán quy cách lịch sử. ProductLot/ProductLotItem và InventoryBalance không thay đổi.

Migration `20261130020000_supplier_purchase_defaults` thêm ba cột nullable vào `supplier_products`, cùng CHECK kiểm tra đủ bộ, hệ số dương, giá không âm và giá cơ sở khớp quy đổi. Danh mục cũ tiếp tục mua lẻ cho đến khi được khai báo quy cách. Áp dụng migration trước khi chạy backend đã generate client mới.

Migration `20261130030000_purchase_order_extra_units` thêm extra_qty/extra_price vào PO, cập nhật CHECK và subtotal sinh tự động. Dữ liệu cũ giữ nguyên lượng, giá và thành tiền. Script `node scripts/apply-purchase-order-extra-units.cjs` kiểm tra trạng thái, thêm `--apply` để áp dụng riêng migration sau kiểm tra đích. Script dùng transaction, checksum và đối chiếu fingerprint số lượng/giá/thành tiền toàn bộ dòng cũ trước khi commit.

Nếu database có lịch sử khác checkout, script `node scripts/apply-supplier-purchase-defaults.cjs` chỉ kiểm tra trạng thái; thêm `--apply` để áp dụng riêng migration này sau khi đã kiểm tra đích triển khai. Script dùng transaction, kiểm tra checksum, giữ nguyên các dòng hiện có và ghi `_prisma_migrations`; dừng nếu gặp trạng thái áp dụng dở hoặc schema không khớp.

Đối chiếu lịch sử migration của database với repo trước khi triển khai; tài liệu mua hàng hiện có ghi nhận lịch sử remote khác repo. Áp dụng migration mới theo quy trình triển khai database đã kiểm tra trước khi chạy backend mới, rồi generate Prisma Client. Không áp dụng toàn bộ migration pending hoặc chạy lại migration dựng lại lô cũ một cách tự động.

```powershell
npm run prisma:deploy
npm run prisma:generate
npm run build
```

Kiểm thử tập trung: purchases-write, purchases-drafts, purchases-correction, purchases-lifecycle và purchases. Test PostgreSQL trong `tests/purchase-units.postgres.test.cjs` dùng riêng biến `PURCHASE_UNITS_TEST_DATABASE_URL`, chạy trên bảng tạm của kết nối rồi rollback.

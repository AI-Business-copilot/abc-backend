# Kế hoạch seed lại "Shop Mỹ Phẩm MIMI"

Mục tiêu: chỉ seed thêm **một lần** mà lần phân tích AI cuối có đủ hệ số đạt (READY) và kịch bản dữ liệu đầy đủ cho demo.
Lập ngày 2026-12-18, sau lần seed 2059. Làm sau khi xong phần UX/UI trợ lý kinh doanh.

## 1. Hiện trạng (seed 2059, chạy 2026-12-18)

- 200 ngày từ 2026-06-01, 4.893 đơn, 24 lần phân tích; `demo:verify` báo "Sẵn sàng demo".
- Lần phân tích cuối (đo tới 2026-12-17) có 5 hệ số đạt:
  - khuyến mãi chung 0.87;
  - nhóm khuyến mãi UP 0.84;
  - dịp mua sắm, giai đoạn trước dịp, nhóm STRONG_UP 1.597;
  - dịp mua sắm, giai đoạn sau dịp, nhóm UP 0.788;
  - khuyến mãi trùng dịp mua sắm (PROMO_EVENT shopping_day) 1.368.
- Chưa đạt:
  - **thứ trong tuần** (WEEKDAY): kiểm tra 0.115 → 0.117, không giúp ích;
  - **mọi hệ số dịp tặng quà (gift)**;
  - **khuyến mãi trùng dịp tặng quà** (PROMO_EVENT gift, 0.935);
  - **nhóm theo lịch sử riêng** của sản phẩm.

## 2. Vì sao seed thật lệch bản chạy thử (đã kiểm chứng)

### Nguyên nhân chính: `preview.ts` lệch một ngày so với lần phân tích thật

- **Seed thật:** lần phân tích ngày D chạy lúc 2 giờ sáng và chỉ đọc số bán tới D−1. Dự báo lưu với `as_of = D−1` (09/07, 16/07, …, 17/12).
- **Bản chạy thử:** dự báo với `as_of = D` (10/07, …, 18/12) và đo hệ số với thêm một ngày bán.
- **Kiểm chứng:** sửa bản chạy thử thành `measure(day - 1)` và `forecast(day - 1)`, chạy seed 2059 với `--today 2026-12-18`. Kết quả gần như trùng dữ liệu thật:

| Hệ số | Thật | Chạy thử đã chỉnh |
|---|---|---|
| WEEKDAY | không giúp ích 0.901/1.107/… | không giúp ích 0.902/1.106/… |
| Khuyến mãi chung | đạt 0.87 | đạt 0.883 |
| Nhóm khuyến mãi UP | đạt 0.84 | đạt 0.843 |
| Dịp mua sắm, trước dịp, STRONG_UP | đạt 1.597 | đạt 1.602 |
| Dịp mua sắm, sau dịp, UP | đạt 0.788 | đạt 0.786 |
| Khuyến mãi trùng dịp mua sắm | đạt 1.368 | đạt 1.398 |
| Dịp tặng quà, trước dịp, cấp cửa hàng | không giúp ích 1.087 (0.316 → 0.312) | đạt 1.099 (0.329 → 0.312) |

Chỉ hệ số cuối là lệch, và nó nằm sát ngưỡng.

Bản chạy thử chưa chỉnh (seed 2059 cho ngày 12-17) báo 7/7 và 12 hệ số đạt. Kết quả đó **không đáng tin**.

### Nguyên nhân phụ

- **Seed chạy khác ngày quét.** Dữ liệu tính lùi từ "hôm nay", nên lệch một ngày là lệch cả lịch. Chạy thử seed 2059 (chưa chỉnh) với 12-17 được 7/7, với 12-18 chỉ còn 6/7.
- **Nhiều hệ số sát ngưỡng.** Ngưỡng là sai số phải giảm ≥ 5% (`FACTOR_RULES.minImprovement`). Seed được chọn khi chỉ vừa qua ngưỡng sẽ dễ trượt.

### Đã loại trừ (đo trên DB thật)

- **Số bán theo sản phẩm và ngày:** khớp bản chạy thử, trừ áo khoác gió, sneaker và sơ mi lệch vài sản phẩm do hết hàng.
- **Tỷ lệ giảm giá trong số liệu ngày:** đúng 0,2 vào ngày khuyến mãi, có 906 đơn được giảm.
- **Ngày hết hàng:** chỉ 24 ngày-biến thể, tất cả là hàng thời trang.
- **Mức hiệu chỉnh `calibrationScale`:** gần như luôn là 1 (một biến thể 0.7 trong vài tuần).
- **Dự báo không do mô hình tạo** (`LOW_VOLUME`): 58 trên 816.

## 3. Việc cần làm trước khi seed

### Bước 1. Sửa `preview.ts` cho khớp lần phân tích thật (bắt buộc)

- Trong vòng lặp các lần phân tích, dùng `measure(day - 1)` và `forecast(day - 1)`. Sửa luôn chú thích đầu file và nhãn ngày trong timeline.
- **Nghiệm thu:** chạy `--seed 2059 --today 2026-12-18`, ra đúng bảng ở mục 2 (tập hệ số đạt chỉ lệch tối đa 1, và lệch ở hệ số sát ngưỡng).
  - Phải nghiệm thu **trước khi xoá dữ liệu MIMI hiện tại**, vì đó là dữ liệu đối chứng duy nhất.
  - Script in hệ số từ DB: xem Bước 5.
- **Tuỳ chọn:** cho bản chạy thử tính cả hết hàng và `LOW_VOLUME`. Hiện ảnh hưởng nhỏ nên chỉ làm khi nghiệm thu không đạt.

### Bước 2. Đo độ bền thay vì chỉ "PHỦ x/7"

- Thêm vào cuối `preview.ts` một dòng tóm tắt độ bền. Biên = 1 − after/before. Dòng này in biên nhỏ nhất của các hệ số đạt dùng để tính phủ, và hệ số đang sát ngưỡng nhất.
- Một seed chỉ được coi là **đạt** khi thỏa cả hai điều kiện:
  - Đủ 7/7 phủ ở **cả 3 ngày chạy**: ngày dự định D, D+1 và D+2, phòng khi seed phải chạy trễ.
  - Mọi hệ số dùng để tính phủ có biên **≥ 8%** ở cả 3 ngày. Ngưỡng hệ thống là 5%, nên còn 3 điểm dự phòng.

### Bước 3. Củng cố kịch bản ở những chỗ yếu

Chỉ làm sau Bước 1, và dùng bản chạy thử đã chỉnh để đánh giá. Mỗi thay đổi trong `scenario.ts` phải chạy `tests/demo-shop-scenario.test.cjs` và chạy thử lại vài seed.

1. **Thứ trong tuần (WEEKDAY).**
   - Kịch bản dùng một hình mẫu cố định: cuối tuần ×1.3, thứ Hai ×0.85. Mô hình học được mẫu này từ 60 ngày lịch sử, nên hệ số thứ trong tuần hiếm khi cải thiện thêm 5%.
   - Hướng thử, theo thứ tự:
     - (a) Mẫu lệch giữa sản phẩm ít bán và nhiều bán: mô hình học kém ở hàng ít bán, hệ số cửa hàng bù được.
     - (b) Mẫu đổi nhẹ theo mùa, ví dụ cuối tuần mạnh hơn từ tháng 10.
     - (c) Nếu vẫn không bền, chấp nhận WEEKDAY không đạt và bỏ nó khỏi tiêu chí phủ. Cần báo trước với người làm demo.
2. **Dịp tặng quà (gift) và khuyến mãi trùng dịp tặng quà.**
   - Kết quả thật: hệ số gift cấp cửa hàng và nhóm FLAT/UP đều sát ngưỡng hoặc không giúp ích. PROMO_EVENT gift ra 0.95, tức bán **kém** hơn mức khuyến mãi × dịp dự đoán.
   - Hướng thử:
     - (a) Khuyến mãi đón dịp tặng quà chọn sản phẩm thật sự tăng mạnh vào dịp quà (nhóm gift UP/STRONG_UP), thay vì xoay vòng theo `WAVES`.
     - (b) Tăng `OCCASIONS_PER_GROUP` từ 2 lên 3 cho gift. Cần kiểm tra các dịp còn nằm gọn trong cửa sổ, không chạm khuyến mãi khác ±2 ngày.
     - (c) Chỉ khi (a) và (b) chưa đủ mới tăng `OCCASION_PROMOTION_LIFT` riêng cho gift.
3. **Nhóm theo lịch sử riêng.**
   - Hiện mọi sản phẩm đều bị xếp nhóm theo danh mục, ví dụ Serum UP/C với lift 1.65 qua 4 dịp nhưng chỉ kỳ vọng 42 sản phẩm.
   - Lý do: `BEHAVIOUR_RULES.certainty = 2` đòi lift phải cách 1 ít nhất hai sai số chuẩn.
   - Hướng thử: cho 1–2 sản phẩm bán nhiều (áo thun, kem chống nắng) phản ứng khuyến mãi mạnh và có thêm 1–2 dịp khuyến mãi riêng. Như vậy chúng được xếp nhóm theo lịch sử riêng, và hệ số của nhóm đó đạt.

### Bước 3b. Kịch bản nhập hàng cho tab "Cảnh báo & xử lý" (thêm 18/12/2026, chưa seed)

Mục đích: lúc demo, mỗi trạng thái nhập hàng của cảnh báo hết hàng đều có ít nhất một sản phẩm. Các khối "Hàng nhập đến đâu rồi?", thanh mốc thời gian và câu S-2 có ngày thiếu hàng cần đủ trường hợp.

Hiện có: `MANUAL_ORDERS` gồm HOODIE (đang về), SOMI (quá hẹn, đã bán hết) và JEAN (nháp). Đơn tự động đều nhận đủ đúng ngày, nên DB hiện không có đơn nhận một phần, đơn chưa có ngày giao, đơn thiếu hay đơn trễ.

| # | Trạng thái cần thấy | Sản phẩm (đơn vị) | Cách dựng | Kết quả mong đợi trên tab 1 |
|---|---|---|---|---|
| 1 | Đơn thiếu (ORDER_PARTIAL) | MP-KCN (Tuýp) | Đơn tay ngày −2, giao +2. Số lượng chỉ đủ khoảng 4 ngày bán. Tồn lúc đặt đủ khoảng 4 ngày (dùng `TOP_UPS`). | Câu "Hàng đang về chưa đủ…", thanh có sọc "thiếu tiếp nếu không đặt thêm", gợi ý "đặt thêm". |
| 2 | Đơn trễ, chưa quá hẹn (ORDER_LATE) | MP-SERUM (Chai) | Đơn tay ngày −1, giao +9, đủ số lượng. Tồn chỉ đủ khoảng 4 ngày. MP-SERUM có 2 nhà cung cấp (HB và TH trong `OTHER_OFFERS`). | Khoảng đỏ từ ngày hết đến ngày giao, câu "liên hệ NCC giao sớm hơn" và dòng "có thể chọn nhà cung cấp khác". |
| 3 | Quá hẹn và nhận một phần | TT-SOMI (Cái), có sẵn | Giữ đơn SOMI (giao −2). Thêm một lần nhận một phần: ngày −2 nhận khoảng 1/3, phần còn lại không giao. | Trạng thái "Quá ngày giao", thanh tiến độ 10/30, kế hoạch "Sớm nhất ngày mai…, nên hỏi lại nhà cung cấp". |
| 4 | Chưa có ngày giao | MP-SONKEM (Thỏi) | Đơn tay ngày −2, **không** có `expectedDeliveryDate`, số lượng đủ. | Nhãn "Chưa có lịch giao" / "Chưa có ngày giao (ước tính khoảng …)". Ngày về là ngày đặt cộng thời gian giao thường lệ. |
| 5 | Nhận một phần, đúng hẹn | TT-SNEAKER (Đôi) | Đơn tay ngày −6, giao +2, 40 đôi. Ngày −1 nhận trước 15 đôi. | Trạng thái "Đã nhận một phần", tiến độ 15/40, lịch sử phiếu nhập ở tầng 2. |
| 6 | Đơn vị SKU | Mọi sản phẩm | Seed chỉ ghi `unitOfMeasure` của mẫu, không tạo dòng `ProductUnit`. Backend đã lấy `unitOfMeasure` làm dự phòng (18/12/2026), nên không cần đổi seed. | Câu nói "12 tuýp", "30 chai", "40 đôi", "8 thỏi"…, không còn "cái" cho mỹ phẩm. |
| 7 | Đơn vừa nhận đủ (đối chứng) | Có sẵn từ đơn tự động | Không cần làm gì: đơn tự động nhận đủ trong 2 tuần gần nhất. | Dòng "2 tuần qua đã nhận xong đơn …" và thanh tiến độ xanh. |

Việc cần sửa trong code seed (làm cùng Bước 3, trước khi quét seed):
- `MANUAL_ORDERS`:
  - `expectedDay` cho phép `null` (kịch bản 4). `run.ts` → `order()` khi đó không gửi `expectedDeliveryDate`. Kiểm tra `purchasesWriteService.createOrder` có nhận đơn thiếu ngày giao không.
  - Thêm trường `partial?: { day: number; units: number }` (kịch bản 3 và 5). `receiveDue` hoặc một bước riêng gọi `receiveOrder` với số lượng nhỏ hơn số đặt. Đơn khi đó chuyển `PARTIALLY_RECEIVED`.
- `AUTO_ORDER_UNTIL`: thêm MP-KCN, MP-SERUM, MP-SONKEM, TT-SNEAKER (khoảng −14). Như vậy đơn tự động không lấp chỗ thiếu mà kịch bản cần.
- `TOP_UPS`: thêm lần nạp cho MP-KCN và MP-SERUM để tồn lúc đặt đơn tay đúng như bảng trên.
- `verify.ts`: kiểm tra trạng thái sống (`loadLiveSupply`) của từng sản phẩm trong bảng:
  - KCN = ORDER_PARTIAL, SERUM = ORDER_LATE với `supplierCount` ≥ 2, SOMI có đơn quá hẹn và `receivedQty` > 0.
  - SONKEM có `estimatedArrival`, SNEAKER có `partlyReceived`.
  - Không sản phẩm nào có `unitName` rỗng.

Rủi ro, cần kiểm tra bằng `preview.ts` (Bước 2):
- Bán hết hàng làm thay đổi dữ liệu học của dự báo. Các ngày hết hàng của KCN, SERUM và SOMI bị đánh dấu `stockout`, nên có thể làm hụt hệ số của nhóm Chống nắng/Dưỡng da.
- Nếu biên tụt dưới 8%, chỉ giữ kịch bản 2 và 3 (giá trị demo cao nhất), còn 1, 4, 5 dời sang sản phẩm ít ảnh hưởng hệ số (ví dụ TT-NON, TT-BALO).
- MP-SERUM còn có trong `AUDIT` (kiểm kê ngày −7, thiếu 2) và trong các đợt khuyến mãi `WAVES`. Hết hàng trong lúc khuyến mãi sẽ làm sai hệ số khuyến mãi. Nếu đợt khuyến mãi cuối của SERUM rơi vào khoảng −4…+9, đổi kịch bản 2 sang MP-TAYTRANG (Chai) và thêm cho nó một nhà cung cấp phụ trong `OTHER_OFFERS`.

Nghiệm thu sau seed: mở tab 1 của từng sản phẩm trong bảng, xem đúng trạng thái, thanh mốc, khối "Hàng nhập đến đâu rồi?" và đơn vị.

### Bước 3c. Đổi giá bán (thêm 22/12/2026, đã viết code, chưa seed)

Để dự báo có mục "Đổi giá bán" và trang mô phỏng có lịch sử giá, kịch bản đổi giá niêm yết của hai sản phẩm (`PRICE_CHANGES` trong `scenario.ts`):

| Sản phẩm | Ngày | Giá | Câu chuyện |
|---|---|---|---|
| MP-KDD (Kem dưỡng đêm) | −24 | 350.000 → 380.000 đ (+8,6%) | Giá nhập lên 232.000 đ từ ngày −25 làm biên lãi tụt còn 34%, chủ shop tăng giá bán hôm sau (biên về 39%). |
| MP-MASCARA | −10 | 225.000 → 209.000 đ (−7,1%) | Giảm giá để đẩy hàng (biên 35%). |

- Trước giờ mở cửa ngày đổi giá, `run.ts` cập nhật giá mọi SKU của sản phẩm, giống màn hình sản phẩm lưu giá. Đơn bán sau đó mang giá mới. Backend đọc giá niêm yết từng ngày từ tổng tiền trước giảm giá của đơn.
- Khách phản ứng theo giá với độ co giãn 1,4 (`PRICE_ELASTICITY`): đắt hơn 10% thì bán ít hơn khoảng 13%. Kem dưỡng đêm bán ít hơn khoảng 11%, mascara bán nhiều hơn khoảng 11%.
- Hai sản phẩm này không nằm trong đợt khuyến mãi nào, nên chỉ việc đổi giá làm số bán thay đổi. Có test kiểm tra điều này.
- Nếu số ngày lịch sử ngắn hơn ngày đổi giá, giá mới được áp ngay từ ngày đầu.
- Nghiệm thu sau seed: trên trang Dự báo của hai sản phẩm có mục "Đổi giá bán" với đúng ngày và giá. Trang mô phỏng hiện bảng "Đổi giá bán thì bán được bao nhiêu?" với giá hiện tại 380.000 đ và 209.000 đ. Mục này chỉ hiện khi ML đang chạy là bản có giá bán (V4-deploy-price), tức sau khi triển khai ML mới hoặc khi backend trỏ tới ML local.

### Bước 4. Quét chọn seed

- Ngày quét D là đúng **ngày sẽ bắt đầu seed** (Mục 4). Chạy cho từng seed (ví dụ 2026–2100) với `--today D`, `D+1` và `D+2`. ML local phải chạy ở 127.0.0.1:8001.
- Lấy các seed đạt theo Bước 2. Trong số đó, chọn seed có biên nhỏ nhất (tính trên cả 3 ngày) cao nhất.
- Ghi kết quả quét vào một file trong repo, không chỉ để trong scratchpad.

### Bước 5. Công cụ đối chiếu sau seed

Thêm `scripts/demo-shop/factors.ts` (lệnh `npm run demo:factors -- --business <id>`):
- In bảng hệ số của lần phân tích cuối từ DB (dùng `latestForecastFactors`), cùng định dạng với `preview.ts`.
- Dùng cho cả nghiệm thu Bước 1 và kiểm tra sau seed.

## 4. Chọn ngày seed và giữ dữ liệu tới ngày demo

- Seed mất khoảng 7 giờ (seed 2059 chạy 412 phút) và phải bắt đầu **sau 07:15 giờ Việt Nam**. "Hôm nay" của câu chuyện được cố định lúc bắt đầu chạy.
- Server chạy phân tích hằng đêm lúc 02:00 (`src/server.ts`, `aiInsightsCron`). Cần kiểm tra trước:
  - Server đã deploy (và backend local nếu đang bật) có tạo lần phân tích SCHEDULED cho MIMI mỗi đêm không?
  - Những đêm không có số bán mới thì sao? Nếu dự báo của các đêm đó bị chấm với ngày 0 sản phẩm, hệ số sẽ tụt dần.
  - Cách kiểm tra: xem `ai_insight_runs` của MIMI sau một đêm; `started_at` là giờ thật, không phải giờ giả của seed.
- Hai cách giữ dữ liệu tới ngày demo:
  - (a) Seed thật gần ngày demo, 1–2 ngày trước.
  - (b) Seed sớm, rồi mỗi sáng sau 07:15 chạy `npm run demo:run -- --business <id> --extend` để chơi tiếp các ngày còn thiếu.
    - `--extend` vẫn chạy các lần phân tích hằng tuần, nên hệ số sẽ thay đổi.
    - Phải chạy thử trước kịch bản đó bằng `--today` = ngày demo, với cùng seed.
- Khuyến nghị: cách (a). Quét seed (Bước 4) với D = ngày seed dự định, và chạy thử thêm với ngày demo để biết hệ số lúc trình bày.

## 5. Quy trình seed (ngày D)

1. **Chuẩn bị.**
   - Merge dev nếu cần, rồi đọc diff của các service mà seed gọi: sales, purchases, inventory/scrap/lot, promotions, vendor-returns, cash-shifts. Đây là chỗ lần trước vỡ (QR chuyển khoản, người đếm thứ hai).
   - Chạy test kịch bản và typecheck.
   - `prisma migrate status` phải báo đã cập nhật.
2. **ML local.** Khởi động bằng `start-service.ps1` ở cổng 8001, rồi kiểm tra một request có `overlaps` trả HTTP 200.
3. **Xoá thử.** Chạy `npm run demo:wipe -- --business e85e5a58-9696-4a34-a6a0-a03e97094ebb --name "Shop Mỹ Phẩm MIMI"` (chỉ đếm), xác nhận chỉ có dữ liệu MIMI, rồi chạy lại với `--execute`.
4. **Seed.** Chạy `npm run demo:run -- --business <id> --seed <seed>`, ghi log ra file.
5. **Theo dõi.**
   - Sau khoảng 5 phút, kiểm tra 2 ngày đầu: mỗi ngày 14–25 đơn, tất cả COMPLETED, không có đơn DRAFT, có đơn chuyển khoản.
   - Sau đó để trình theo dõi báo khi: log không đổi 25 phút, một nhãn cảnh báo lặp lại nhiều lần, hơn 30 cảnh báo trong 30 phút, hoặc ML 8001 ngừng phản hồi.
6. **Kiểm tra cuối.**
   - Chạy `demo:verify` và `demo:factors`.
   - So bảng hệ số với kết quả quét: tập hệ số đạt phải trùng, biên lệch không quá vài điểm.

## 6. Tiêu chí hoàn thành

- `demo:verify` báo "Sẵn sàng demo"; log seed không có cảnh báo, hoặc chỉ cảnh báo đã biết và đã giải thích.
- Lần phân tích cuối có đủ các mục:
  - WEEKDAY, nếu không chấp nhận phương án 3.1(c);
  - khuyến mãi chung;
  - dịp tặng quà;
  - dịp mua sắm;
  - PROMO_EVENT tặng quà và mua sắm;
  - ít nhất một hệ số nhóm theo lịch sử riêng và một theo danh mục;
  - hiệu chỉnh khoảng dự báo cho cả tuần thường (ORDINARY) và tuần đặc biệt (SPECIAL).
- Các lô đặc biệt (TN1, MN0, KDA0, XK0, SRM1, SRMQ, MN2, TTR) ở đúng trạng thái kịch bản. Phiếu huỷ TN1 đã duyệt sau lần đếm thứ hai.
- Đủ 7 kịch bản nhập hàng của Bước 3b, theo `demo:verify` và kiểm tra bằng mắt trên tab 1.

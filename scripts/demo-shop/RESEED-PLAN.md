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

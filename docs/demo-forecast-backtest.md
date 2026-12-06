# Bộ dữ liệu demo "đối chiếu dự báo với thực tế" (DEMO-BT-)

Ghi chú để dùng lại khi xây bộ dữ liệu demo cho tài khoản và cửa hàng mới. Cập nhật khi đổi cách làm.

## Mục đích

Cho thấy, mà không phải chờ có doanh số thật:

1. Dự báo của hệ thống so với số thực bán của các tuần đã qua (khớp, lệch ít, lệch nhiều).
2. Hệ thống tự điều chỉnh mức dự báo của từng sản phẩm khi các tuần gần đây liên tiếp lệch cùng một chiều.
3. Cảnh báo cho quản trị viên khi dự báo của cả cửa hàng lệch nhiều dù đã điều chỉnh (để lên kế hoạch huấn luyện lại mô hình).

## Cách hoạt động (tóm tắt)

- **Dự báo chính thức:** chỉ lần chạy `SCHEDULED` (cron 02:00 giờ Việt Nam) được dùng để đối chiếu. Lần bấm tay không tính.
- **Tuần so sánh được:** dự báo 7 ngày của một lần chạy đã kết thúc, tồn kho không hết hàng trong kỳ, và chưa có đơn bán trong ngày đầu kỳ trước giờ công bố (`forecast-history.service.ts`).
- **Hệ số điều chỉnh từng sản phẩm** (`forecast-accuracy.ts`, `computeCorrection`):
  - Cần ít nhất 2 tuần so sánh được; 3 tuần gần nhất đều lệch trên 10% cùng một chiều.
  - Hệ số = 1 + (trung vị thực bán ÷ dự báo gốc − 1) × n/(n+1), giới hạn 0,7 đến 1,5, bỏ qua nếu dưới 5%.
  - Tính trên dự báo gốc (trước điều chỉnh) nên không chồng điều chỉnh lên điều chỉnh và tự thu hồi khi nhu cầu quay lại mức cũ.
  - Gửi cho dịch vụ dự báo qua `calibration_scale` của từng sản phẩm (`abc-ml`, áp cho cả dự báo mô hình lẫn dự báo mức bán trung bình).
- **Cảnh báo cho quản trị viên** (`measureAccuracy`, `forecast-health.service.ts`, `GET /admin/forecast-health`): đo sai số 4 tuần gần nhất của cả cửa hàng.
  - Theo dõi: sai số trên 20% hoặc từ 25% sản phẩm lệch trên 30%.
  - Nên huấn luyện lại: sai số trên 30% hai lần phân tích liên tiếp, hoặc từ 40% sản phẩm lệch trên 30% dù đã điều chỉnh.
  - Chỉ cảnh báo; việc huấn luyện lại thực hiện ngoài hệ thống (`abcml.training`).

## Bộ dữ liệu

Tiền tố `DEMO-BT-`, 10 sản phẩm không có lô và hạn dùng, không có khuyến mãi. Định nghĩa ở `scripts/forecast-backtest-plan.ts`.

Nhu cầu mỗi ngày = mức nền × hệ số thứ trong tuần × hệ số kịch bản × nhiễu ±20% (có thể lặp lại, không lấy từ dự báo). Dự báo chỉ nhìn thấy các ngày trước nó, nên độ lệch là kết quả thật của mô hình.

| Mã | Kịch bản | Nhu cầu sau dự báo đầu tiên (so với mức dự báo thấy) | Hệ thống xử lý |
|---|---|---|---|
| AT-BASIC, KCN-SPF50 | MATCH | ×1,0 | Giữ nguyên |
| JEAN-SLIM | SMALL_UP | ×1,08 đến 1,15 | Dưới ngưỡng, chưa chỉnh |
| SRM-HA30 | SMALL_DOWN | ×0,88 đến 0,93 | Dưới ngưỡng, chưa chỉnh |
| AK-GIO, SRM-GEL | UP | ×1,7 mọi tuần | Chỉnh tăng từ tuần thứ ba |
| VAY-MIDI | DOWN | ×0,5 mọi tuần | Chỉnh giảm (chạm giới hạn 0,7) |
| MU-LT | SPIKE | ×2,2 đúng một tuần | Không chỉnh (không cùng chiều) |
| GIAY-TT | STOCKOUT | ×1,0, hết hàng giữa tuần thứ ba, nhập lại đầu tuần sau | Tuần hết hàng bị loại |
| TUI-TOTE | ERRATIC | ×0,6 và ×1,5 xen kẽ | Không chỉnh, góp vào độ lệch của cửa hàng |

Chế độ `--stress` giữ nguyên bộ chuẩn và thêm 4 sản phẩm lệch nhiều (BLZ-NU, DAU-GOI thất thường; SON-LI, BALO-LT bán thấp hơn dự báo nhiều) để độ lệch của cả cửa hàng cao hơn. Đã chạy thật ngày 05/12/2026: mức **Cần theo dõi** (sai số 19,9%, 28,6% sản phẩm còn lệch nhiều). Mức **Nên huấn luyện lại** (sai số trên 30% hai lần liên tiếp, hoặc từ 40% sản phẩm lệch nhiều) được kiểm thử bằng test đơn vị (`tests/forecast-accuracy.test.cjs`) nhưng chưa tái hiện được trên bộ này. Muốn thấy mức đỏ, đổi thêm 2 sản phẩm DOWN sang ERRATIC hoặc hạ ngưỡng `DRIFT` trong `forecast-accuracy.ts`.

### Lưu ý khi đọc kết quả

Mô hình tự bắt kịp mức bán mới sau một đến hai tuần (nó học từ số bán gần đây), nên tỷ lệ thực bán ÷ dự báo gốc giảm dần qua các tuần (ví dụ AK-GIO: 1,78, 1,37, 1,31, 1,29, 1,20) chứ không giữ nguyên 1,7. Hệ số điều chỉnh vì vậy chỉ ở mức 1,26 đến 1,27, không phải 1,7. Đây là hành vi đúng, không phải lỗi.

## Các mốc thời gian

Hôm nay là T (theo giờ cửa hàng). Các mốc phân tích: T−35, T−28, T−21, T−14, T−7. Với mỗi mốc C:

1. Phân tích sáng sớm ngày C với số bán đến C−1, lưu thành bản dự báo chính thức của đêm đó (lần chạy `SCHEDULED`, giờ chạy 02:00, đánh dấu `demoReplay` trong tóm tắt).
2. Sinh doanh số của tuần C đến C+6 theo kịch bản ("điều đã thực sự xảy ra").
3. Sang mốc kế tiếp.

Lịch sử bán ban đầu: 60 ngày trước mốc đầu. Tuần cuối kết thúc ở hôm qua. Các lần phân tích quá khứ chỉ tính dự báo cho sản phẩm DEMO-BT-, không tạo cảnh báo hay gợi ý nhập hàng, không thay bảng dự báo hiện hành.

## Cách chạy

```
cd abc-backend
npm run seed:ai-backtest -- <businessId> --confirm-demo-reset            # bộ chuẩn
npm run seed:ai-backtest -- <businessId> --confirm-demo-reset --stress   # bộ lệch nhiều
npm run seed:ai-backtest -- <businessId> --cleanup-only                  # chỉ xóa
```

- Cần dịch vụ dự báo (`abc-ml`) chạy bằng mã có `calibration_scale` theo sản phẩm. Dịch vụ cũ sẽ từ chối yêu cầu có hệ số điều chỉnh.
- Chạy mất khoảng 20 đến 30 phút (nhiều lượt ghi DB). Dữ liệu cũ `DEMO-BT-` của cửa hàng bị xóa trước; dữ liệu khác không bị đụng tới.
- Sau khi xong: bấm "Phân tích lại" ở trang cảnh báo để có phân tích hôm nay, rồi xem "Gợi ý nhập hàng" của sản phẩm `DEMO-BT-`, mục "Đối chiếu dự báo với thực tế".
- Muốn chạy lại ngày khác: chạy lại script (các mốc tính lại theo hôm nay).

## Kết quả mẫu (chạy ngày 05/12/2026, bộ `--stress`, đang có trong cửa hàng demo)

- 1.327 đơn bán, 14 sản phẩm, 5 lần phân tích phát lại.
- Điều chỉnh 5 sản phẩm: AK-GIO ×1,26, SRM-GEL ×1,27, VAY-MIDI ×0,7, SON-LI ×0,7, BALO-LT ×0,71; 9 sản phẩm còn lại không chỉnh.
- Cửa hàng: sai số 19,9% (25,1% nếu chưa điều chỉnh), 28,6% sản phẩm còn lệch nhiều, mức "Cần theo dõi".
- Bộ chuẩn (10 sản phẩm) cho sai số 15,7% (20,4% nếu chưa điều chỉnh), mức "Ổn", điều chỉnh 3 sản phẩm.
- Ví dụ AK-GIO (dự báo gốc/thực bán theo tuần): 21/38, 26/35, 28→38/36, 29→37/38, 30→38/36. Từ tuần thứ ba, dự báo đã chỉnh bám sát thực tế. VAY-MIDI: 29/15, 27/14, 23→16/14, 21→15/15, 18→13/14.

## Khi dựng bộ dữ liệu cho tài khoản và cửa hàng mới

- Dùng lại `forecast-backtest-plan.ts` (kịch bản, nhu cầu, tồn kho thuần) và phần ghi DB trong `seed-forecast-backtest-demo.ts`; đổi tiền tố, tên sản phẩm và `businessId`.
- Giữ nguyên các nguyên tắc: nhu cầu sinh từ tỷ lệ chứ không từ dự báo, lịch sử bán ít nhất 60 ngày trước mốc đầu, mỗi mốc phân tích trước khi sinh doanh số của tuần đó, đánh dấu lần phân tích phát lại là `SCHEDULED` giờ 02:00, không dùng khuyến mãi hay ngày nghỉ trong các kỳ cần đối chiếu.
- Nên nói rõ khi trình bày: lịch sử là mô phỏng theo từng bước thời gian. Dự báo là kết quả mô hình thật tại thời điểm đó; doanh số sau đó là dữ liệu giả lập được giả định là thật.

## Hạn chế đã biết

- Đọc lịch sử đối chiếu đọc từng sản phẩm một (4 sản phẩm cùng lúc) trong mỗi lần phân tích; với cửa hàng hàng nghìn sản phẩm cần viết lại thành truy vấn gộp.
- Mô hình huấn luyện trên dữ liệu mô phỏng (`synthetic-v3`); độ phủ khoảng 80% đo trên tập mô phỏng, chưa kiểm chứng trên dữ liệu bán thật.
- Chưa có đường huấn luyện lại tự động từ dữ liệu cửa hàng; cảnh báo chỉ để quản trị viên lên kế hoạch.
- Các lần phân tích phát lại chưa nhận khuyến mãi hay lịch nghỉ của thời điểm đó (đã bỏ trống để tránh lẫn với thiết lập hiện tại).

/**
 * Chuẩn hoá chuỗi để tìm kiếm tiếng Việt.
 *
 * Vì sao cần: dữ liệu trong DB có thể lưu ở dạng NFD (chữ "ộ" = "o" + 2 dấu
 * tổ hợp) trong khi bàn phím điện thoại gõ ra NFC ("ộ" = 1 ký tự). So khớp
 * thẳng bằng includes() sẽ trượt dù nhìn giống hệt nhau.
 *
 * Hàm này đưa cả hai về cùng một dạng: không dấu, chữ thường, không khoảng trắng thừa.
 * Nhờ đó "Sữa Rửa Mặt", "sua rua mat", "SỮA RỬA MẶT" đều tìm ra một kết quả.
 */
export const normalizeForSearch = (value: unknown): string =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // bỏ toàn bộ dấu tổ hợp
    .toLowerCase()
    .replace(/đ/g, 'd') // đ/Đ không bị NFD tách nên phải xử lý riêng
    .replace(/\s+/g, ' ')
    .trim();

import { HttpError } from "../../shared/http/http-error";

// NAPAS VietQR / EMV merchant-presented TLV; CRC-16/CCITT-FALSE.
// https://www.kiemtrabank.com/documents/QR_Format_T%26C_v1.5.2_EN_102022.pdf
function field(tag: string, value: string) {
  if (value.length > 99 || !/^[\x20-\x7e]*$/.test(value)) throw new HttpError(400, "Dữ liệu QR không hợp lệ.");
  return tag + String(value.length).padStart(2, "0") + value;
}

export function crc16(value: string) {
  let crc = 0xffff;
  for (const byte of Buffer.from(value, "utf8")) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

export function bankQr(bankBin: string, accountNumber: string, amount: string, reference: string) {
  if (!/^\d{6}$/.test(bankBin) || !/^[A-Za-z0-9]{1,19}$/.test(accountNumber)) throw new HttpError(400, "Tài khoản nhận tiền không hợp lệ.");
  if (!/^[1-9]\d{0,9}$/.test(amount)) throw new HttpError(400, "QR chuyển khoản yêu cầu số tiền nguyên dương theo VND.");
  if (!/^[A-Z0-9]{1,25}$/.test(reference)) throw new HttpError(400, "Nội dung chuyển khoản không hợp lệ.");
  const recipient = field("00", bankBin) + field("01", accountNumber);
  const merchant = field("00", "A000000727") + field("01", recipient) + field("02", "QRIBFTTA");
  const payload = field("00", "01") + field("01", "12") + field("38", merchant)
    + field("53", "704") + field("54", amount) + field("58", "VN")
    + field("62", field("08", reference)) + "6304";
  return payload + crc16(payload);
}

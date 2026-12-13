import { HttpError } from "../../shared/http/http-error";

export type PayosPaymentFlow = "sale" | "session" | "monthly";

export function payosConfigured() {
  return ["PAYOS_CLIENT_ID", "PAYOS_API_KEY", "PAYOS_CHECKSUM_KEY", "PAYOS_RETURN_URL", "PAYOS_CANCEL_URL"].every(key => !!process.env[key]?.trim());
}

export function payosRedirectUrls(flow: PayosPaymentFlow, orderId: string) {
  const prefix = flow === "session" ? "PAYOS_SESSION" : flow === "monthly" ? "PAYOS_MONTHLY" : "PAYOS";
  const parse = (suffix: "RETURN_URL" | "CANCEL_URL") => {
    const value = process.env[`${prefix}_${suffix}`]?.trim() || process.env[`PAYOS_${suffix}`]?.trim();
    let url: URL;
    try { url = new URL(value || ""); }
    catch { throw new HttpError(503, "Địa chỉ quay lại từ PayOS chưa hợp lệ. Kiểm tra cấu hình backend."); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new HttpError(503, "URL PayOS phải dùng http hoặc https và không chứa thông tin đăng nhập.");
    // Keep the configured page. This marker only restores the sale screen; it never confirms payment.
    if (flow === "sale") url.searchParams.set("payosSaleId", orderId);
    return url.href;
  };
  return { returnUrl: parse("RETURN_URL"), cancelUrl: parse("CANCEL_URL") };
}

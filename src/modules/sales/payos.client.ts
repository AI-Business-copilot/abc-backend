import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpError } from "../../shared/http/http-error";
import { payosConfigured, payosRedirectUrls, type PayosPaymentFlow } from "./payos.config";
import type { PayosCredentials } from "../businesses/payment-credentials";
export { payosConfigured } from "./payos.config";

type Data = Record<string, any>;

export function payosSignature(data: Data, key: string) {
  const ordered = (value: Data) => Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  const message = Object.entries(ordered(data)).filter(([, v]) => v !== undefined).map(([k, v]) => {
    const value = Array.isArray(v) ? JSON.stringify(v.map(ordered)) : v == null || v === "null" || v === "undefined" ? "" : String(v);
    return `${k}=${value}`;
  }).join("&");
  return createHmac("sha256", key).update(message).digest("hex");
}

async function request(path: string, body?: Data, credentials?: PayosCredentials): Promise<Data> {
  if (!credentials && !payosConfigured()) throw new HttpError(503, "Chưa cấu hình PayOS. Vui lòng bổ sung thông tin trong .env backend.");
  const keys = credentials ?? { clientId: process.env.PAYOS_CLIENT_ID!.trim(), apiKey: process.env.PAYOS_API_KEY!.trim(), checksumKey: process.env.PAYOS_CHECKSUM_KEY!.trim() };
  let response: Response;
  try {
    response = await fetch(`https://api-merchant.payos.vn/v2/payment-requests${path}`, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", "x-client-id": keys.clientId, "x-api-key": keys.apiKey },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new HttpError(502, "Không kết nối được PayOS. Kiểm tra trạng thái giao dịch trước khi thử lại.");
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.code !== "00" || !result.data || typeof result.data !== "object" || Array.isArray(result.data)) throw new HttpError(502, "PayOS chưa xử lý được yêu cầu. Kiểm tra cấu hình hoặc thử kiểm tra trạng thái lại.");
  const signature = result.signature;
  const expected = payosSignature(result.data, keys.checksumKey);
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature) || !timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))) {
    throw new HttpError(502, "Chữ ký phản hồi PayOS không hợp lệ.");
  }
  return result.data;
}

export const payosClient = {
  get: (code: string, credentials?: PayosCredentials) => request(`/${encodeURIComponent(code)}`, undefined, credentials),
  cancel: (code: string, credentials?: PayosCredentials) => request(`/${encodeURIComponent(code)}/cancel`, { cancellationReason: "Huy don tai quay" }, credentials),
  async create(code: string, amount: number, id: string, flow: PayosPaymentFlow = "sale", credentials?: PayosCredentials) {
    if (!credentials && !payosConfigured()) throw new HttpError(503, "Chưa cấu hình PayOS. Vui lòng bổ sung thông tin trong .env backend.");
    const data = { orderCode: Number(code), amount, description: `DH${code.slice(-7)}`, ...payosRedirectUrls(flow, id) };
    return request("", { ...data, expiredAt: Math.floor(Date.now() / 1000) + 900, signature: payosSignature(data, credentials?.checksumKey ?? process.env.PAYOS_CHECKSUM_KEY?.trim() ?? "") }, credentials);
  },
};

export function assertPayosAmount(data: Data, code: string, amount: { toString(): string }) {
  if (String(data.orderCode) !== code || !Number.isSafeInteger(data.amount) || data.amount !== Number(amount.toString())) throw new HttpError(409, "Giao dịch PayOS không khớp đơn hàng hoặc số tiền.");
}

export function assertPayosRecipient(data: Data, credentials?: PayosCredentials) {
  const expected = credentials?.expectedRecipient;
  if (!expected) return;
  if (String(data.bin ?? "") !== expected.bankBin || String(data.accountNumber ?? "") !== expected.accountNumber) {
    throw new HttpError(503, "Tài khoản nhận tiền trên kênh thanh toán chưa khớp ngân hàng của cửa hàng. Vui lòng kiểm tra cấu hình máy chủ.");
  }
}

export async function assertPayosUnpaid(code: string, cancel = false, credentials?: PayosCredentials) {
  let data = await payosClient.get(code, credentials);
  if (cancel && data.status === "PENDING" && data.amountPaid === 0) data = await payosClient.cancel(code, credentials);
  if (!["CANCELLED", "EXPIRED"].includes(data.status) || data.amountPaid !== 0) {
    throw new HttpError(409, "Đơn đang có giao dịch PayOS hoặc đã nhận tiền. Kiểm tra/đối soát trước khi đổi phương thức hay hủy đơn.");
  }
}

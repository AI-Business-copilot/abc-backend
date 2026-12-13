import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";

export type PayosCredentials = { clientId: string; apiKey: string; checksumKey: string; expectedRecipient?: { bankBin: string; accountNumber: string } };

/** Server keys may only serve a store when PayOS confirms the exact bank account saved by its owner. */
export function environmentPayosCredentials(bankBin: string, accountNumber: string): PayosCredentials | undefined {
  const clientId = process.env.PAYOS_CLIENT_ID?.trim();
  const apiKey = process.env.PAYOS_API_KEY?.trim();
  const checksumKey = process.env.PAYOS_CHECKSUM_KEY?.trim();
  if (!clientId || !apiKey || !checksumKey) return undefined;
  return { clientId, apiKey, checksumKey, expectedRecipient: { bankBin, accountNumber } };
}
function encryptionKey() {
  const raw = process.env.PAYMENT_CREDENTIALS_KEY?.trim();
  const key = Buffer.from(raw || "", "base64");
  if (!raw || key.length !== 32) throw new HttpError(503, "Máy chủ chưa cấu hình bảo vệ kết nối thanh toán. Liên hệ quản trị hệ thống.");
  return key;
}
export function encryptPaymentCredentials(businessId: string, value: PayosCredentials) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(businessId));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
}
export function decryptPaymentCredentials(businessId: string, value: string): PayosCredentials {
  try {
    const [version, iv, tag, data] = value.split(".");
    if (version !== "v1" || !iv || !tag || !data) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64"));
    decipher.setAAD(Buffer.from(businessId)); decipher.setAuthTag(Buffer.from(tag, "base64"));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8"));
  } catch { throw new HttpError(503, "Không đọc được kết nối thanh toán của cửa hàng. Liên hệ chủ cửa hàng."); }
}
export async function orderPayosCredentials(tx: Prisma.TransactionClient, businessId: string, order: { payosConnectionId?: string | null }) {
  if (!order.payosConnectionId) return undefined; // Legacy platform requests only.
  const connection = await tx.businessPaymentConnection.findFirst({ where: { id: order.payosConnectionId, businessId } });
  if (!connection) throw new HttpError(503, "Không tìm thấy kết nối thanh toán của cửa hàng.");
  return decryptPaymentCredentials(businessId, connection.encryptedCredentials);
}
export function paymentWebhookUrl(businessId: string, connectionId: string | null | undefined) {
  const base = process.env.PAYOS_WEBHOOK_BASE_URL?.trim();
  if (!base || !connectionId) return null;
  try {
    const url = new URL(base);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.pathname = `${url.pathname.replace(/\/$/, "")}/${businessId}/${connectionId}`;
    return url.href;
  } catch { return null; }
}

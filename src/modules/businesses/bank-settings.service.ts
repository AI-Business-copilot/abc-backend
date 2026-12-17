import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { actor, atomic, isPurchaseOwner } from "../purchases/purchases-transaction";
import { object, requiredText } from "../purchases/purchases.input";
import { supportedBanks } from "./bank-catalog";
import { encryptPaymentCredentials, paymentWebhookUrl } from "./payment-credentials";

export async function requireBankOwner(tx: Parameters<typeof isPurchaseOwner>[0], businessId: string, authUserId: string) {
  const userId = await actor(tx, authUserId);
  if (!await isPurchaseOwner(tx, businessId, userId)) throw new HttpError(403, "Chỉ chủ cửa hàng được xem hoặc thay đổi tài khoản nhận tiền.");
  return userId;
}

export const bankSettingsService = {
  async get(businessId: string, authUserId: string) {
    await requireBankOwner(prisma, businessId, authUserId);
    const settings = await prisma.businessPaymentSettings.findUnique({ where: { businessId } });
    return { banks: supportedBanks, automaticConfigured: Boolean(settings?.payosConnectionId), webhookUrl: paymentWebhookUrl(businessId, settings?.payosConnectionId), account: settings?.bankBin ? {
      bankBin: settings.bankBin, bankName: settings.bankName, accountNumber: settings.accountNumber, accountName: settings.accountName,
    } : null };
  },
  async save(businessId: string, authUserId: string, input: unknown) {
    return atomic(async tx => {
      const userId = await requireBankOwner(tx, businessId, authUserId);
      const body = object(input);
      const bankBin = requiredText(body.bankBin, "Ngân hàng", 6);
      const bank = supportedBanks.find(item => item.bin === bankBin);
      if (!bank) throw new HttpError(400, "Ngân hàng chưa được hỗ trợ chuyển khoản VietQR.");
      const accountNumber = requiredText(body.accountNumber, "Số tài khoản", 19);
      if (!/^[A-Za-z0-9]{1,19}$/.test(accountNumber)) throw new HttpError(400, "Số tài khoản chỉ gồm chữ và số, tối đa 19 ký tự.");
      const accountName = requiredText(body.accountName, "Chủ tài khoản", 100).toUpperCase();
      if (!/^[\p{L}\p{N} .&'-]+$/u.test(accountName)) throw new HttpError(400, "Tên chủ tài khoản không hợp lệ.");
      const previous = await tx.businessPaymentSettings.findUnique({ where: { businessId } });
      const bankChanged = previous?.bankBin !== bankBin || previous?.accountNumber !== accountNumber;
      let payosConnectionId = bankChanged ? null : previous?.payosConnectionId ?? null;
      if (body.payos !== undefined) {
        const input = object(body.payos);
        const credentials = { clientId: requiredText(input.clientId, "Client ID", 256), apiKey: requiredText(input.apiKey, "API Key", 256), checksumKey: requiredText(input.checksumKey, "Checksum Key", 256) };
        if (Object.values(credentials).some(value => !/^[\x21-\x7e]+$/.test(value))) throw new HttpError(400, "Khóa kết nối thanh toán không hợp lệ.");
        const connection = await tx.businessPaymentConnection.create({ data: { businessId, encryptedCredentials: encryptPaymentCredentials(businessId, credentials) } });
        payosConnectionId = connection.id;
      }
      const data = { bankBin, bankName: bank.name, accountNumber, accountName, payosConnectionId, setupRequestedAt: payosConnectionId ? null : previous?.setupRequestedAt ?? null };
      await tx.businessPaymentSettings.upsert({ where: { businessId }, create: { businessId, ...data }, update: data });
      await tx.platformAuditLog.create({ data: {
        businessId, actorUserId: userId, action: "business.bank-account.update", targetType: "BUSINESS", targetId: businessId,
        changes: { bankBin, accountLast4: accountNumber.slice(-4), automaticConfigured: Boolean(payosConnectionId) },
      } });
      return { saved: true };
    });
  },
};

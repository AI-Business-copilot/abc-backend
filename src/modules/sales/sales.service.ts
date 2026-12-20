import { lockCostVariants, postInventoryCost } from "../inventory/inventory-cost";
import { Prisma } from "@prisma/client";
import { randomInt, timingSafeEqual } from "node:crypto";
import { assertPayosAmount, assertPayosRecipient, assertPayosUnpaid, payosClient, payosConfigured } from "./payos.client";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { date, money, object, quantity, requiredText } from "../purchases/purchases.input";
import { filters, pagination, text, uuid } from "../purchases/purchases.query";
import { actor, atomic } from "../purchases/purchases-transaction";
import { promotionsService } from "../promotions/promotions.service";
import type { PromotionCartLine } from "../promotions/promotion-calculator";
import type { LotSegment } from "../promotions/lot-promotion";
import { loadLotHandling } from "../inventory/services/lot-handling";
import { LotStatusService } from "../inventory/services/lot-status.service";
import { decryptPaymentCredentials, encryptPaymentCredentials, environmentPayosCredentials, orderPayosCredentials } from "../businesses/payment-credentials";
import { payosSignature } from "./payos.client";
import { requireBankOwner } from "../businesses/bank-settings.service";

const include = { orderItems: { include: { lotItem: { include: { lot: true } }, variant: { select: { sku: true, template: { select: { id: true, name: true, categoryId: true } } } } } }, orderPayments: true, customer: true, cashier: { select: { id: true, fullName: true, email: true } } } as const;
const listInclude = {
  orderItems: { select: { quantity: true, variant: { select: { template: { select: { name: true } } } } } },
  orderPayments: { select: { paymentMethod: true } },
  customer: { select: { id: true, name: true, phone: true } },
  cashier: { select: { id: true, fullName: true, email: true } },
} as const;
const zero = () => new Prisma.Decimal(0);
const optionalText = (value: unknown, name: string, max: number) =>
  value === undefined || value === null || value === "" ? null : requiredText(value, name, max);

/** Sắp xếp danh sách hóa đơn. Giá trị mặc định giữ nguyên hành vi cũ: mới nhất trước. */
const orderSorts: Record<string, Prisma.OrderOrderByWithRelationInput[]> = {
  createdAt_desc: [{ createdAt: "desc" }, { id: "desc" }],
  createdAt_asc: [{ createdAt: "asc" }, { id: "asc" }],
  code_asc: [{ orderCode: "asc" }, { id: "asc" }],
  code_desc: [{ orderCode: "desc" }, { id: "desc" }],
  amount_desc: [{ totalNetAmount: "desc" }, { id: "desc" }],
  amount_asc: [{ totalNetAmount: "asc" }, { id: "asc" }],
};

async function openShift(tx: Prisma.TransactionClient, businessId: string, userId: string, id?: string) {
  const shift = await tx.cashShift.findFirst({ where: { id, businessId, userId, status: "OPEN" }, orderBy: [{ openedAt: "desc" }, { id: "desc" }] });
  if (!shift) throw new HttpError(409, "Open a cash shift owned by the current user first.");
  const lockedShift = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id"
      FROM "cash_shifts"
     WHERE "id" = ${shift.id}::uuid
       AND "business_id" = ${businessId}::uuid
       AND "user_id" = ${userId}::uuid
       AND "status" = 'OPEN'
     FOR UPDATE
  `;
  if (!lockedShift.length) throw new HttpError(409, "Open a cash shift owned by the current user first.");
  return shift;
}

/** A draft does not reserve stock. Always allocate again inside payment's transaction. */
export async function allocateStock(tx: Prisma.TransactionClient, businessId: string, variantId: string, requested: number) {
  const variant = await tx.productVariant.findFirst({ where: { id: variantId, businessId }, include: { template: true } });
  if (!variant?.isActive) throw new HttpError(404, "Active SKU not found in this business.");
  if (!variant.basePrice.greaterThan(0)) throw new HttpError(409, `SKU ${variant.sku} chưa có giá niêm yết. Cập nhật giá trong Biến thể sản phẩm trước khi bán.`);
  if (variant.isLockedForAudit) throw new HttpError(409, "SKU is locked for stock audit.");
  if (!variant.template.hasLotTracking) {
    // SKU không theo lô giữ hàng cách ly ở cấp variant, nên phải chặn bán cả SKU
    // cho tới khi số hàng đó được hủy.
    const quarantined = await tx.variantQuarantine.findFirst({
      where: { businessId, variantId, quarantineQty: { gt: 0 } },
      select: { id: true },
    });
    if (quarantined) throw new HttpError(409, `SKU ${variant.sku} has quarantined goods that must be scrapped before it can be sold.`);
  }
  const today = new Date(new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10));
  const balances = await tx.inventoryBalance.findMany({
    where: {
      businessId, variantId, ...(variant.template.hasLotTracking
        // A quarantined lot item holds goods that must not be sold. The quarantine does not lower
        // the balance, so the lot status is what keeps the goods off the shelf.
        ? { lotItem: { is: { businessId, variantId, expirationDate: { gte: today }, status: { not: "QUARANTINED" } } } }
        : { lotItemId: null })
    }, include: { lotItem: { include: { lot: { select: { lotNumber: true } }, scrapOrders: { where: { status: "PENDING" }, select: { scrapCode: true }, take: 1 } } } },
  });
  balances.sort((a, b) => (a.lotItem?.expirationDate.getTime() ?? 0) - (b.lotItem?.expirationDate.getTime() ?? 0) || a.id.localeCompare(b.id));
  // A lot stops selling at its near-expiry handling mark (the SKU's, or earlier when the supplier's return window opens
  // earlier): from then on it goes back to the supplier or is quarantined, so the till does not take from it.
  const atMark: Array<{ lotNumber: string; markDate: string }> = [];
  // A lot whose goods are expired or close to it is not sold any more: the same rule the checkout check applies.
  const unusable: Array<{ lotNumber: string; daysLeft: number }> = [];
  // A lot with a scrap order waiting for the Owner is frozen: the goods are being judged, so the till does not sell them.
  const waitingScrap: Array<{ lotNumber: string; scrapCode: string }> = [];
  const lotStatusService = new LotStatusService();
  let sellable = balances;
  if (variant.template.hasLotTracking && balances.length) {
    const lots = [...new Map(balances.flatMap((balance) => balance.lotItem ? [[balance.lotItem.id, balance.lotItem] as const] : [])).values()];
    const handling = await loadLotHandling(businessId, lots.map((lot) => ({
      id: lot.id, variantId: lot.variantId, expirationDate: lot.expirationDate, status: lot.status, quarantineQty: lot.quarantineQty, onHand: 0, damaged: 0,
    })), { db: tx, today: today.toISOString().slice(0, 10), withReturns: false });
    const numberOf = new Map(lots.map((lot) => [lot.id, lot.lot?.lotNumber ?? lot.id]));
    sellable = balances.filter((balance) => {
      const lotItem = balance.lotItem;
      const lot = balance.lotItemId ? handling.get(balance.lotItemId) : undefined;
      const blocked = balance.quantityOnHand > 0;
      if (lotItem && lotStatusService.getEffectiveStatus(lotItem.status, lotItem.expirationDate) === "UNUSABLE") {
        if (blocked) unusable.push({ lotNumber: numberOf.get(lotItem.id) ?? lotItem.id, daysLeft: lotStatusService.getDaysUntilExpiry(lotItem.expirationDate) });
        return false;
      }
      const pendingScrap = lotItem?.scrapOrders[0];
      if (pendingScrap) {
        if (blocked) waitingScrap.push({ lotNumber: numberOf.get(lotItem.id) ?? lotItem.id, scrapCode: pendingScrap.scrapCode });
        return false;
      }
      if (!lot || lot.stage === "BEFORE_MARK") return true;
      if (blocked) atMark.push({ lotNumber: numberOf.get(lot.lotItemId) ?? lot.lotItemId, markDate: lot.markDate });
      return false;
    });
  }
  let remaining = requested;
  const allocations = [];
  for (const balance of sellable) {
    // The sellable count is the usable bucket; the broken units sit in the damaged bucket.
    const take = Math.min(remaining, Math.max(0, balance.quantityOnHand));
    if (take) allocations.push({ balance, quantity: take });
    remaining -= take;
    if (!remaining) break;
  }
  if (remaining && atMark.length) {
    const lots = atMark.map((lot) => `${lot.lotNumber} (mốc ${lot.markDate.split("-").reverse().join("/")})`).join(", ");
    throw new HttpError(409, `Không đủ hàng bán được cho SKU ${variant.sku}: lô ${lots} đã đến mốc xử lý cận date nên không được bán nữa — hãy trả nhà cung cấp hoặc cách ly.`);
  }
  if (remaining && unusable.length) {
    const lots = unusable.map((lot) => `${lot.lotNumber} (${lot.daysLeft <= 0 ? "đã hết hạn" : `còn ${lot.daysLeft} ngày`})`).join(", ");
    throw new HttpError(409, `Không đủ hàng bán được cho SKU ${variant.sku}: lô ${lots} đã hết hạn hoặc cận hạn nên không được bán nữa — hãy lập phiếu hủy.`);
  }
  if (remaining && waitingScrap.length) {
    const lots = waitingScrap.map((lot) => `${lot.lotNumber} (phiếu hủy ${lot.scrapCode})`).join(", ");
    throw new HttpError(409, `Không đủ hàng bán được cho SKU ${variant.sku}: lô ${lots} đang chờ duyệt phiếu hủy nên không được bán nữa — hãy chờ chủ cửa hàng xử lý phiếu.`);
  }
  if (remaining) throw new HttpError(409, `Insufficient sellable stock for SKU ${variant.sku}.`);
  return { variant, allocations };
}

/** Which lots a line will come from, as the parts the promotions are priced on. */
const lotSegments = (allocations: Array<{ balance: { lotItemId: string | null }; quantity: number }>): LotSegment[] =>
  allocations.map(({ balance, quantity }) => ({ lotItemId: balance.lotItemId, quantity }));

/**
 * The same split for a price shown before the stock is committed. If the stock cannot be taken right now the line is
 * priced with no lot, so the cart still shows a price while the cashier is still building it.
 */
async function previewSegments(tx: Prisma.TransactionClient, businessId: string, variantId: string, requested: number): Promise<LotSegment[]> {
  try {
    return lotSegments((await allocateStock(tx, businessId, variantId, requested)).allocations);
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 409) return [{ lotItemId: null, quantity: requested }];
    throw error;
  }
}

export class SalesService {
  async bankTransferStatus(businessId: string, authUserId: string, value: string, create = false) {
    const id = uuid(value, "orderId");
    const state = await atomic(async tx => {
      const userId = await actor(tx, authUserId);
      const order = await tx.order.findFirst({ where: { id, businessId } });
      if (!order) throw new HttpError(404, "Order not found.");
      if (order.cashierId !== userId) throw new HttpError(403, "Only the order cashier can collect payment.");
      if (order.status === "COMPLETED") return { completed: true, configured: true, reason: null, ownerNotified: false, payment: null, status: "PAID" };
      if (order.status !== "DRAFT") throw new HttpError(409, "Only a draft can be paid.");
      if (order.payosOrderCode) return null;
      // Never replace a previously displayed manual QR: the customer may already have paid it.
      if (order.bankTransferQr) return { completed: false, configured: false, reason: "LEGACY_QR", ownerNotified: false, payment: null, status: null };
      if (create) await openShift(tx, businessId, userId, order.shiftId);
      const settings = await tx.businessPaymentSettings.findUnique({ where: { businessId } });
      const canUseServerConnection = settings?.bankBin && settings.accountNumber && environmentPayosCredentials(settings.bankBin, settings.accountNumber);
      if (!settings?.bankBin || !settings.accountNumber || (!settings.payosConnectionId && !canUseServerConnection)) {
        if (create && !settings?.setupRequestedAt) {
          const setupRequestedAt = new Date();
          await tx.businessPaymentSettings.createMany({ data: [{ businessId, setupRequestedAt }], skipDuplicates: true });
          await tx.businessPaymentSettings.updateMany({ where: { businessId, setupRequestedAt: null }, data: { setupRequestedAt } });
        }
        return { completed: false, configured: false, reason: settings?.bankBin ? "CONNECTION_REQUIRED" : "BANK_MISSING", ownerNotified: create || Boolean(settings?.setupRequestedAt), payment: null, status: null };
      }
      return create ? null : { completed: false, configured: true, reason: null, ownerNotified: false, payment: null, status: null };
    });
    if (state) return state;
    const result = create ? await this.createPayos(businessId, authUserId, id) : await this.payosStatus(businessId, authUserId, id);
    const payment = result.payment as Record<string, any> | null;
    return { completed: false, configured: result.configured, reason: null, ownerNotified: false, status: result.status, payment: payment ? {
      qrCode: String(payment.qrCode || ""), amount: String(payment.amount), amountPaid: Number(payment.amountPaid || 0), amountRemaining: Number(payment.amountRemaining), reference: String(payment.description || `DH${String(payment.orderCode).slice(-7)}`),
      checkoutUrl: typeof payment.checkoutUrl === "string" && payment.checkoutUrl.startsWith("https://pay.payos.vn/") ? payment.checkoutUrl : undefined,
    } : null };
  }

  async checkAutomaticTransfer(businessId: string, authUserId: string, value: string) {
    const id = uuid(value, "orderId");
    const state = await this.bankTransferStatus(businessId, authUserId, id);
    if (state.completed || state.status !== "PAID") return state;
    const verified = await this.payosStatus(businessId, authUserId, id);
    if (!verified.payment || !Number.isSafeInteger(verified.payment.amountPaid) || verified.payment.amountPaid < verified.payment.amount || verified.payment.amountRemaining !== 0) throw new HttpError(409, "Chưa xác minh nhận đủ tiền; hệ thống sẽ kiểm tra lại.");
    try {
      await this.confirmPayos(businessId, authUserId, id);
      return { ...state, completed: true };
    } catch (error) {
      // Reconcile a concurrent successful poll/webhook without collecting or writing twice.
      const order = await prisma.order.findFirst({ where: { id, businessId }, include: { orderPayments: true } });
      if (order?.status === "COMPLETED" && order.orderPayments.some(p => p.paymentReference === `PAYOS:${order.payosOrderCode}`)) return { ...state, completed: true };
      if (error instanceof HttpError && error.statusCode === 409) {
        await prisma.order.updateMany({ where: { id, businessId, status: "DRAFT", paymentAttentionAt: null }, data: { paymentAttentionAt: new Date() } });
        return { ...state, completed: false, reconciliationRequired: true };
      }
      throw error;
    }
  }

  async payosWebhook(businessId: string, connectionId: string, input: unknown) {
    uuid(businessId, "businessId"); uuid(connectionId, "connectionId");
    const body = object(input), data = object(body.data);
    const connection = await prisma.businessPaymentConnection.findFirst({ where: { id: connectionId, businessId } });
    if (!connection) throw new HttpError(404, "Payment connection not found.");
    const credentials = decryptPaymentCredentials(businessId, connection.encryptedCredentials);
    const signature = body.signature;
    const expected = payosSignature(data, credentials.checksumKey);
    if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature) || !timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))) throw new HttpError(401, "Invalid payment signature.");
    if (data.code !== "00" || data.currency !== "VND" || !Number.isSafeInteger(data.orderCode)) return { received: true };
    const order = await prisma.order.findFirst({ where: { businessId, payosConnectionId: connectionId, payosOrderCode: String(data.orderCode) }, include: { cashier: { select: { authUserId: true } } } });
    // PayOS sends a signed test notification when registering a webhook.
    if (!order || order.status === "COMPLETED") return { received: true };
    if (!order.cashier.authUserId) throw new HttpError(409, "Tài khoản tạo đơn đã bị xóa. Vui lòng đối soát khoản thanh toán tại cửa hàng.");
    await this.checkAutomaticTransfer(businessId, order.cashier.authUserId, order.id);
    return { received: true };
  }

  async confirmBankTransfer(businessId: string, authUserId: string, value: string, input: unknown) {
    const body = object(input);
    if (body.confirmed !== true) throw new HttpError(400, "Cần kiểm tra tiền thực nhận trước khi xác nhận.");
    const id = uuid(value, "orderId");
    const userId = await actor(prisma, authUserId);
    const order = await prisma.order.findFirst({ where: { id, businessId }, include: { orderPayments: true } });
    if (!order) throw new HttpError(404, "Không tìm thấy đơn hàng.");
    if (order.cashierId !== userId) throw new HttpError(403, "Chỉ thu ngân của đơn được thu tiền.");
    if (!order.bankTransferQr || !order.bankTransferReference || order.payosOrderCode) throw new HttpError(409, "Tạo mã QR ngân hàng của cửa hàng trước khi xác nhận.");
    if (order.status === "COMPLETED" && order.orderPayments.some(p => p.paymentReference === `BANK:${order.bankTransferReference}`)) return { completed: true };
    await this.complete(businessId, authUserId, id, { confirmed: true, paymentMethod: "BANK_TRANSFER", amount: order.totalNetAmount.toFixed(2) });
    return { completed: true };
  }

  async payosStatus(businessId: string, authUserId: string, value: string) {
    const id = uuid(value, "orderId");
    const userId = await actor(prisma, authUserId);
    const order = await prisma.order.findFirst({ where: { id, businessId } });
    if (!order) throw new HttpError(404, "Order not found.");
    if (order.cashierId !== userId) throw new HttpError(403, "Only the order cashier can check this payment.");
    const credentials = await orderPayosCredentials(prisma, businessId, order);
    const configured = Boolean(credentials) || payosConfigured();
    if (!order.payosOrderCode) return { configured, payment: null, status: null };
    const data = await payosClient.get(order.payosOrderCode, credentials);
    assertPayosAmount(data, order.payosOrderCode, order.totalNetAmount);
    const stored = order.payosPayment as Record<string, unknown> | null;
    assertPayosRecipient({ ...stored, ...data }, credentials);
    return { configured, status: data.status, payment: {
      ...stored, orderCode: data.orderCode, amount: data.amount, amountPaid: data.amountPaid, amountRemaining: data.amountRemaining,
      checkoutUrl: stored?.checkoutUrl || `https://pay.payos.vn/web/${encodeURIComponent(data.id)}`,
    } };
  }

  async createPayos(businessId: string, authUserId: string, value: string) {
    const id = uuid(value, "orderId");
    // Bind each new request to an immutable store connection before contacting the provider.
    await atomic(async tx => {
      const userId = await actor(tx, authUserId);
      const order = await tx.order.findFirst({ where: { id, businessId } });
      if (!order) throw new HttpError(404, "Order not found.");
      if (order.cashierId !== userId) throw new HttpError(403, "Only the order cashier can collect payment.");
      if (order.status !== "DRAFT") throw new HttpError(409, "Only a draft can be paid.");
      if (!order.payosOrderCode) {
        if (order.bankTransferQr) throw new HttpError(409, "Legacy QR requires reconciliation before creating another payment.");
        const settings = await tx.businessPaymentSettings.findUnique({ where: { businessId } });
        let connectionId = settings?.payosConnectionId;
        if (!connectionId && settings?.bankBin && settings.accountNumber) {
          const credentials = environmentPayosCredentials(settings.bankBin, settings.accountNumber);
          if (credentials) {
            const connection = await tx.businessPaymentConnection.create({ data: { businessId, encryptedCredentials: encryptPaymentCredentials(businessId, credentials) } });
            connectionId = connection.id;
          }
        }
        if (!connectionId) throw new HttpError(503, "Store automatic payment connection required.");
        await tx.order.update({ where: { id }, data: { payosConnectionId: connectionId, payosOrderCode: String(randomInt(1_000_000_000, 281_474_976_710_655)) } });
      }
      if (!order.payosConnectionId && order.payosOrderCode && !payosConfigured()) throw new HttpError(503, "Legacy PayOS connection is not configured.");
      await openShift(tx, businessId, userId, order.shiftId);
      if (!order.totalNetAmount.gt(0) || !order.totalNetAmount.isInteger()) throw new HttpError(400, "PayOS yêu cầu số tiền nguyên dương theo VND.");
    });
    // A verified provider response must survive a DB commit retry: HTTP creation is not rolled back.
    let createdPayment: Record<string, any> | null = null;
    await atomic(async tx => {
      const userId = await actor(tx, authUserId);
      const order = await tx.order.findFirst({ where: { id, businessId } });
      if (!order || order.status !== "DRAFT") throw new HttpError(409, "Order is no longer a draft.");
      await openShift(tx, businessId, userId, order.shiftId);
      const code = order.payosOrderCode!;
      const credentials = await orderPayosCredentials(tx, businessId, order);
      // Reuse a provider request after refresh, repeated clicks or an ambiguous network failure.
      let data;
      if (order.payosPayment) data = await payosClient.get(code, credentials);
      else if (createdPayment && String(createdPayment.orderCode) === code) data = createdPayment;
      else {
        try { data = await payosClient.create(code, Number(order.totalNetAmount), id, "sale", credentials); }
        catch (error) {
          if (error instanceof HttpError && error.statusCode === 503) throw error;
          data = await payosClient.get(code, credentials);
        }
      }
      assertPayosAmount(data, code, order.totalNetAmount);
      assertPayosRecipient({ ...(order.payosPayment as Record<string, unknown> | null), ...data }, credentials);
      if (data.checkoutUrl) createdPayment = data;
      if (data.checkoutUrl && !order.payosPayment) await tx.order.update({ where: { id }, data: { payosPayment: data as Prisma.InputJsonValue } });
      if (credentials?.expectedRecipient && order.payosConnectionId) {
        await tx.businessPaymentSettings.updateMany({ where: { businessId, payosConnectionId: null, bankBin: credentials.expectedRecipient.bankBin, accountNumber: credentials.expectedRecipient.accountNumber }, data: { payosConnectionId: order.payosConnectionId, setupRequestedAt: null } });
      }
    });
    return this.payosStatus(businessId, authUserId, id);
  }

  async confirmPayos(businessId: string, authUserId: string, value: string) {
    const id = uuid(value, "orderId");
    const userId = await actor(prisma, authUserId);
    const order = await prisma.order.findFirst({ where: { id, businessId }, include: { orderPayments: true } });
    if (!order) throw new HttpError(404, "Order not found.");
    if (order.cashierId !== userId) throw new HttpError(403, "Only the order cashier can collect payment.");
    if (!order.payosOrderCode) throw new HttpError(409, "Tạo yêu cầu thanh toán PayOS trước.");
    if (order.status === "COMPLETED" && order.orderPayments.some(p => p.paymentReference === `PAYOS:${order.payosOrderCode}`)) return { completed: true };
    await this.complete(businessId, authUserId, id, { confirmed: true, paymentMethod: "BANK_TRANSFER", amount: order.totalNetAmount.toFixed(2) });
    return { completed: true };
  }

  async previewPromotion(businessId: string, value: unknown) {
    const body = object(value);
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 500) throw new HttpError(400, "items must contain 1-500 lines.");
    const lines = body.items.map(value => {
      const line = object(value);
      return { variantId: uuid(line.variantId, "variantId"), quantity: quantity(line.quantity) };
    });
    if (new Set(lines.map(line => line.variantId)).size !== lines.length) throw new HttpError(400, "Duplicate SKU.");
    return prisma.$transaction(async tx => {
      const variants = await tx.productVariant.findMany({
        where: { businessId, id: { in: lines.map(line => line.variantId) }, isActive: true },
        include: { template: { select: { id: true, categoryId: true } } },
      });
      if (variants.length !== lines.length) throw new HttpError(404, "One or more active SKUs were not found in this business.");
      const variantById = new Map(variants.map(variant => [variant.id, variant]));
      const cart: PromotionCartLine[] = lines.map(line => {
        const variant = variantById.get(line.variantId)!;
        return {
          ...line,
          productTemplateId: variant.template.id,
          categoryId: variant.template.categoryId,
          unitPrice: variant.basePrice,
        };
      });
      const gross = cart.reduce((sum, line) => sum.plus(line.unitPrice.mul(line.quantity)), zero());
      const segments = new Map<string, LotSegment[]>();
      for (const line of cart) segments.set(line.variantId, await previewSegments(tx, businessId, line.variantId, line.quantity));
      const pricing = await promotionsService.priceCart(tx, businessId, cart, segments);
      return {
        totalGrossAmount: gross.toFixed(2),
        discountAmount: pricing.total.toFixed(2),
        totalNetAmount: gross.minus(pricing.total).toFixed(2),
        promotion: pricing.label && pricing.promotionId ? { id: pricing.promotionId, name: pricing.label } : null,
        lineDiscounts: Object.fromEntries([...pricing.lineDiscounts].map(([id, amount]) => [id, amount.toFixed(2)])),
      };
    });
  }

  async list(businessId: string, query: Record<string, unknown>, customers = false, finance = false) {
    const f = filters(query, ["DRAFT", "COMPLETED", "CANCELLED"]);
    if (customers) {
      const where: Prisma.CustomerWhereInput = { businessId, ...(f.search ? { OR: [{ name: { contains: f.search, mode: "insensitive" } }, { phone: { contains: f.search } }] } : {}) };
      return prisma.$transaction(async tx => ({ items: await tx.customer.findMany({ where, skip: f.skip, take: f.pageSize, orderBy: { id: "desc" } }), pagination: pagination(f.page, f.pageSize, await tx.customer.count({ where })) }), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    }
    const sortKey = text(query.sort, "sort") ?? "createdAt_desc";
    const orderBy = orderSorts[sortKey];
    if (!orderBy) throw new HttpError(400, "Invalid sort.");
    // filters() trả mốc 00:00 UTC. Người dùng lọc theo ngày Việt Nam (UTC+7),
    // nên dời biên ngày lùi 7 giờ để không mất đơn tạo trong khoảng 00:00-07:00.
    const utcRange = f.dateRange;
    const dateRange = utcRange
      ? {
        gte: utcRange.gte ? new Date(utcRange.gte.getTime() - 7 * 3_600_000) : undefined,
        lt: utcRange.lt ? new Date(utcRange.lt.getTime() - 7 * 3_600_000) : undefined,
      }
      : undefined;
    // Tìm theo mã đơn, tên khách hoặc số điện thoại khách.
    const search: Prisma.OrderWhereInput = f.search ? {
      OR: [
        { orderCode: { contains: f.search, mode: "insensitive" } },
        { customer: { is: { name: { contains: f.search, mode: "insensitive" } } } },
        { customer: { is: { phone: { contains: f.search } } } },
      ],
    } : {};
    const where: Prisma.OrderWhereInput = { businessId, status: f.status, createdAt: dateRange, ...search };
    const compact = query.compact === "true";
    return prisma.$transaction(async tx => {
      const orders = await tx.order.findMany({ where, include: compact ? listInclude : include, skip: f.skip, take: f.pageSize, orderBy });
      // One grouped scan owns counts, sums and the status cards for the full
      // filtered result, including when the requested page itself is empty.
      const statusAgg = await tx.order.groupBy({
        by: ["status"], where,
        _count: { id: true },
        _sum: { totalNetAmount: true, discountAmount: true },
      });
      const total = statusAgg.reduce((sum, row) => sum + row._count.id, 0);
      const revenueRows = statusAgg.filter(row => f.status || row.status !== "CANCELLED");
      const revenue = {
        count: revenueRows.reduce((sum, row) => sum + row._count.id, 0),
        amount: revenueRows.reduce((sum, row) => sum.plus(row._sum.totalNetAmount ?? 0), zero()),
        discount: revenueRows.reduce((sum, row) => sum.plus(row._sum.discountAmount ?? 0), zero()),
      };

      const orderIds = orders.map(o => o.id).filter(Boolean);
      const returnStats = new Map<string, { count: number; amount: number }>();
      if (orderIds.length && typeof (tx as any).customerReturn?.groupBy === "function") {
        const grouped = await tx.customerReturn.groupBy({
          by: ["originalOrderId"],
          _count: { id: true },
          _sum: { totalRefundAmount: true },
          where: { businessId, originalOrderId: { in: orderIds }, status: "COMPLETED" },
        });
        for (const row of grouped) {
          if (row.originalOrderId) {
            returnStats.set(row.originalOrderId, {
              count: row._count.id,
              amount: Math.round(Number(row._sum?.totalRefundAmount ?? 0)),
            });
          }
        }
      }

      let draftCount = 0;
      let draftAmount = 0;
      let completedCount = 0;
      let completedAmount = 0;
      let returnedAmount = 0;

      for (const row of statusAgg) {
        const amt = Math.round(Number(row._sum?.totalNetAmount ?? 0));
        if (row.status === "DRAFT") {
          draftCount = row._count?.id ?? 0;
          draftAmount = amt;
        } else if (row.status === "COMPLETED") {
          completedCount = row._count?.id ?? 0;
          completedAmount = amt;
        }
      }
      if (typeof (tx as any).customerReturn?.aggregate === "function") {
        const retAgg = await tx.customerReturn.aggregate({
          _sum: { totalRefundAmount: true },
          where: { businessId, status: "COMPLETED", originalOrder: where },
        });
        returnedAmount = Math.round(Number(retAgg._sum?.totalRefundAmount ?? 0));
      }

      return {
        items: orders.map(o => {
          const names = (o.orderItems || [])
            .map((oi: any) => oi.variant?.template?.name)
            .filter(Boolean) as string[];
          const totalQty = (o.orderItems || []).reduce((s: number, oi: any) => s + Number(oi.quantity || 0), 0);
          const preview = names.slice(0, 2).join(", ");
          const itemsSummary = preview ? `${preview}${names.length > 2 ? ", ..." : ""} (${totalQty} SP)` : `${totalQty} SP`;
          const stats = returnStats.get(o.id);
          const { orderItems, ...listRow } = o;
          const row = {
            ...(compact ? listRow : { ...listRow, orderItems }),
            returnCount: stats?.count ?? 0,
            returnedAmount: stats?.amount ?? 0,
            itemsSummary,
          };
          // F10: gia von (COGS) va bien loi nhuan chi Owner duoc xem.
          if (!finance) {
            delete (row as Record<string, unknown>).totalCogsAmount;
            delete (row as Record<string, unknown>).grossProfit;
          }
          return row;
        }),
        pagination: pagination(f.page, f.pageSize, total),
        summary: {
          orderCount: total,
          revenueOrderCount: revenue.count,
          totalNetAmount: revenue.amount.toFixed(2),
          totalDiscountAmount: revenue.discount.toFixed(2),
          totalOrders: total,
          draftCount,
          draftAmount,
          completedCount,
          completedAmount,
          returnedAmount,
          netCompletedAmount: Math.max(0, completedAmount - returnedAmount),
        },
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async get(businessId: string, value: string, includeLedger = true, finance = false) {
    const id = uuid(value, "orderId");
    const read = async (tx: Prisma.TransactionClient) => {
      const order = await tx.order.findFirst({
        where: { id, businessId }, include: {
          ...include,
          customerReturns: {
            where: { businessId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            include: {
              cashier: { select: { id: true, fullName: true, email: true } },
              orders: { select: { id: true, orderCode: true, totalNetAmount: true, createdAt: true } },
              customerReturnItems: {
                include: {
                  variant: { select: { id: true, sku: true, template: { select: { name: true, unitOfMeasure: true } } } },
                  lotItem: { select: { id: true, lot: { select: { lotNumber: true } } } },
                }
              },
            },
          },
          exchangeFromReturn: {
            where: { businessId },
            select: { id: true, returnCode: true, totalRefundAmount: true, originalOrder: { select: { id: true, orderCode: true } } },
          },
        }
      });
      if (!order) throw new HttpError(404, "Order not found.");
      const inventoryLedger = includeLedger
        ? await tx.inventoryLedger.findMany({ where: { businessId, referenceDocType: "ORDER", referenceDocId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })
        : [];
      const result = { ...order, inventoryLedger, customerReturns: order.customerReturns ?? [], exchangeFromReturn: order.exchangeFromReturn ?? null };
      if (finance) return result;
      // F10: gia von dong, COGS va bien loi nhuan chi Owner duoc xem.
      const masked: Record<string, unknown> = { ...result };
      delete masked.totalCogsAmount;
      delete masked.grossProfit;
      masked.orderItems = (order.orderItems ?? []).map((item: Record<string, unknown>) => {
        const copy = { ...item };
        delete copy.unitCost;
        return copy;
      });
      masked.inventoryLedger = inventoryLedger.map((entry: Record<string, unknown>) => {
        const copy = { ...entry };
        delete copy.unitCost;
        delete copy.totalCostValue;
        return copy;
      });
      return masked;
    };
    // The receipt is one joined SELECT with its own consistent snapshot. Only
    // the explicit stock audit needs an additional statement and transaction.
    return includeLedger
      ? prisma.$transaction(read, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
      : read(prisma);
  }

  async createCustomer(businessId: string, value: unknown) {
    const body = object(value);
    return prisma.customer.create({
      data: {
        businessId,
        name: requiredText(body.name, "name", 150),
        phone: requiredText(body.phone, "phone", 20),
        code: optionalText(body.code, "code", 50),
        address: optionalText(body.address, "address", 255),
        note: optionalText(body.note, "note", 1000),
        avatarUrl: optionalText(body.avatarUrl, "avatarUrl", 1000),
      }
    });
  }

  async getCustomer(businessId: string, value: string) {
    const id = uuid(value, "customerId");
    const customer = await prisma.customer.findFirst({ where: { id, businessId } });
    if (!customer) throw new HttpError(404, "Customer not found.");
    return customer;
  }

  async updateCustomer(businessId: string, value: string, input: unknown) {
    const id = uuid(value, "customerId");
    const body = object(input);
    const customer = await prisma.customer.findFirst({ where: { id, businessId }, select: { id: true } });
    if (!customer) throw new HttpError(404, "Customer not found.");
    const data: Prisma.CustomerUpdateInput = { updatedAt: new Date() };
    if (body.name !== undefined) data.name = requiredText(body.name, "name", 150);
    if (body.phone !== undefined) data.phone = requiredText(body.phone, "phone", 20);
    if (body.code !== undefined) data.code = optionalText(body.code, "code", 50);
    if (body.address !== undefined) data.address = optionalText(body.address, "address", 255);
    if (body.note !== undefined) data.note = optionalText(body.note, "note", 1000);
    if (body.avatarUrl !== undefined) data.avatarUrl = optionalText(body.avatarUrl, "avatarUrl", 1000);
    try {
      return await prisma.customer.update({ where: { id }, data });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new HttpError(409, "Customer phone or code already exists in this business.");
      }
      throw error;
    }
  }

  /// Cong no theo tung don: tong don - tong phieu thu. Moc ngay van theo UTC+7.
  async getCustomerDebts(businessId: string, value: string, query: Record<string, unknown>) {
    const id = uuid(value, "customerId");
    const customer = await prisma.customer.findFirst({ where: { id, businessId }, select: { id: true } });
    if (!customer) throw new HttpError(404, "Customer not found.");
    const from = date(query.from, "from");
    const to = date(query.to, "to");
    const createdAt = from || to
      ? {
        ...(from ? { gte: new Date(from.getTime() - 7 * 3600_000) } : {}),
        ...(to ? { lt: new Date(to.getTime() + 24 * 3600_000 - 7 * 3600_000) } : {}),
      }
      : undefined;
    const orders = await prisma.order.findMany({
      where: { businessId, customerId: id, status: "COMPLETED", createdAt },
      include: { orderPayments: { select: { amount: true } } },
      orderBy: [{ createdAt: "desc" }, { orderCode: "desc" }],
      take: 500,
    });
    const items = orders.map((order) => {
      const paid = order.orderPayments.reduce((sum, payment) => sum.plus(payment.amount), zero());
      const remaining = order.totalNetAmount.minus(paid);
      return {
        id: order.id,
        code: order.orderCode,
        createdAt: (order.createdAt ?? new Date(0)).toISOString(),
        totalAmount: order.totalNetAmount.toFixed(2),
        paidAmount: paid.toFixed(2),
        remainingAmount: remaining.greaterThan(zero()) ? remaining.toFixed(2) : "0.00",
      };
    }).filter((item) => Number(item.remainingAmount) > 0);
    return { items };
  }

  async create(businessId: string, authUserId: string, value: unknown) {
    const body = object(value);
    const orderCode = requiredText(body.orderCode, "orderCode", 50);
    const customerId = body.customerId === undefined ? undefined : uuid(body.customerId, "customerId");
    const shiftId = body.shiftId === undefined ? undefined : uuid(body.shiftId, "shiftId");
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 500) throw new HttpError(400, "items must contain 1-500 lines.");
    const lines = body.items.map(value => { const line = object(value); return { variantId: uuid(line.variantId, "variantId"), quantity: quantity(line.quantity) }; });
    if (new Set(lines.map(l => l.variantId)).size !== lines.length) throw new HttpError(400, "Duplicate SKU.");
    return atomic(async tx => {
      const userId = await actor(tx, authUserId);
      const shift = await openShift(tx, businessId, userId, shiftId);
      if (customerId && !await tx.customer.findFirst({ where: { id: customerId, businessId } })) throw new HttpError(404, "Customer not found.");
      const items = [];
      const cart: PromotionCartLine[] = [];
      const segments = new Map<string, LotSegment[]>();
      let total = zero();
      for (const line of lines.sort((a, b) => a.variantId.localeCompare(b.variantId))) {
        const { variant, allocations } = await allocateStock(tx, businessId, line.variantId, line.quantity);
        segments.set(line.variantId, lotSegments(allocations));
        const subtotal = money(variant.basePrice.mul(line.quantity).toFixed(2), "subtotal");
        total = total.plus(subtotal);
        items.push({ ...line, unitPrice: variant.basePrice, unitCost: variant.costPrice, subtotal });
        cart.push({
          ...line,
          productTemplateId: variant.template.id,
          categoryId: variant.template.categoryId,
          unitPrice: variant.basePrice,
        });
      }
      money(total.toFixed(2), "totalGrossAmount");
      const pricing = await promotionsService.priceCart(tx, businessId, cart, segments);
      const discountAmount = pricing.total;
      const discountedItems = items.map(item => ({
        ...item,
        discountAmount: pricing.lineDiscounts.get(item.variantId) ?? zero(),
      }));
      const totalNetAmount = total.minus(discountAmount);
      money(totalNetAmount.toFixed(2), "totalNetAmount");
      return tx.order.create({
        data: {
          businessId,
          shiftId: shift.id,
          cashierId: userId,
          customerId,
          orderCode,
          status: "DRAFT",
          totalGrossAmount: total,
          discountAmount,
          totalNetAmount,
          promotionId: pricing.orderLevel && pricing.plan.orderLevelAmount.gt(0) ? pricing.orderLevel.promotion.id : undefined,
          promotionSnapshot: (pricing.snapshot as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
          orderItems: { create: discountedItems },
        },
        include,
      });
    });
  }

  async complete(businessId: string, authUserId: string, value: string, input: unknown) {
    const id = uuid(value, "orderId");
    const body = object(input);
    if (body.confirmed !== true) throw new HttpError(400, "confirmed must be true after verifying receipt of payment.");
    if (body.paymentMethod !== "CASH" && body.paymentMethod !== "BANK_TRANSFER") throw new HttpError(400, "paymentMethod must be CASH or BANK_TRANSFER.");
    const paymentMethod = body.paymentMethod;
    const amount = money(body.amount, "amount");
    if (amount.lt(0)) throw new HttpError(400, "Payment cannot be negative.");
    const suppliedReference = body.paymentReference === undefined ? undefined : requiredText(body.paymentReference, "paymentReference", 100);
    // Tender and change belong to the receipt; cash income remains the order total.
    const cashReceived = body.cashReceived === undefined ? null : money(body.cashReceived, "cashReceived");
    if (cashReceived !== null && paymentMethod !== "CASH") throw new HttpError(400, "Tiền khách đưa chỉ áp dụng cho thanh toán tiền mặt.");
    return atomic(async tx => {
      const userId = await actor(tx, authUserId);
      const order = await tx.order.findFirst({ where: { id, businessId }, include });
      if (!order) throw new HttpError(404, "Order not found.");
      if (order.status !== "DRAFT") throw new HttpError(409, "Only a draft can be paid; check order details before retrying.");
      const completedPaymentMethod = order.totalNetAmount.isZero() ? "PROMOTION" : paymentMethod;
      await openShift(tx, businessId, userId, order.shiftId);
      if (order.cashierId !== userId) throw new HttpError(403, "Only the order cashier can complete this draft.");
      if (!amount.eq(order.totalNetAmount)) throw new HttpError(400, "Payment must equal the order total.");
      let paymentReference = suppliedReference;
      if (completedPaymentMethod === "BANK_TRANSFER" && order.payosOrderCode) {
        const data = await payosClient.get(order.payosOrderCode, await orderPayosCredentials(tx, businessId, order));
        assertPayosAmount(data, order.payosOrderCode, order.totalNetAmount);
        assertPayosRecipient({ ...(order.payosPayment as Record<string, unknown> | null), ...data }, await orderPayosCredentials(tx, businessId, order));
        if (data.status !== "PAID" || !Number.isSafeInteger(data.amountPaid) || data.amountPaid < Number(amount) || data.amountRemaining !== 0) throw new HttpError(409, "PayOS chưa xác nhận nhận đủ tiền. Kiểm tra lại sau khi khách chuyển khoản.");
        paymentReference = `PAYOS:${order.payosOrderCode}`;
      } else if (completedPaymentMethod === "BANK_TRANSFER") {
        if (!order.bankTransferQr || !order.bankTransferReference) throw new HttpError(409, "Tạo mã QR từ tài khoản ngân hàng của cửa hàng trước khi xác nhận đã nhận tiền.");
        await requireBankOwner(tx, businessId, authUserId);
        paymentReference = `BANK:${order.bankTransferReference}`;
      } else if (order.payosOrderCode) {
        await assertPayosUnpaid(order.payosOrderCode, false, await orderPayosCredentials(tx, businessId, order));
      }
      if (cashReceived !== null && completedPaymentMethod !== "CASH") throw new HttpError(400, "Đơn được giảm toàn bộ không cần ghi nhận tiền khách đưa.");
      if (cashReceived !== null && cashReceived.lt(amount)) throw new HttpError(400, "Tiền khách đưa chưa đủ thanh toán đơn hàng.");
      const changeAmount = cashReceived === null ? null : cashReceived.minus(amount);
      if (amount.isZero() && !order.totalNetAmount.isZero()) throw new HttpError(400, "A zero payment is allowed only for a fully discounted order.");
      if (order.orderPayments.length) throw new HttpError(409, "Draft already has payments; reconciliation required.");
      if (!order.orderItems.length) throw new HttpError(409, "Empty draft contents; reconciliation required.");
      const cart: PromotionCartLine[] = order.orderItems.map(line => ({
        variantId: line.variantId,
        productTemplateId: line.variant.template.id,
        categoryId: line.variant.template.categoryId,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
      }));
      // The stock is allocated before the price is worked out, because a lot promotion discounts only the units that come from its lot.
      const sortedLines = [...order.orderItems].sort((a, b) => a.variantId.localeCompare(b.variantId));
      await lockCostVariants(tx, businessId, sortedLines.map(line => line.variantId));
      const stock = new Map<string, Awaited<ReturnType<typeof allocateStock>>>();
      for (const line of sortedLines) stock.set(line.variantId, await allocateStock(tx, businessId, line.variantId, line.quantity));
      const pricing = await promotionsService.priceCart(tx, businessId, cart, new Map([...stock].map(([variantId, { allocations }]) => [variantId, lotSegments(allocations)])));
      await promotionsService.assertPricingStillValid(tx, businessId, pricing, order.promotionSnapshot);
      if (!order.discountAmount.eq(pricing.total)) {
        throw new HttpError(409, "The order discount no longer matches its promotion. Reload the order before charging the customer.");
      }
      let cogs = zero();
      await tx.orderItem.deleteMany({ where: { orderId: id } });
      for (const line of sortedLines) {
        const { variant, allocations } = stock.get(line.variantId)!;
        const discounts = pricing.segmentsByVariant.get(line.variantId) ?? [];
        for (const [allocationIndex, { balance, quantity }] of allocations.entries()) {
          const valuation = await postInventoryCost(tx, { businessId, variantId: variant.id, quantityChanged: -quantity,
            referenceDocType: "ORDER", referenceDocId: id, createdBy: userId });
          const cost = valuation.valueChanged.negated();
          cogs = cogs.plus(cost);
          money(cogs.toFixed(2), "totalCogsAmount");
          const balanceAfter = balance.quantityOnHand - quantity;
          const part = discounts[allocationIndex];
          await tx.inventoryBalance.update({ where: { id: balance.id }, data: { quantityOnHand: balanceAfter, updatedAt: new Date(), outOfStockSince: balanceAfter === 0 ? new Date() : null } });
          await tx.orderItem.create({ data: { orderId: id, variantId: variant.id, lotItemId: balance.lotItemId, quantity, unitPrice: line.unitPrice, unitCost: valuation.unitCost, discountAmount: part?.amount ?? zero(), subtotal: line.unitPrice.mul(quantity), ...(part?.lotPromotionId ? { promotionId: part.lotPromotionId } : {}) } });
          await tx.inventoryLedger.create({ data: { businessId, variantId: variant.id, lotItemId: balance.lotItemId, transactionType: "POS_SALE", quantityChanged: -quantity, balanceAfter, unitCost: valuation.unitCost, totalCostValue: cost.negated(), referenceDocType: "ORDER", referenceDocId: id, createdBy: userId } });
        }
      }
      // Only what the order-level promotion actually gave counts as a use of it; a lot promotion that replaced it on every part leaves it unused.
      const orderLevelUsed = pricing.orderLevel !== null && pricing.plan.orderLevelAmount.gt(0);
      if (pricing.orderLevel && orderLevelUsed) {
        await tx.promotionRedemption.create({
          data: {
            businessId,
            promotionId: pricing.orderLevel.promotion.id,
            orderId: id,
            discountAmount: pricing.plan.orderLevelAmount,
          },
        });
      }
      await tx.orderPayment.create({ data: { orderId: id, shiftId: order.shiftId, paymentMethod: completedPaymentMethod, amount, paymentReference, cashReceived, changeAmount } });
      if (completedPaymentMethod === "CASH") {
        await tx.cashTransaction.create({
          data: {
            businessId,
            shiftId: order.shiftId,
            transactionType: "IN",
            category: "POS_SALE",
            amount,
            refDocType: "ORDER",
            refDocId: id,
            recipientOrPayer: order.customer?.name ?? "Khách lẻ",
            notes: `Thu tiền mặt hóa đơn ${order.orderCode}`,
            createdBy: userId,
          },
        });
      }
      return tx.order.update({ where: { id }, data: { status: "COMPLETED", totalCogsAmount: cogs, grossProfit: order.totalNetAmount.minus(cogs) }, include });
    });
  }

  async cancel(businessId: string, authUserId: string, value: string, options: { finance: boolean }) {
    const id = uuid(value, "orderId");
    return atomic(async tx => {
      const userId = await actor(tx, authUserId);
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${id}::uuid AND business_id = ${businessId}::uuid FOR UPDATE`;
      const order = await tx.order.findFirst({ where: { id, businessId }, include });
      if (!order) throw new HttpError(404, "Order not found.");
      if (order.status === "DRAFT") {
        if (order.cashierId !== userId) throw new HttpError(403, "Only the cashier can cancel this draft.");
        if (order.orderPayments.length) throw new HttpError(409, "Only an unpaid draft can be cancelled.");
        if (order.payosOrderCode) {
          await openShift(tx, businessId, userId, order.shiftId);
          await assertPayosUnpaid(order.payosOrderCode, true, await orderPayosCredentials(tx, businessId, order));
        }
        return tx.order.update({ where: { id }, data: { status: "CANCELLED" }, include });
      }
      if (order.status === "CANCELLED") return order;
      // F10: huy hoa don da hoan tat chi chu cua hang duoc thuc hien. Nhan vien
      // chi duoc huy don nhap chua thanh toan.
      if (!options.finance) throw new HttpError(403, "Chi chu cua hang moi duoc huy hoa don da hoan tat.");
      if (await tx.customerReturn.count({ where: { businessId, originalOrderId: id, status: { not: "CANCELLED" } } })) {
        throw new HttpError(409, "Don da co phieu tra hang. Hay xu ly tra hang truoc khi huy don.");
      }
      // Restore the original cost snapshot; a later receipt may have changed current AVCO.
      await lockCostVariants(tx, businessId, order.orderItems.map(item => item.variantId));
      for (const item of order.orderItems) {
        const valuation = await postInventoryCost(tx, { businessId, variantId: item.variantId, quantityChanged: item.quantity,
          valueChanged: item.unitCost.mul(item.quantity), referenceDocType: "ORDER_CANCEL", referenceDocId: id, createdBy: userId });
        const balance = await tx.inventoryBalance.findFirst({
          where: { businessId, variantId: item.variantId, lotItemId: item.lotItemId },
        });
        const quantityOnHand = (balance?.quantityOnHand ?? 0) + item.quantity;
        if (balance) {
          await tx.inventoryBalance.update({
            where: { id: balance.id },
            data: {
              quantityOnHand,
              outOfStockSince: quantityOnHand > 0 ? null : balance.outOfStockSince,
              updatedAt: new Date(),
            },
          });
        } else {
          await tx.inventoryBalance.create({
            data: { businessId, variantId: item.variantId, lotItemId: item.lotItemId, quantityOnHand: item.quantity },
          });
        }
        await tx.inventoryLedger.create({
          data: {
            businessId,
            variantId: item.variantId,
            lotItemId: item.lotItemId,
            transactionType: "STOCK_ADJUSTMENT_IN",
            quantityChanged: item.quantity,
            balanceAfter: quantityOnHand,
            unitCost: item.unitCost,
            totalCostValue: valuation.valueChanged,
            referenceDocType: "ORDER_CANCEL",
            referenceDocId: id,
            createdBy: userId,
          },
        });
      }
      // Hoan lai tien mat cho khach tu ke hien tai.
      const cashPayments = order.orderPayments.filter((payment) => payment.paymentMethod === "CASH");
      if (cashPayments.length) {
        const activeShift = await tx.cashShift.findFirst({
          where: { businessId, userId, status: "OPEN" },
          orderBy: { openedAt: "desc" },
        });
        if (!activeShift) throw new HttpError(409, "Open a cash shift owned by the current user first.");
        for (const payment of cashPayments) {
          await tx.cashTransaction.create({
            data: {
              businessId,
              shiftId: activeShift.id,
              transactionType: "OUT",
              category: "ORDER_CANCEL_REFUND",
              amount: payment.amount,
              refDocType: "ORDER",
              refDocId: id,
              recipientOrPayer: order.customer?.name || "Khách lẻ",
              notes: `Hoàn tiền hủy hóa đơn ${order.orderCode}`,
              createdBy: userId,
            },
          });
        }
      }
      // Tra lai luot dung khuyen mai cho don nay.
      await tx.promotionRedemption.deleteMany({ where: { businessId, orderId: id } });
      return tx.order.update({ where: { id }, data: { status: "CANCELLED" }, include });
    });
  }
}

export const salesService = new SalesService();

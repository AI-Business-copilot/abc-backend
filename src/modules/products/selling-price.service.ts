import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";
import { lockCostVariants } from "../inventory/inventory-cost";
import { actor, atomic, isPurchaseOwner, ownerActor } from "../purchases/purchases-transaction";
import { object } from "../purchases/purchases.input";
import { uuid } from "../purchases/purchases.query";
import { calculateSellingPrice, parseSellingPricePolicy, reverseDiscount, type PriceCalculation, type SellingPricePolicy } from "./selling-price-policy";
import { storePricePolicy } from "./selling-price-defaults-store";
import { calculateStoreSellingPrice, type StorePriceCalculation } from "./selling-price-defaults-calculation";

type Tx = Prisma.TransactionClient;
type PolicyRow = { variantId: string; config: SellingPricePolicy; version: number; source?: "CUSTOM" | "STORE" };
type VariantState = { id: string; sku: string; basePrice: Prisma.Decimal; updatedAt: Date | null };
export type SellingPriceProposal = PriceCalculation & {
  variantId: string; sku: string; oldPrice: string; cost: string; quantity: number;
  fingerprint: string; policyVersion: number; policy: SellingPricePolicy;
  action: "AUTO" | "REVIEW" | "KEEP" | "BLOCKED";
  requiresReview?: boolean;
};
type PriceEvent = { id: string; sequence: string; sourceType: string; sourceId: string; policyVersion: number;
  policy: SellingPricePolicy; decision: SellingPriceProposal; expectedFingerprint: string;
  status: string; createdAt: Date; createdBy: string | null; reviewedAt: Date | null; reviewedBy: string | null };

export async function sellingPriceSchemaReady(tx: Tx) {
  const rows = await tx.$queryRaw<{ ready: boolean }[]>`SELECT
    to_regclass('public.product_selling_price_policies') IS NOT NULL
    AND to_regclass('public.product_selling_price_events') IS NOT NULL AS ready`;
  return rows[0]?.ready === true;
}

export async function sellingPricePolicies(tx: Tx, businessId: string, variantIds: string[]) {
  if (!variantIds.length || !await sellingPriceSchemaReady(tx)) return new Map<string, PolicyRow>();
  const rows = await tx.$queryRaw<PolicyRow[]>`SELECT variant_id AS "variantId", config, version
    FROM product_selling_price_policies WHERE business_id = ${businessId}::uuid
    AND variant_id IN (${Prisma.join(variantIds.map(id => Prisma.sql`${id}::uuid`))})`;
  const policies = new Map<string, PolicyRow>(rows.map(row => [row.variantId, { ...row, source: "CUSTOM" }]));
  const defaults = await storePricePolicy(tx, businessId);
  if (defaults) {
    for (const variantId of variantIds) {
      if (!policies.has(variantId)) policies.set(variantId, { variantId, ...defaults, source: "STORE" });
    }
  }
  return policies;
}

export function sellingPriceFingerprint(variant: VariantState, policy?: PolicyRow) {
  return createHash("sha256").update(JSON.stringify([variant.id, variant.basePrice.toFixed(2), variant.updatedAt?.toISOString() ?? null, policy?.version ?? 0, policy?.config ?? null])).digest("hex");
}

export function proposeSellingPrice(variant: VariantState, policy: PolicyRow, cost: Prisma.Decimal.Value, quantity: number, supplierId: string, recommendedPrice?: Prisma.Decimal.Value | null): SellingPriceProposal {
  const wrongSupplier = policy.config.mode === "SUPPLIER" && policy.config.supplierId !== supplierId;
  const calculation: StorePriceCalculation = wrongSupplier
    ? { rawPrice: null, price: null, formula: "", notice: "NCC này không phải NCC tham chiếu; giữ giá bán hiện tại.", actualMarkup: null, actualMargin: null, actualNetRate: null }
    : policy.source === "STORE" ? calculateStoreSellingPrice(policy.config, cost, recommendedPrice)
    : calculateSellingPrice(policy.config, cost, recommendedPrice);
  return { ...calculation, variantId: variant.id, sku: variant.sku, oldPrice: variant.basePrice.toFixed(2),
    cost: new Prisma.Decimal(cost).toFixed(12), quantity, fingerprint: sellingPriceFingerprint(variant, policy),
    policyVersion: policy.version, policy: policy.config,
    action: policy.config.mode === "MANUAL" || wrongSupplier ? "KEEP" : calculation.price === null ? "BLOCKED"
      : calculation.requiresReview ? "REVIEW" : policy.config.automatic ? "AUTO" : "REVIEW" };
}

export async function previewReceiptSellingPrices(tx: Tx, businessId: string, supplierId: string, lines: { variantId: string; quantity: number; amount: Prisma.Decimal }[]) {
  const totals = new Map<string, { quantity: number; amount: Prisma.Decimal }>();
  for (const line of lines) {
    const total = totals.get(line.variantId) ?? { quantity: 0, amount: new Prisma.Decimal(0) };
    total.quantity += line.quantity; total.amount = total.amount.plus(line.amount); totals.set(line.variantId, total);
  }
  const policies = await sellingPricePolicies(tx, businessId, [...totals.keys()]);
  if (!policies.size) return [];
  const variants = await tx.productVariant.findMany({ where: { businessId, id: { in: [...policies.keys()] } }, select: { id: true, sku: true, basePrice: true, updatedAt: true } });
  return variants.sort((a, b) => a.id.localeCompare(b.id)).map(variant => {
    const total = totals.get(variant.id)!;
    return proposeSellingPrice(variant, policies.get(variant.id)!, total.amount.div(total.quantity), total.quantity, supplierId);
  });
}

export function assertSellingPricePreview(current: SellingPriceProposal[], expected: unknown) {
  if (expected === undefined) return; // Existing clients can receive, but cannot choose an unreviewed price.
  if (!Array.isArray(expected) || JSON.stringify(current) !== JSON.stringify(expected)) {
    throw new HttpError(409, "Giá bán hoặc chính sách đã thay đổi từ lúc kiểm tra phiếu. Quay lại kiểm đếm và xem trước lại.");
  }
}

async function variantState(tx: Tx, businessId: string, variantId: string) {
  const row = await tx.productVariant.findFirst({ where: { businessId, id: variantId }, select: { id: true, sku: true, basePrice: true, updatedAt: true } });
  if (!row) throw new HttpError(404, "Không tìm thấy SKU trong cửa hàng.");
  return row;
}

async function eventById(tx: Tx, businessId: string, variantId: string, id: string) {
  const rows = await tx.$queryRaw<PriceEvent[]>`SELECT id, sequence::text, source_type AS "sourceType", source_id AS "sourceId",
    policy_version AS "policyVersion", policy, decision, expected_fingerprint AS "expectedFingerprint", status,
    created_at AS "createdAt", created_by AS "createdBy", reviewed_at AS "reviewedAt", reviewed_by AS "reviewedBy"
    FROM product_selling_price_events WHERE business_id = ${businessId}::uuid AND variant_id = ${variantId}::uuid AND id = ${id}::uuid`;
  return rows[0];
}

/** Caller holds the SKU lock; price and its evidence commit with the originating transaction. */
export async function recordSellingPrice(tx: Tx, businessId: string, proposal: SellingPriceProposal, sourceType: string, sourceId: string, createdBy: string | null, choice?: boolean) {
  const prior = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM product_selling_price_events
    WHERE business_id = ${businessId}::uuid AND variant_id = ${proposal.variantId}::uuid AND source_type = ${sourceType} AND source_id = ${sourceId}`;
  if (prior.length) return { applied: false, pending: false };
  const apply = proposal.price !== null && proposal.action !== "KEEP" && proposal.action !== "BLOCKED"
    && (!proposal.requiresReview || choice === true)
    && (choice === true || (choice === undefined && proposal.action === "AUTO"));
  const status = apply ? "APPLIED" : choice === false || proposal.action === "KEEP" ? "KEPT" : proposal.price === null ? "BLOCKED" : "PENDING";
  if (apply) {
    await tx.productVariant.update({ where: { id: proposal.variantId }, data: { basePrice: new Prisma.Decimal(proposal.price!), updatedAt: new Date() } });
  }
  const current = await variantState(tx, businessId, proposal.variantId);
  const fingerprint = sellingPriceFingerprint(current, { variantId: proposal.variantId, config: proposal.policy, version: proposal.policyVersion });
  await tx.$executeRaw`INSERT INTO product_selling_price_events
    (business_id,variant_id,source_type,source_id,policy_version,policy,decision,expected_fingerprint,status,created_by)
    VALUES (${businessId}::uuid,${proposal.variantId}::uuid,${sourceType},${sourceId},${proposal.policyVersion},
    ${JSON.stringify(proposal.policy)}::jsonb,${JSON.stringify(proposal)}::jsonb,${fingerprint},${status},${createdBy}::uuid)`;
  return { applied: apply, pending: status === "PENDING" };
}

export function receiptPriceChoices(value: unknown, owner: boolean, proposals: SellingPriceProposal[], hasPreview: boolean) {
  if (value === undefined) return new Map<string, boolean>();
  if (!owner || !hasPreview) throw new HttpError(403, "Chỉ chủ cửa hàng được chọn áp dụng giá từ phiếu đã xem trước.");
  if (!Array.isArray(value) || value.length > proposals.length) throw new HttpError(400, "Lựa chọn giá bán không hợp lệ.");
  const choices = new Map<string, boolean>();
  for (const raw of value) {
    const row = object(raw), id = uuid(row.variantId, "variantId");
    const proposal = proposals.find(p => p.variantId === id);
    if (!proposal || typeof row.apply !== "boolean" || choices.has(id) || (row.apply && proposal.price === null)) throw new HttpError(400, "Lựa chọn giá bán không hợp lệ.");
    choices.set(id, row.apply);
  }
  return choices;
}

async function requireSchema(tx: Tx) {
  if (!await sellingPriceSchemaReady(tx)) throw new HttpError(503, "Cần cập nhật CSDL chính sách giá bán GA-07 trước khi sử dụng.");
}

export async function sellingPriceDetail(tx: Tx, businessId: string, variantId: string, userId: string, offset = 0) {
  await requireSchema(tx);
  const variant = await variantState(tx, businessId, variantId);
  const policy = (await sellingPricePolicies(tx, businessId, [variantId])).get(variantId);
  const suppliers = await tx.supplierProduct.findMany({ where: { businessId, variantId, isActive: true, supplier: { isActive: true } }, select: { supplierId: true, supplier: { select: { name: true } } } });
  const lastReceipt = await tx.purchaseReceipt.findFirst({ where: { businessId, status: "RECEIVED", purchaseReceiptItems: { some: { variantId } } },
    orderBy: [{ recordedAt: { sort: "desc", nulls: "last" } }, { receivedAt: "desc" }, { id: "desc" }],
    select: { id: true, receiptCode: true, purchaseReceiptItems: { where: { variantId }, select: { receivedQty: true, actualCost: true, purchasePrice: true, purchaseQty: true } } } });
  let latestCost: string | null = null;
  if (lastReceipt) {
    const quantity = lastReceipt.purchaseReceiptItems.reduce((n, item) => n + item.receivedQty, 0);
    const amount = lastReceipt.purchaseReceiptItems.reduce((n, item) => n.plus(item.purchasePrice != null && item.purchaseQty != null ? item.purchasePrice.mul(item.purchaseQty) : item.actualCost.mul(item.receivedQty)), new Prisma.Decimal(0));
    if (quantity > 0) latestCost = amount.div(quantity).toFixed(12);
  }
  const events = await tx.$queryRaw<PriceEvent[]>`SELECT id, sequence::text, source_type AS "sourceType", source_id AS "sourceId",
    policy_version AS "policyVersion", policy, decision, expected_fingerprint AS "expectedFingerprint", status,
    created_at AS "createdAt", created_by AS "createdBy", reviewed_at AS "reviewedAt", reviewed_by AS "reviewedBy"
    FROM product_selling_price_events WHERE business_id = ${businessId}::uuid AND variant_id = ${variantId}::uuid
    ORDER BY sequence DESC LIMIT 20 OFFSET ${offset}`;
  return { variantId, sku: variant.sku, basePrice: variant.basePrice.toFixed(2), fingerprint: sellingPriceFingerprint(variant, policy),
    policy: policy?.config ?? null, version: policy?.version ?? 0, policySource: policy?.source ?? "NONE",
    hasStorePolicy: Boolean(await storePricePolicy(tx, businessId)), canManage: await isPurchaseOwner(tx, businessId, userId),
    suppliers: suppliers.map(s => ({ id: s.supplierId, name: s.supplier.name })), latestCost, latestReceiptCode: lastReceipt?.receiptCode ?? null, events, offset };
}

export const sellingPriceService = {
  inherit: (businessId: string, authUserId: string, id: string, value: unknown) => atomic(async tx => {
    await requireSchema(tx);
    const userId = await ownerActor(tx, businessId, authUserId), variantId = uuid(id, "variantId"), body = object(value);
    await lockCostVariants(tx, businessId, [variantId]);
    const current = await variantState(tx, businessId, variantId);
    const previous = (await sellingPricePolicies(tx, businessId, [variantId])).get(variantId);
    if (body.expectedFingerprint !== sellingPriceFingerprint(current, previous)) throw new HttpError(409, "Giá hoặc thiết lập đã thay đổi. Tải lại trước khi chuyển sang thiết lập chung.");
    const defaults = await storePricePolicy(tx, businessId);
    if (!defaults) throw new HttpError(400, "Cửa hàng chưa có thiết lập giá chung.");
    await tx.$executeRaw`DELETE FROM product_selling_price_policies WHERE business_id = ${businessId}::uuid AND variant_id = ${variantId}::uuid`;
    const decision = { variantId, sku: current.sku, oldPrice: current.basePrice.toFixed(2), cost: "0", quantity: 0,
      price: null, rawPrice: null, formula: "", notice: "Đã dùng lại thiết lập chung; giữ nguyên giá đang bán.",
      actualMarkup: null, actualMargin: null, actualNetRate: null, fingerprint: String(body.expectedFingerprint),
      policyVersion: defaults.version, policy: defaults.config, action: "KEEP" };
    await tx.$executeRaw`INSERT INTO product_selling_price_events
      (business_id,variant_id,source_type,source_id,policy_version,policy,decision,expected_fingerprint,status,created_by)
      VALUES (${businessId}::uuid,${variantId}::uuid,'STORE_INHERITANCE',${randomUUID()},${defaults.version},${JSON.stringify(defaults.config)}::jsonb,
      ${JSON.stringify(decision)}::jsonb,${sellingPriceFingerprint(current, { variantId, ...defaults })},'CONFIGURED',${userId}::uuid)`;
    return sellingPriceDetail(tx, businessId, variantId, userId);
  }),
  detail: (businessId: string, authUserId: string, id: string, offset: number) => atomic(async tx => sellingPriceDetail(tx, businessId, uuid(id, "variantId"), await actor(tx, authUserId), offset)),
  preview: (value: unknown) => {
    const body = object(value), policy = parseSellingPricePolicy(body.policy);
    const cost = String(body.cost ?? "0");
    if (!/^\d+(\.\d{1,12})?$/.test(cost) || new Prisma.Decimal(cost).gte("10000000000")) throw new HttpError(400, "Giá nhập thử không hợp lệ.");
    return { policy, calculation: calculateSellingPrice(policy, cost), reverseCost: body.listPrice != null && body.discountRate != null ? reverseDiscount(body.listPrice, body.discountRate) : null };
  },
  save: (businessId: string, authUserId: string, id: string, value: unknown) => atomic(async tx => {
    await requireSchema(tx);
    const userId = await ownerActor(tx, businessId, authUserId), variantId = uuid(id, "variantId"), body = object(value);
    await lockCostVariants(tx, businessId, [variantId]);
    const current = await variantState(tx, businessId, variantId);
    const oldPolicy = (await sellingPricePolicies(tx, businessId, [variantId])).get(variantId);
    if (body.expectedFingerprint !== sellingPriceFingerprint(current, oldPolicy)) throw new HttpError(409, "Giá hoặc chính sách đã thay đổi. Tải lại trước khi lưu.");
    const policy = parseSellingPricePolicy(body.policy), version = (oldPolicy?.version ?? 0) + 1;
    if (policy.supplierId && !await tx.supplierProduct.findFirst({ where: { businessId, variantId, supplierId: policy.supplierId, isActive: true, supplier: { isActive: true } }, select: { id: true } })) throw new HttpError(400, "Chọn NCC đang cung cấp SKU này trong cửa hàng.");
    await tx.$executeRaw`INSERT INTO product_selling_price_policies (business_id,variant_id,config,version,updated_by)
      VALUES (${businessId}::uuid,${variantId}::uuid,${JSON.stringify(policy)}::jsonb,${version},${userId}::uuid)
      ON CONFLICT (variant_id) DO UPDATE SET config=EXCLUDED.config,version=EXCLUDED.version,updated_by=EXCLUDED.updated_by,updated_at=CURRENT_TIMESTAMP`;
    const calculation = sellingPriceService.preview({ policy, cost: body.cost ?? "0" }).calculation;
    if (body.applyNow !== undefined && typeof body.applyNow !== "boolean") throw new HttpError(400, "Chọn rõ có áp dụng giá ngay hay không.");
    if (body.applyNow === true) {
      if (calculation.price === null) throw new HttpError(400, calculation.notice);
      await tx.productVariant.update({ where: { id: variantId }, data: { basePrice: new Prisma.Decimal(calculation.price), updatedAt: new Date() } });
    }
    const proposal: SellingPriceProposal = { ...calculation, variantId, sku: current.sku, oldPrice: current.basePrice.toFixed(2),
      cost: String(body.cost ?? "0"), quantity: 0, fingerprint: String(body.expectedFingerprint), policyVersion: version, policy, action: "KEEP" };
    const after = await variantState(tx, businessId, variantId);
    await tx.$executeRaw`INSERT INTO product_selling_price_events (business_id,variant_id,source_type,source_id,policy_version,policy,decision,expected_fingerprint,status,created_by)
      VALUES (${businessId}::uuid,${variantId}::uuid,'CONFIGURATION',${randomUUID()},${version},${JSON.stringify(policy)}::jsonb,
      ${JSON.stringify(proposal)}::jsonb,${sellingPriceFingerprint(after, { variantId, config: policy, version })},${body.applyNow === true ? "APPLIED" : "CONFIGURED"},${userId}::uuid)`;
    return sellingPriceDetail(tx, businessId, variantId, userId);
  }),
  review: (businessId: string, authUserId: string, id: string, eventId: string, value: unknown) => atomic(async tx => {
    await requireSchema(tx);
    const userId = await ownerActor(tx, businessId, authUserId), variantId = uuid(id, "variantId"), body = object(value);
    if (typeof body.apply !== "boolean") throw new HttpError(400, "Chọn áp dụng hoặc giữ giá hiện tại.");
    await lockCostVariants(tx, businessId, [variantId]);
    const event = await eventById(tx, businessId, variantId, uuid(eventId, "eventId"));
    if (!event) throw new HttpError(404, "Không tìm thấy đề xuất giá.");
    if (event.status !== "PENDING") return sellingPriceDetail(tx, businessId, variantId, userId);
    const current = await variantState(tx, businessId, variantId);
    const policy = (await sellingPricePolicies(tx, businessId, [variantId])).get(variantId);
    if (body.apply) {
      const latest = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM product_selling_price_events
        WHERE business_id=${businessId}::uuid AND variant_id=${variantId}::uuid AND source_type IN ('PURCHASE_RECEIPT','SUPPLIER_IMPORT') ORDER BY sequence DESC LIMIT 1`;
      if (latest[0]?.id !== event.id || body.expectedFingerprint !== event.expectedFingerprint || event.expectedFingerprint !== sellingPriceFingerprint(current, policy)) throw new HttpError(409, "Đề xuất đã cũ do giá, phiếu hoặc chính sách thay đổi. Giữ giá hiện tại và tạo đề xuất mới.");
      if (event.sourceType === "PURCHASE_RECEIPT") {
        const receipt = await tx.purchaseReceipt.findFirst({ where: { businessId, id: event.sourceId, status: "RECEIVED" }, include: { purchaseReceiptItems: { where: { variantId } } } });
        const quantity = receipt?.purchaseReceiptItems.reduce((n, item) => n + item.receivedQty, 0) ?? 0;
        const amount = receipt?.purchaseReceiptItems.reduce((n, item) => n.plus(item.purchasePrice != null && item.purchaseQty != null ? item.purchasePrice.mul(item.purchaseQty) : item.actualCost.mul(item.receivedQty)), new Prisma.Decimal(0));
        if (!quantity || quantity !== event.decision.quantity || !amount || !amount.div(quantity).toDecimalPlaces(12).eq(event.decision.cost)) throw new HttpError(409, "Phiếu nhận nguồn đã thay đổi. Không áp dụng đề xuất cũ.");
      }
      if (event.decision.price === null) throw new HttpError(409, "Đề xuất không có giá hợp lệ.");
      await tx.productVariant.update({ where: { id: variantId }, data: { basePrice: new Prisma.Decimal(event.decision.price), updatedAt: new Date() } });
    }
    await tx.$executeRaw`UPDATE product_selling_price_events SET status=${body.apply ? "APPLIED" : "KEPT"},reviewed_by=${userId}::uuid,reviewed_at=CURRENT_TIMESTAMP WHERE id=${event.id}::uuid AND business_id=${businessId}::uuid`;
    return sellingPriceDetail(tx, businessId, variantId, userId);
  }),
};

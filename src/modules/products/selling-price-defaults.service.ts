import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";
import { actor, atomic, isPurchaseOwner, ownerActor } from "../purchases/purchases-transaction";
import { object } from "../purchases/purchases.input";
import { parseSellingPricePolicy, type SellingPricePolicy } from "./selling-price-policy";
import { calculateStoreSellingPrice, roundManualStoreSellingPrice } from "./selling-price-defaults-calculation";
import { sellingPriceFingerprint, sellingPriceSchemaReady, type SellingPriceProposal } from "./selling-price.service";
import { requireStorePriceSchema, storePriceFingerprint, storePricePolicy } from "./selling-price-defaults-store";

type Tx = Prisma.TransactionClient;
type ScopeRow = {
  id: string; sku: string; name: string; oldPrice: string; fallbackCost: string;
  updatedAt: Date | null; custom: boolean; customVersion: number | null;
  receiptCost: string | null; receiptCode: string | null; supplierMatches: boolean;
};

async function requireSchema(tx: Tx) {
  await requireStorePriceSchema(tx);
  if (!await sellingPriceSchemaReady(tx)) throw new HttpError(503, "Cần cập nhật cơ sở dữ liệu chính sách giá bán trước khi sử dụng.");
}

async function parsePolicy(tx: Tx, businessId: string, value: unknown) {
  const policy = parseSellingPricePolicy(value);
  if (policy.mode === "SUPPLIER" || policy.mode === "COST_PLUS") {
    const stored = await storePricePolicy(tx, businessId);
    // Existing configurations keep working, but new supplier/expense rules belong to individual SKUs.
    if (!stored || JSON.stringify(policy) !== JSON.stringify(parseSellingPricePolicy(stored.config))) {
      throw new HttpError(400, "Giá nhà cung cấp và chi phí bán hàng cần được thiết lập riêng cho từng mặt hàng. Chọn cách tính theo phần trăm để thiết lập chung.");
    }
  }
  if (policy.supplierId && !await tx.supplier.findFirst({ where: { businessId, id: policy.supplierId, isActive: true }, select: { id: true } })) {
    throw new HttpError(400, "Chọn nhà cung cấp đang hoạt động trong cửa hàng.");
  }
  if (policy.mode === "MANUAL" || policy.mode === "MARKUP" || policy.mode === "MARGIN") {
    policy.rounding = "UP_5000";
  }
  return policy;
}

async function detail(tx: Tx, businessId: string, userId: string) {
  await requireSchema(tx);
  const stored = await storePricePolicy(tx, businessId);
  const counts = await tx.$queryRaw<{ total: number; custom: number }[]>`SELECT COUNT(*)::int AS total,
    COUNT(p.variant_id)::int AS custom FROM product_variants v
    JOIN product_templates t ON t.business_id = v.business_id AND t.id = v.template_id
    LEFT JOIN product_selling_price_policies p ON p.business_id = v.business_id AND p.variant_id = v.id
    WHERE v.business_id = ${businessId}::uuid AND v.is_active = true AND t.is_active = true`;
  const suppliers = await tx.supplier.findMany({ where: { businessId, isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  const count = counts[0] ?? { total: 0, custom: 0 };
  return { policy: stored?.config ?? null, version: stored?.version ?? 0,
    fingerprint: storePriceFingerprint(businessId, stored), canManage: await isPurchaseOwner(tx, businessId, userId),
    suppliers, scope: { total: count.total, custom: count.custom, inherited: count.total - count.custom } };
}

async function plan(tx: Tx, businessId: string, policy: SellingPricePolicy) {
  const stored = await storePricePolicy(tx, businessId);
  // Same received-cost basis as the per-SKU screen; quote prices never masquerade as received costs.
  const scope = await tx.$queryRaw<ScopeRow[]>`SELECT v.id, v.sku, t.name,
    v.base_price::text AS "oldPrice", v.cost_price::text AS "fallbackCost", v.updated_at AS "updatedAt",
    (p.variant_id IS NOT NULL) AS custom, p.version AS "customVersion",
    received.cost::text AS "receiptCost", received.receipt_code AS "receiptCode",
    EXISTS (SELECT 1 FROM supplier_products sp WHERE sp.business_id = v.business_id
      AND sp.variant_id = v.id AND sp.supplier_id = ${policy.supplierId}::uuid AND sp.is_active = true) AS "supplierMatches"
    FROM product_variants v JOIN product_templates t ON t.business_id = v.business_id AND t.id = v.template_id
    LEFT JOIN product_selling_price_policies p ON p.business_id = v.business_id AND p.variant_id = v.id
    LEFT JOIN LATERAL (
      SELECT r.receipt_code, ROUND(SUM(CASE WHEN i.purchase_price IS NOT NULL AND i.purchase_qty IS NOT NULL
        THEN i.purchase_price * i.purchase_qty ELSE i.actual_cost * i.received_qty END)
        / NULLIF(SUM(i.received_qty), 0), 12) AS cost
      FROM purchase_receipts r JOIN purchase_receipt_items i ON i.receipt_id = r.id
      WHERE r.business_id = v.business_id AND r.status = 'RECEIVED' AND i.variant_id = v.id
      GROUP BY r.id, r.receipt_code, r.recorded_at, r.received_at
      ORDER BY r.recorded_at DESC NULLS LAST, r.received_at DESC, r.id DESC LIMIT 1
    ) received ON true
    WHERE v.business_id = ${businessId}::uuid AND v.is_active = true AND t.is_active = true ORDER BY v.id`;
  const rows = scope.map(row => {
    const cost = row.receiptCost ?? row.fallbackCost;
    const manual = policy.mode === "MANUAL";
    const calculation = manual ? roundManualStoreSellingPrice(row.oldPrice, cost) : calculateStoreSellingPrice(policy, cost);
    const status = row.custom ? "CUSTOM"
      : policy.mode === "SUPPLIER" && !row.supplierMatches ? "SUPPLIER_MISMATCH"
      : !manual && new Prisma.Decimal(cost).lte(0) ? "MISSING_COST"
      : calculation.price === null ? "BLOCKED"
      : calculation.requiresReview ? "REVIEW"
      : new Prisma.Decimal(calculation.price).eq(row.oldPrice) ? "UNCHANGED" : "CHANGE";
    const notice = row.custom ? "Giữ thiết lập riêng của mặt hàng."
      : status === "SUPPLIER_MISMATCH" ? "Mặt hàng chưa liên kết với nhà cung cấp được chọn; giữ giá."
      : status === "MISSING_COST" ? "Tiền nhập/giá vốn đang bằng 0 hoặc chưa có dữ liệu để tính theo phần trăm; giữ nguyên giá đang bán."
      : calculation.notice;
    return { variantId: row.id, sku: row.sku, name: row.name, oldPrice: row.oldPrice, cost,
      costSource: row.receiptCost !== null ? "RECEIPT" as const : "COST" as const, receiptCode: row.receiptCode,
      status, price: status === "CHANGE" || status === "UNCHANGED" ? calculation.price : null,
      calculation, notice };
  });
  const summary = {
    total: rows.length, custom: rows.filter(row => row.status === "CUSTOM").length,
    changes: rows.filter(row => row.status === "CHANGE").length,
    unchanged: rows.filter(row => row.status === "UNCHANGED" || row.status === "KEEP").length,
    missingCost: rows.filter(row => row.status === "MISSING_COST").length,
    review: rows.filter(row => row.status === "REVIEW").length,
    blocked: rows.filter(row => row.status === "BLOCKED" || row.status === "SUPPLIER_MISMATCH" || row.status === "MISSING_COST" || row.status === "REVIEW").length,
  };
  const fingerprint = storePriceFingerprint(businessId, stored);
  const digest = createHash("sha256").update(JSON.stringify({ businessId, fingerprint, policy, scope, rows })).digest("hex");
  return { policy, fingerprint, digest, summary, rows };
}

export const sellingPriceDefaultsService = {
  detail: (businessId: string, authUserId: string) => atomic(async tx => detail(tx, businessId, await actor(tx, authUserId))),
  preview: (businessId: string, authUserId: string, value: unknown) => atomic(async tx => {
    await requireSchema(tx);
    await ownerActor(tx, businessId, authUserId);
    return plan(tx, businessId, await parsePolicy(tx, businessId, object(value).policy));
  }),
  save: (businessId: string, authUserId: string, value: unknown) => atomic(async tx => {
    await requireSchema(tx);
    const userId = await ownerActor(tx, businessId, authUserId), body = object(value);
    if (typeof body.applyNow !== "boolean") throw new HttpError(400, "Chọn rõ chỉ lưu cách tính hay áp dụng giá ngay.");
    // Serialize global settings writes, including the first insert.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${businessId}), hashtext('store-selling-price')) IS NULL AS locked`;
    const previous = await storePricePolicy(tx, businessId);
    if (body.expectedFingerprint !== storePriceFingerprint(businessId, previous)) throw new HttpError(409, "Thiết lập chung đã thay đổi. Tải lại để xem giá mới nhất.");
    const policy = await parsePolicy(tx, businessId, body.policy);
    let preview: Awaited<ReturnType<typeof plan>> | null = null;
    if (body.applyNow) {
      // Match the ordered SKU row locks used by existing price/inventory workflows.
      await tx.$queryRaw`SELECT v.id FROM product_variants v JOIN product_templates t ON t.business_id = v.business_id AND t.id = v.template_id
        WHERE v.business_id = ${businessId}::uuid AND v.is_active = true AND t.is_active = true ORDER BY v.id FOR UPDATE OF v`;
      preview = await plan(tx, businessId, policy);
      if (typeof body.expectedDigest !== "string" || body.expectedDigest !== preview.digest) throw new HttpError(409, "Sản phẩm, tiền nhập hoặc thiết lập đã thay đổi. Xem trước lại trước khi áp dụng giá.");
    }
    const version = (previous?.version ?? 0) + 1;
    await tx.$executeRaw`INSERT INTO business_selling_price_policies (business_id,config,version,updated_by)
      VALUES (${businessId}::uuid,${JSON.stringify(policy)}::jsonb,${version},${userId}::uuid)
      ON CONFLICT (business_id) DO UPDATE SET config=EXCLUDED.config,version=EXCLUDED.version,updated_by=EXCLUDED.updated_by,updated_at=CURRENT_TIMESTAMP`;
    const batchId = randomUUID(), appliedAt = new Date();
    const changes = (preview?.rows ?? []).filter(row => row.status === "CHANGE").map(row => {
      const proposal: SellingPriceProposal = { ...row.calculation, variantId: row.variantId, sku: row.sku,
        oldPrice: row.oldPrice, cost: row.cost, quantity: 0, fingerprint: preview!.fingerprint,
        policyVersion: version, policy, action: "REVIEW" };
      const fingerprint = sellingPriceFingerprint({ id: row.variantId, sku: row.sku, basePrice: new Prisma.Decimal(row.price!), updatedAt: appliedAt }, { variantId: row.variantId, config: policy, version });
      return { id: row.variantId, price: row.price, decision: proposal, fingerprint };
    });
    let applied = 0;
    if (changes.length) {
      // One price update and one audit insert keep full-store changes within a single transaction.
      const payload = JSON.stringify(changes);
      applied = await tx.$executeRaw`UPDATE product_variants v SET base_price=c.price,updated_at=${appliedAt}
        FROM jsonb_to_recordset(${payload}::jsonb) AS c(id uuid,price numeric)
        WHERE v.business_id=${businessId}::uuid AND v.id=c.id`;
      if (applied !== changes.length) throw new HttpError(409, "Danh sách mặt hàng đã thay đổi. Xem trước lại giá.");
      await tx.$executeRaw`INSERT INTO product_selling_price_events
        (business_id,variant_id,source_type,source_id,policy_version,policy,decision,expected_fingerprint,status,created_by)
        SELECT ${businessId}::uuid,c.id,'GLOBAL_CONFIGURATION',${batchId},${version},${JSON.stringify(policy)}::jsonb,
          c.decision,c.fingerprint,'APPLIED',${userId}::uuid
        FROM jsonb_to_recordset(${payload}::jsonb) AS c(id uuid,decision jsonb,fingerprint text)`;
    }
    return { detail: await detail(tx, businessId, userId), applied, blocked: preview?.summary.blocked ?? 0 };
  }),
};

import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";

export const PURCHASE_POLICY_SCHEMA_NOTICE = "Cửa hàng đang chờ cập nhật dữ liệu thanh toán. Bạn vẫn xem được đơn và phiếu; tạm thời chưa thể duyệt, nhận hàng hoặc ghi khoản chi. Liên hệ quản trị để hoàn tất cập nhật.";
const required = ["suppliers.payment_policy", "suppliers.max_payments", "purchase_orders.payment_policy", "purchase_orders.max_payments", "purchase_receipts.payment_count"];
let cached: { ready: boolean; expires: number } | undefined;
let pending: Promise<boolean> | undefined;

/** Check before opening a read transaction: a failed column query would abort that transaction. */
export async function purchasePolicySchemaReady(): Promise<boolean> {
  if (cached && cached.expires > Date.now()) return cached.ready;
  if (pending) return pending;
  pending = (async () => {
    const rows = await prisma.$queryRaw<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name IN ('suppliers', 'purchase_orders', 'purchase_receipts')
        AND column_name IN ('payment_policy', 'max_payments', 'payment_count')
    `;
    const found = new Set(rows.map(row => `${row.table_name}.${row.column_name}`));
    const ready = required.every(column => found.has(column));
    cached = { ready, expires: Date.now() + (ready ? 30_000 : 3_000) };
    return ready;
  })();
  try { return await pending; } finally { pending = undefined; }
}

export async function requirePurchasePolicySchema() {
  if (!await purchasePolicySchemaReady()) throw new HttpError(503, PURCHASE_POLICY_SCHEMA_NOTICE);
}

export function purchasePolicySchemaState(ready: boolean) {
  return { paymentPolicyAvailable: ready, schemaWarning: ready ? null : PURCHASE_POLICY_SCHEMA_NOTICE };
}

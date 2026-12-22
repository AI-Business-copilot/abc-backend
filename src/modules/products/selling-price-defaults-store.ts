import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";
import type { SellingPricePolicy } from "./selling-price-policy";

export type StorePricePolicy = { config: SellingPricePolicy; version: number };

export async function storePriceSchemaReady(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<{ ready: boolean }[]>`SELECT to_regclass('public.business_selling_price_policies') IS NOT NULL AS ready`;
  return rows[0]?.ready === true;
}

export async function requireStorePriceSchema(tx: Prisma.TransactionClient) {
  if (!await storePriceSchemaReady(tx)) throw new HttpError(503, "Cần cập nhật cơ sở dữ liệu thiết lập giá chung trước khi sử dụng.");
}

// Older deployments retain their existing SKU behavior until the additive migration is installed.
export async function storePricePolicy(tx: Prisma.TransactionClient, businessId: string): Promise<StorePricePolicy | undefined> {
  if (!await storePriceSchemaReady(tx)) return undefined;
  const rows = await tx.$queryRaw<StorePricePolicy[]>`SELECT config, version FROM business_selling_price_policies WHERE business_id = ${businessId}::uuid`;
  return rows[0];
}

export function storePriceFingerprint(businessId: string, policy?: StorePricePolicy) {
  return createHash("sha256").update(JSON.stringify([businessId, policy?.version ?? 0, policy?.config ?? null])).digest("hex");
}

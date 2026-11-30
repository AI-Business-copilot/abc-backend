import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { purchasesWriteService } from "../purchases/purchases-write.service";
import { atomic } from "../purchases/purchases-transaction";
import { addDays, businessToday } from "../ai-insights/snapshot/build-snapshot";
import type { Snapshot } from "../ai-insights/types";
import type { ReplenishmentSuggestion } from "./replenishment";

const URGENCY_RANK: Record<string, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
const asDate = (value: string | null) => (value ? new Date(`${value}T00:00:00.000Z`) : null);
const isoDate = (value: Date | null) => (value ? value.toISOString().slice(0, 10) : null);

/** Replaces the stored latest forecast of every product. Runs inside the insight persist transaction. */
export async function persistForecasts(tx: Prisma.TransactionClient, businessId: string, runId: string, snapshot: Snapshot) {
  const rows: Prisma.AiForecastCreateManyInput[] = snapshot.variants.flatMap((v) =>
    v.forecast
      ? [
          {
            businessId,
            variantId: v.variantId,
            runId,
            asOf: new Date(`${snapshot.asOf}T00:00:00.000Z`),
            status: v.forecast.status,
            model: v.forecast.model,
            confidence: v.forecast.confidence,
            dailyRate: v.forecast.dailyRate,
            result: v.forecast as unknown as Prisma.InputJsonValue,
          },
        ]
      : [],
  );
  await tx.aiForecast.deleteMany({ where: { businessId } });
  if (rows.length) await tx.aiForecast.createMany({ data: rows });
  const history = rows.filter((row) => row.status === "OK").map((row) => ({
    businessId, variantId: row.variantId, runId, asOf: row.asOf, result: row.result,
  }));
  if (history.length) await tx.aiForecastHistory.createMany({ data: history, skipDuplicates: true });
  return rows.length;
}

/**
 * Syncs suggestions with the latest analysis. A suggestion whose draft PO is still waiting for the owner is left alone;
 * a dismissed one comes back only when its snooze ends or the urgency gets worse.
 */
export async function persistReplenishment(
  tx: Prisma.TransactionClient,
  businessId: string,
  runId: string,
  suggestions: ReplenishmentSuggestion[],
  today: string,
) {
  const existing = await tx.aiReplenishmentItem.findMany({ where: { businessId }, include: { po: { select: { status: true } } } });
  const byVariant = new Map(existing.map((row) => [row.variantId, row]));
  const waitingOnDraft = (row: (typeof existing)[number]) => row.status === "ORDERED" && row.po?.status === "DRAFT";
  const seen = new Set<string>();
  const now = new Date();
  const toCreate: Prisma.AiReplenishmentItemCreateManyInput[] = [];
  let resolved = 0;

  for (const s of suggestions) {
    seen.add(s.variantId);
    const data = {
      runId,
      supplierId: s.supplierId,
      urgency: s.urgency,
      confidence: s.confidence,
      suggestedQty: s.suggestedQty,
      unitCost: s.unitCost,
      amount: s.amount,
      orderByDate: asDate(s.orderByDate),
      stockoutDate: asDate(s.stockoutDate),
      details: s.details as Prisma.InputJsonValue,
      updatedAt: now,
    };
    const current = byVariant.get(s.variantId);
    if (!current) {
      toCreate.push({ businessId, variantId: s.variantId, status: "PENDING", ...data });
      continue;
    }
    if (waitingOnDraft(current)) continue;
    const snoozeOver = current.snoozeUntil !== null && isoDate(current.snoozeUntil)! <= today;
    const escalated = (URGENCY_RANK[s.urgency] ?? 0) > (URGENCY_RANK[current.urgency] ?? 0);
    if (current.status === "DISMISSED" && !snoozeOver && !escalated) {
      await tx.aiReplenishmentItem.update({ where: { id: current.id }, data });
      continue;
    }
    await tx.aiReplenishmentItem.update({
      where: { id: current.id },
      data: { ...data, status: "PENDING", poId: null, snoozeUntil: null, handledBy: null, handledAt: null },
    });
  }
  if (toCreate.length) await tx.aiReplenishmentItem.createMany({ data: toCreate });

  for (const row of existing) {
    if (seen.has(row.variantId) || row.status === "RESOLVED" || waitingOnDraft(row)) continue;
    await tx.aiReplenishmentItem.update({ where: { id: row.id }, data: { status: "RESOLVED", updatedAt: now } });
    resolved += 1;
  }
  return { created: toCreate.length, resolved };
}

const include = {
  variant: { select: { sku: true, template: { select: { name: true, category: { select: { name: true } } } } } },
  supplier: { select: { id: true, name: true } },
  po: { select: { id: true, poCode: true, status: true } },
} satisfies Prisma.AiReplenishmentItemInclude;

type ItemRow = Prisma.AiReplenishmentItemGetPayload<{ include: typeof include }>;

function present(row: ItemRow) {
  return {
    id: row.id,
    variantId: row.variantId,
    sku: row.variant.sku,
    productName: row.variant.template?.name ?? row.variant.sku,
    category: row.variant.template?.category?.name ?? null,
    status: row.status,
    urgency: row.urgency,
    confidence: row.confidence,
    suggestedQty: row.suggestedQty,
    unitCost: Number(row.unitCost),
    amount: Number(row.amount),
    orderByDate: isoDate(row.orderByDate),
    stockoutDate: isoDate(row.stockoutDate),
    snoozeUntil: isoDate(row.snoozeUntil),
    supplierId: row.supplier?.id ?? null,
    supplierName: row.supplier?.name ?? null,
    poId: row.po?.id ?? null,
    poCode: row.po?.poCode ?? null,
    poStatus: row.po?.status ?? null,
    details: row.details,
    updatedAt: row.updatedAt,
  };
}

const LIVE_STATUSES = ["PENDING", "ORDERED"];

interface RequestedLine { id: string; qty: number | null; supplierId: string | null }

function parseRequested(body: Record<string, unknown>): RequestedLine[] {
  const lines = body.items;
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 200) throw new HttpError(400, "items must contain 1-200 lines.");
  const requested = lines.map((line: unknown) => {
    if (!line || typeof line !== "object" || Array.isArray(line)) throw new HttpError(400, "Each line must be an object.");
    const { id, qty: rawQty, supplierId } = line as Record<string, unknown>;
    const qty = rawQty === undefined ? null : Number(rawQty);
    if (typeof id !== "string") throw new HttpError(400, "Each line needs the suggestion id.");
    if (qty !== null && (!Number.isInteger(qty) || qty < 1)) throw new HttpError(400, "qty must be a positive integer.");
    return { id, qty, supplierId: typeof supplierId === "string" ? supplierId : null };
  });
  if (new Set(requested.map((r) => r.id)).size !== requested.length) throw new HttpError(400, "Duplicate suggestion in request.");
  return requested;
}

export interface DraftIssue { id: string; sku: string; level: "error" | "warning"; message: string; status: number }
interface DraftLine { row: ItemRow; supplierId: string; supplierName: string | null; qty: number; unitPrice: string; leadTime: number }
type SupplierReader = { supplierProduct: Pick<Prisma.TransactionClient["supplierProduct"], "findFirst"> };

/**
 * Checks every requested line against the supplier that will receive it. Errors are what creating the draft rejects;
 * a different supplier must be ordered from within its own minimum and multiple, while the suggested supplier only warns
 * so the owner can still fine-tune a quantity. Used by both the preview and the real creation so they never disagree.
 */
async function resolveDraftLines(db: SupplierReader, businessId: string, rows: ItemRow[], requested: RequestedLine[]) {
  const lines: DraftLine[] = [];
  const issues: DraftIssue[] = [];
  for (const request of requested) {
    const row = rows.find((r) => r.id === request.id)!;
    const sku = row.variant.sku;
    const add = (level: DraftIssue["level"], message: string, status = 400) => issues.push({ id: row.id, sku, level, message, status });
    const supplierId = request.supplierId ?? row.supplierId;
    if (!supplierId) { add("error", `Chưa có nhà cung cấp cho ${sku}. Hãy chọn nhà cung cấp trước khi tạo đơn.`); continue; }
    const offer = await db.supplierProduct.findFirst({
      where: { businessId, supplierId, variantId: row.variantId, isActive: true },
      include: { supplier: { select: { name: true } } },
    });
    if (!offer) { add("error", `Nhà cung cấp đã chọn chưa bán ${sku}.`); continue; }
    const sameSupplier = supplierId === row.supplierId;
    if (sameSupplier && !offer.supplyPrice.equals(row.unitCost)) {
      add("error", `Giá nhập ${sku} đã thay đổi. Hãy phân tích lại trước khi tạo đơn.`, 409);
      continue;
    }
    const details = row.details as { leadTimeDays?: number; incoming?: Array<{ overdue?: boolean }> };
    const leadTime = sameSupplier ? details.leadTimeDays ?? 3 : offer.leadTimeDays ?? details.leadTimeDays ?? 3;
    const qty = request.qty ?? row.suggestedQty;
    const minimum = Math.max(1, offer.minOrderQty ?? 1);
    const multiple = Math.max(1, offer.orderMultiple ?? 1);
    const level: DraftIssue["level"] = sameSupplier ? "warning" : "error";
    if (qty < minimum) add(level, `${sku}: nhà cung cấp yêu cầu đặt tối thiểu ${minimum} sản phẩm.`);
    else if (qty % multiple !== 0) add(level, `${sku}: nhà cung cấp chỉ nhận số lượng theo bội số của ${multiple}.`);
    if (Number(offer.supplyPrice) === 0) add("warning", `${sku}: giá nhập đang bằng 0; hãy kiểm tra trước khi đặt hàng.`);
    if (Array.isArray(details.incoming) && details.incoming.some((po) => po?.overdue === true)) {
      add("warning", `${sku}: có đơn đang về đã quá ngày giao dự kiến.`);
    }
    lines.push({ row, supplierId, supplierName: offer.supplier?.name ?? null, qty, unitPrice: offer.supplyPrice.toFixed(2), leadTime });
  }
  return { lines, issues };
}

function groupBySupplier(lines: DraftLine[]) {
  const groups = new Map<string, DraftLine[]>();
  for (const line of lines) groups.set(line.supplierId, [...(groups.get(line.supplierId) ?? []), line]);
  return groups;
}

async function forecastAvailability(businessId: string) {
  const [latestRun, latestForecast, today] = await Promise.all([
    prisma.aiInsightRun.findFirst({ where: { businessId }, orderBy: { startedAt: "desc" } }),
    prisma.aiForecast.findFirst({ where: { businessId }, orderBy: { asOf: "desc" }, select: { asOf: true } }),
    businessToday(),
  ]);
  const summary = latestRun?.summary as { forecastStatus?: unknown } | null | undefined;
  const ready = latestRun?.status === "SUCCEEDED" && summary?.forecastStatus === "READY" &&
    isoDate(latestRun.dataAsOf) === addDays(today, -1);
  const warnings = Array.isArray(latestRun?.warnings) ? latestRun.warnings.filter((warning) =>
    warning && typeof warning === "object" && !Array.isArray(warning) &&
    typeof warning.code === "string" && warning.code.startsWith("FORECAST_") && typeof warning.message === "string",
  ) : [];
  return { ready, runId: ready ? latestRun.id : null, asOf: latestForecast ? isoDate(latestForecast.asOf) : null, warnings };
}

export class ReplenishmentService {
  async list(businessId: string, query: Record<string, unknown>) {
    const status = typeof query.status === "string" && query.status ? query.status : null;
    if (status && !["PENDING", "ORDERED", "DISMISSED", "RESOLVED"].includes(status)) throw new HttpError(400, "status is invalid.");
    const [rows, availability] = await Promise.all([
      prisma.aiReplenishmentItem.findMany({
        where: { businessId, status: status ? status : { in: LIVE_STATUSES } },
        include,
      }),
      forecastAvailability(businessId),
    ]);
    const items = rows
      .map(present)
      .sort((a, b) => (URGENCY_RANK[b.urgency] ?? 0) - (URGENCY_RANK[a.urgency] ?? 0) || b.amount - a.amount);

    const pending = items.filter((item) => item.status === "PENDING");
    const byUrgency: Record<string, number> = {};
    for (const item of pending) byUrgency[item.urgency] = (byUrgency[item.urgency] ?? 0) + 1;
    return {
      items,
      forecastReady: availability.ready,
      forecastAsOf: availability.asOf,
      warnings: availability.warnings,
      summary: {
        pendingCount: pending.length,
        pendingAmount: pending.reduce((sum, item) => sum + item.amount, 0),
        byUrgency,
        noSupplierCount: pending.filter((item) => !item.supplierId).length,
      },
    };
  }

  async forecastDetail(businessId: string, variantId: string) {
    const [forecast, history, availability] = await Promise.all([
      prisma.aiForecast.findUnique({ where: { businessId_variantId: { businessId, variantId } } }),
      prisma.$queryRaw<Array<{ day: string; units: number }>>`
        SELECT (d.day::date)::text AS "day",
               COALESCE(m."units_sold", 0)::int AS "units"
        FROM "ai_forecasts" f
        JOIN "product_variants" v
          ON v."id" = f."variant_id" AND v."business_id" = f."business_id"
        CROSS JOIN LATERAL generate_series(
          GREATEST(f."as_of" - 55, (v."created_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date),
          f."as_of",
          INTERVAL '1 day'
        ) AS d(day)
        LEFT JOIN "channel_daily_product_metrics" m
          ON m."business_id" = f."business_id" AND m."variant_id" = f."variant_id"
         AND m."channel" = 'POS' AND m."metric_date" = d.day::date
        WHERE f."business_id" = ${businessId}::uuid AND f."variant_id" = ${variantId}::uuid
        ORDER BY d.day
      `,
      forecastAvailability(businessId),
    ]);
    if (!forecast) throw new HttpError(404, "Forecast not found.");
    return {
      asOf: isoDate(forecast.asOf), status: forecast.status, forecast: forecast.result, history,
      stale: !availability.ready || forecast.runId !== availability.runId,
    };
  }

  async setStatus(businessId: string, id: string, userId: string, body: Record<string, unknown>) {
    const status = body.status;
    if (status !== "DISMISSED" && status !== "PENDING") throw new HttpError(400, "status must be DISMISSED or PENDING.");
    let snoozeUntil: Date | null = null;
    if (status === "DISMISSED" && body.snoozeDays !== undefined && body.snoozeDays !== null) {
      const days = Number(body.snoozeDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) throw new HttpError(400, "snoozeDays must be between 1 and 365.");
      snoozeUntil = asDate(addDays(await businessToday(), days));
    }
    const result = await prisma.aiReplenishmentItem.updateMany({
      where: { id, businessId, status: { in: ["PENDING", "DISMISSED"] } },
      data: { status, snoozeUntil, handledBy: userId, handledAt: new Date() },
    });
    if (result.count === 0) throw new HttpError(404, "Suggestion not found or already ordered.");
    const row = await prisma.aiReplenishmentItem.findUniqueOrThrow({ where: { id }, include });
    return present(row);
  }

  /** Active suppliers that sell the product of a suggestion, so the owner can order from another one. */
  async suppliers(businessId: string, id: string) {
    const item = await prisma.aiReplenishmentItem.findFirst({ where: { id, businessId }, select: { variantId: true, supplierId: true } });
    if (!item) throw new HttpError(404, "Suggestion not found.");
    const offers = await prisma.supplierProduct.findMany({
      where: { businessId, variantId: item.variantId, isActive: true, supplier: { isActive: true } },
      include: { supplier: { select: { name: true } } },
    });
    return {
      items: offers
        .map((offer) => ({
          supplierId: offer.supplierId,
          supplierName: offer.supplier.name,
          supplyPrice: Number(offer.supplyPrice),
          minOrderQty: Math.max(1, offer.minOrderQty),
          orderMultiple: Math.max(1, offer.orderMultiple),
          leadTimeDays: offer.leadTimeDays,
          isPreferred: offer.isPreferred,
          isSuggested: offer.supplierId === item.supplierId,
        }))
        .sort((a, b) => Number(b.isSuggested) - Number(a.isSuggested) || Number(b.isPreferred) - Number(a.isPreferred) || a.supplyPrice - b.supplyPrice),
    };
  }

  /** Shows what creating the drafts would do, with the same checks, without writing anything. */
  async previewDraftOrders(businessId: string, body: Record<string, unknown>) {
    const requested = parseRequested(body);
    const availability = await forecastAvailability(businessId);
    if (!availability.ready) throw new HttpError(409, "Dự báo chưa được cập nhật hoặc tạm thời không khả dụng. Hãy phân tích lại trước khi tạo đơn nháp.");
    const today = await businessToday();
    const rows = await prisma.aiReplenishmentItem.findMany({
      where: { businessId, id: { in: requested.map((r) => r.id) }, status: "PENDING" },
      include,
    });
    if (rows.length !== requested.length || rows.some((row) => row.runId !== availability.runId)) {
      throw new HttpError(409, "Gợi ý đã cũ hoặc không còn chờ xử lý. Hãy phân tích lại và tải lại trang.");
    }
    const { lines, issues } = await resolveDraftLines(prisma, businessId, rows, requested);
    const groups = [...groupBySupplier(lines)].map(([supplierId, group]) => {
      const items = group.map((line) => ({
        id: line.row.id,
        variantId: line.row.variantId,
        sku: line.row.variant.sku,
        productName: line.row.variant.template?.name ?? line.row.variant.sku,
        qty: line.qty,
        unitPrice: Number(line.unitPrice),
        amount: Math.round(line.qty * Number(line.unitPrice) * 100) / 100,
        leadTimeDays: line.leadTime,
      }));
      return {
        supplierId,
        supplierName: group[0].supplierName,
        expectedDeliveryDate: addDays(today, Math.max(...group.map((line) => line.leadTime))),
        total: Math.round(items.reduce((sum, item) => sum + item.amount, 0) * 100) / 100,
        lines: items,
      };
    });
    return {
      orderDate: today,
      groups,
      issues,
      total: Math.round(groups.reduce((sum, group) => sum + group.total, 0) * 100) / 100,
      canCreate: !issues.some((issue) => issue.level === "error"),
    };
  }

  /** Creates one draft PO per supplier from the selected suggestions; the owner confirms each draft in Purchases. */
  async createDraftOrders(businessId: string, authUserId: string, userId: string, body: Record<string, unknown>) {
    const requested = parseRequested(body);

    const availability = await forecastAvailability(businessId);
    if (!availability.ready) throw new HttpError(409, "Dự báo chưa được cập nhật hoặc tạm thời không khả dụng. Hãy phân tích lại trước khi tạo đơn nháp.");
    const today = await businessToday();
    return atomic(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${businessId}), hashtext('ai-insights-persist')) IS NULL AS "locked"`;
      const latestRun = await tx.aiInsightRun.findFirst({ where: { businessId }, orderBy: { startedAt: "desc" } });
      const runSummary = latestRun?.summary as { forecastStatus?: unknown } | null | undefined;
      if (!latestRun || latestRun.id !== availability.runId || latestRun.status !== "SUCCEEDED" ||
          runSummary?.forecastStatus !== "READY" || isoDate(latestRun.dataAsOf) !== addDays(today, -1)) {
        throw new HttpError(409, "Dự báo đã thay đổi. Hãy tải lại trang trước khi tạo đơn nháp.");
      }
      const rows = await tx.aiReplenishmentItem.findMany({
        where: { businessId, id: { in: requested.map((r) => r.id) }, status: "PENDING" },
        include,
      });
      if (rows.length !== requested.length || rows.some((row) => row.runId !== availability.runId)) {
        throw new HttpError(409, "Gợi ý đã cũ hoặc không còn chờ xử lý. Hãy phân tích lại và tải lại trang.");
      }

      const resolved = await resolveDraftLines(tx, businessId, rows, requested);
      const blocking = resolved.issues.find((issue) => issue.level === "error");
      if (blocking) throw new HttpError(blocking.status, blocking.message);
      const groups = groupBySupplier(resolved.lines);

      const created: Array<{ id: string; poCode: string; supplierId: string; lines: number }> = [];
      for (const [supplierId, group] of groups) {
        const expected = addDays(today, Math.max(...group.map((g) => g.leadTime)));
        const order = await purchasesWriteService.createOrderInTransaction(tx, businessId, authUserId, {
          poCode: `AI-${today.replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`,
          supplierId,
          orderDate: today,
          expectedDeliveryDate: expected,
          items: group.map((g) => ({ variantId: g.row.variantId, orderedQty: g.qty, unitPrice: g.unitPrice })),
        }, "DRAFT");
        const updated = await tx.aiReplenishmentItem.updateMany({
          where: { businessId, status: "PENDING", runId: latestRun.id, id: { in: group.map((g) => g.row.id) } },
          data: { status: "ORDERED", poId: order.id, handledBy: userId, handledAt: new Date() },
        });
        if (updated.count !== group.length) throw new HttpError(409, "Gợi ý đã thay đổi. Hãy tải lại trang.");
        created.push({ id: order.id, poCode: order.poCode, supplierId, lines: group.length });
      }
      return { orders: created };
    });
  }
}

export const replenishmentService = new ReplenishmentService();

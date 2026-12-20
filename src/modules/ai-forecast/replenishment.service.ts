import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { purchasesWriteService } from "../purchases/purchases-write.service";
import { atomic } from "../purchases/purchases-transaction";
import { addDays, businessToday } from "../ai-insights/snapshot/build-snapshot";
import { activeHides, alertHides, hideLookup, type HideRow } from "../ai-insights/alert-hides";
import { forgetLiveSupply, loadLiveSupply, presentSupply, type LiveSupply } from "../ai-insights/live-supply.service";
import { loadInsightSettings } from "../ai-insights/settings-store";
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
 * Syncs suggestions with the latest analysis. A suggestion whose draft PO (an older one, drafts are no longer
 * created) is still waiting for the owner is left alone. Every other suggestion follows the analysis: a product
 * that was ordered and is still short comes back as needing an order, and one that is covered is resolved.
 * Whether the owner hid it is kept apart, in the alert hides, and does not change the suggestion.
 */
export async function persistReplenishment(
  tx: Prisma.TransactionClient,
  businessId: string,
  runId: string,
  suggestions: ReplenishmentSuggestion[],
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

/** The stored calculation with the numbers that move during the day (stock and orders on the way) as they are now. */
function currentDetails(row: ItemRow, live?: LiveSupply): unknown {
  if (!live) return row.details;
  const base = row.details && typeof row.details === "object" && !Array.isArray(row.details) ? row.details as Record<string, unknown> : {};
  // Without a quantity still to order, the stored calculation no longer describes anything, so it is not carried over.
  const calculation = live.suggestion ? live.suggestion.details : { target: null, rawNeed: null, reorderPoint: null };
  return {
    ...base,
    ...calculation,
    stockAvailable: live.stockAvailable,
    sellableStock: live.sellableStock,
    onOrder: live.onOrder,
    incoming: live.incoming,
    position: live.sellableStock + live.onOrder,
  };
}

/**
 * A suggestion as shown to the owner. With `live`, the quantity, urgency and dates follow the stock and orders as they
 * are now (a partly ordered product shows only what is still missing); without it the stored values are shown.
 * The supplier and price stay those of the analysis, which is what an order is checked against.
 */
function present(row: ItemRow, hide?: HideRow, live?: LiveSupply) {
  const suggestion = live ? live.suggestion : null;
  const qty = live ? suggestion?.suggestedQty ?? 0 : row.suggestedQty;
  const unitCost = Number(row.unitCost);
  return {
    id: row.id,
    variantId: row.variantId,
    sku: row.variant.sku,
    productName: row.variant.template?.name ?? row.variant.sku,
    category: row.variant.template?.category?.name ?? null,
    status: row.status,
    urgency: live ? live.severity ?? row.urgency : row.urgency,
    confidence: live ? suggestion?.confidence ?? row.confidence : row.confidence,
    suggestedQty: qty,
    unitCost,
    amount: live ? Math.round(qty * unitCost * 100) / 100 : Number(row.amount),
    orderByDate: live ? suggestion?.orderByDate ?? null : isoDate(row.orderByDate),
    stockoutDate: live ? suggestion?.stockoutDate ?? (live.finding?.metrics.stockoutDate as string | undefined) ?? null : isoDate(row.stockoutDate),
    /** The day the suggestion shows again while it is hidden; null when it is not hidden. */
    hiddenUntil: hide?.hiddenUntil ?? null,
    hideId: hide?.id ?? null,
    supplierId: row.supplier?.id ?? null,
    supplierName: row.supplier?.name ?? null,
    poId: row.po?.id ?? null,
    poCode: row.po?.poCode ?? null,
    poStatus: row.po?.status ?? null,
    details: currentDetails(row, live),
    /** The state as it is now; null when it could not be re-evaluated (the stored values are shown). */
    supply: live ? presentSupply(live) : null,
    updatedAt: row.updatedAt,
  };
}

type PresentedItem = ReturnType<typeof present>;

/** Whether the product still needs the owner's attention: not covered by stock or orders (stored status when not re-evaluated). */
const needsAction = (item: PresentedItem) => (item.supply ? item.supply.state !== "COVERED" : item.status === "PENDING");

/** Live values for these products; if they cannot be read the stored ones are shown rather than failing the page. */
async function liveFor(businessId: string, variantIds: readonly string[]): Promise<Map<string, LiveSupply>> {
  try {
    return await loadLiveSupply(businessId, variantIds.map((variantId) => ({ variantId })));
  } catch (error) {
    console.error(`Live supply unavailable for business ${businessId}.`, error);
    return new Map();
  }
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

/** A line is flagged when the owner orders this many times the suggested quantity or more. */
export const OVER_SUGGESTION_RATIO = 1.5;

export interface OrderIssue {
  id: string; sku: string; level: "error" | "warning"; message: string; status: number;
  /**
   * OVER_SUGGESTION: far above what is still needed (a warning only). ALREADY_COVERED: the stock and the orders on the
   * way already cover the need, so ordering again risks overstock; creating needs the owner's confirmation.
   */
  code?: "OVER_SUGGESTION" | "ALREADY_COVERED";
}
interface OrderLine { row: ItemRow; supplierId: string; supplierName: string | null; qty: number; unitPrice: string; leadTime: number }
type SupplierReader = { supplierProduct: Pick<Prisma.TransactionClient["supplierProduct"], "findFirst"> };

const needsConfirmation = (issue: OrderIssue) => issue.code === "ALREADY_COVERED";
const fmtQty = (value: number) => value.toLocaleString("vi-VN", { maximumFractionDigits: 1 });

/**
 * Checks every requested line against the supplier that will receive it. Errors are what creating the order rejects;
 * a different supplier must be ordered from within its own minimum and multiple, while the suggested supplier only warns
 * so the owner can still fine-tune a quantity. The quantity still needed comes from the live stock and orders. Used by
 * both the preview and the real creation so they never disagree.
 */
async function resolveOrderLines(db: SupplierReader, businessId: string, rows: ItemRow[], requested: RequestedLine[], live: Map<string, LiveSupply>) {
  const lines: OrderLine[] = [];
  const issues: OrderIssue[] = [];
  for (const request of requested) {
    const row = rows.find((r) => r.id === request.id)!;
    const sku = row.variant.sku;
    const add = (level: OrderIssue["level"], message: string, status = 400, code?: OrderIssue["code"]) =>
      issues.push({ id: row.id, sku, level, message, status, ...(code ? { code } : {}) });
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
    const details = row.details as { leadTimeDays?: number };
    const state = live.get(row.variantId);
    const leadTime = sameSupplier ? details.leadTimeDays ?? 3 : offer.leadTimeDays ?? details.leadTimeDays ?? 3;
    // What is still needed now; the quantity of the analysis only when the product could not be re-evaluated.
    const needed = state ? state.suggestion?.suggestedQty ?? 0 : row.suggestedQty;
    const qty = request.qty ?? needed;
    if (qty < 1) { add("error", `${sku}: hàng đang về đã đủ, không còn số lượng gợi ý. Hãy nhập số lượng muốn đặt thêm.`, 409); continue; }
    const minimum = Math.max(1, offer.minOrderQty ?? 1);
    const multiple = Math.max(1, offer.orderMultiple ?? 1);
    const level: OrderIssue["level"] = sameSupplier ? "warning" : "error";
    if (qty < minimum) add(level, `${sku}: nhà cung cấp yêu cầu đặt tối thiểu ${minimum} sản phẩm.`);
    else if (qty % multiple !== 0) add(level, `${sku}: nhà cung cấp chỉ nhận số lượng theo bội số của ${multiple}.`);
    if (needed === 0 && state) {
      add("warning", `${sku}: tồn kho và ${state.onOrder > 0 ? `hàng đang về (${fmtQty(state.onOrder)} sản phẩm)` : "lượng hàng hiện có"} đã đủ cho nhu cầu hiện tại. Đặt thêm có thể gây dư hàng.`, 409, "ALREADY_COVERED");
    } else if (needed > 0 && qty >= needed * OVER_SUGGESTION_RATIO) {
      add("warning", `${sku}: bạn đặt ${fmtQty(qty)} sản phẩm, gấp ${fmtQty(qty / needed)} lần mức còn cần (${fmtQty(needed)}). Hãy kiểm tra trước khi đặt.`, 400, "OVER_SUGGESTION");
    }
    if (Number(offer.supplyPrice) === 0) add("warning", `${sku}: giá nhập đang bằng 0; hãy kiểm tra trước khi đặt hàng.`);
    if (state?.hasOverdueOrder) add("warning", `${sku}: có đơn đang về đã quá ngày giao dự kiến.`);
    lines.push({ row, supplierId, supplierName: offer.supplier?.name ?? null, qty, unitPrice: offer.supplyPrice.toFixed(2), leadTime });
  }
  return { lines, issues };
}

function groupBySupplier(lines: OrderLine[]) {
  const groups = new Map<string, OrderLine[]>();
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
  /**
   * The products to consider ordering, the ones not hidden first and the ones already covered last. Quantity, urgency
   * and dates follow the stock and the orders on the way as they are now, so a product that was partly or fully
   * ordered shows what is still missing. A hidden suggestion is still recalculated and keeps its urgency;
   * `includeHidden=false` leaves it out.
   */
  async list(businessId: string, query: Record<string, unknown>) {
    const includeHidden = !["false", "0"].includes(String(query.includeHidden ?? "true"));
    const today = await businessToday();
    const [rows, availability, hides] = await Promise.all([
      prisma.aiReplenishmentItem.findMany({ where: { businessId, status: { in: LIVE_STATUSES } }, include }),
      forecastAvailability(businessId),
      activeHides(prisma, businessId, today),
    ]);
    const live = await liveFor(businessId, rows.map((row) => row.variantId));
    const lookup = hideLookup(hides);
    const rank = (item: PresentedItem) => (!needsAction(item) ? 2 : item.hiddenUntil !== null ? 1 : 0);
    const all = rows
      .map((row) => present(row, lookup.forVariant(row.variantId), live.get(row.variantId)))
      .sort((a, b) => rank(a) - rank(b) ||
        (URGENCY_RANK[b.urgency] ?? 0) - (URGENCY_RANK[a.urgency] ?? 0) || b.amount - a.amount);
    const items = includeHidden ? all : all.filter((item) => item.hiddenUntil === null);

    // Hidden suggestions are left out of the counts, like hidden alerts are on the alerts page; covered ones need nothing.
    const pending = all.filter((item) => needsAction(item) && item.hiddenUntil === null);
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
        noSupplierCount: pending.filter((item) => !item.supplierId && item.suggestedQty > 0).length,
        hiddenCount: all.filter((item) => needsAction(item) && item.hiddenUntil !== null).length,
        coveredCount: all.filter((item) => !needsAction(item)).length,
      },
    };
  }

  async forecastDetail(businessId: string, variantId: string) {
    const [forecast, history, availability, settings] = await Promise.all([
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
      loadInsightSettings(businessId),
    ]);
    if (!forecast) throw new HttpError(404, "Forecast not found.");
    const asOf = isoDate(forecast.asOf) as string;
    // The days the shop declared closed within the 28 days the forecast covers: the forecast counts no sales on them.
    const first = addDays(asOf, 1);
    const last = addDays(asOf, 28);
    const closedRanges = settings.forecast.closedRanges
      .filter((range) => range.to >= first && range.from <= last)
      .map((range) => ({ from: range.from < first ? first : range.from, to: range.to > last ? last : range.to, note: range.note ?? null }));
    return {
      asOf, status: forecast.status, forecast: forecast.result, history, closedRanges,
      stale: !availability.ready || forecast.runId !== availability.runId,
      // The analysis this forecast was written by, so the technical facts name the same run the rest of the tab reads.
      run: { id: forecast.runId, madeAt: forecast.updatedAt.toISOString() },
    };
  }

  /** The stock over the next days of a product, the same drawing as on an alert, for the screen of the suggestions. */
  async stockProjection(businessId: string, variantId: string) {
    const live = (await loadLiveSupply(businessId, [{ variantId }])).get(variantId);
    return {
      startDate: live?.today ?? null,
      evaluatedAt: live?.evaluatedAt ?? null,
      forecastAsOf: live?.forecastAsOf ?? null,
      projection: live?.projection ?? null,
    };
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

  /** Shows what creating the orders would do, with the same checks, without writing anything. */
  async previewOrders(businessId: string, body: Record<string, unknown>) {
    const requested = parseRequested(body);
    const availability = await forecastAvailability(businessId);
    if (!availability.ready) throw new HttpError(409, "Dự báo chưa được cập nhật hoặc tạm thời không khả dụng. Hãy phân tích lại trước khi tạo đơn.");
    const today = await businessToday();
    const rows = await prisma.aiReplenishmentItem.findMany({
      where: { businessId, id: { in: requested.map((r) => r.id) }, status: { in: LIVE_STATUSES } },
      include,
    });
    if (rows.length !== requested.length || rows.some((row) => row.runId !== availability.runId)) {
      throw new HttpError(409, "Gợi ý đã cũ hoặc không còn chờ xử lý. Hãy phân tích lại và tải lại trang.");
    }
    const live = await liveFor(businessId, rows.map((row) => row.variantId));
    const { lines, issues } = await resolveOrderLines(prisma, businessId, rows, requested, live);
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
      /** True when the stock and orders already cover a product; creating then needs `confirmed: true`. */
      needsConfirmation: issues.some(needsConfirmation),
    };
  }

  /**
   * Creates one order per supplier from the selected suggestions, already placed: it counts as goods on the way and
   * the owner can still edit or cancel it in Purchases until goods are received. Nothing is sent to the supplier.
   * If the stock and the orders on the way already cover a product, creating needs `confirmed`.
   */
  async createOrders(businessId: string, authUserId: string, userId: string, body: Record<string, unknown>) {
    const requested = parseRequested(body);
    const confirmed = body.confirmed === true;

    const availability = await forecastAvailability(businessId);
    if (!availability.ready) throw new HttpError(409, "Dự báo chưa được cập nhật hoặc tạm thời không khả dụng. Hãy phân tích lại trước khi tạo đơn.");
    const today = await businessToday();
    const outcome = await atomic(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${businessId}), hashtext('ai-insights-persist')) IS NULL AS "locked"`;
      const latestRun = await tx.aiInsightRun.findFirst({ where: { businessId }, orderBy: { startedAt: "desc" } });
      const runSummary = latestRun?.summary as { forecastStatus?: unknown } | null | undefined;
      if (!latestRun || latestRun.id !== availability.runId || latestRun.status !== "SUCCEEDED" ||
          runSummary?.forecastStatus !== "READY" || isoDate(latestRun.dataAsOf) !== addDays(today, -1)) {
        throw new HttpError(409, "Dự báo đã thay đổi. Hãy tải lại trang trước khi tạo đơn.");
      }
      const rows = await tx.aiReplenishmentItem.findMany({
        where: { businessId, id: { in: requested.map((r) => r.id) }, status: { in: LIVE_STATUSES } },
        include,
      });
      if (rows.length !== requested.length || rows.some((row) => row.runId !== availability.runId)) {
        throw new HttpError(409, "Gợi ý đã cũ hoặc không còn chờ xử lý. Hãy phân tích lại và tải lại trang.");
      }

      // Read after the lock, so an order created a moment ago by someone else is already counted as on the way.
      // Without it the duplicate guard would be blind, so a product that cannot be checked stops the order.
      const live = await loadLiveSupply(businessId, rows.map((row) => ({ variantId: row.variantId })), { fresh: true });
      if (rows.some((row) => !live.has(row.variantId))) {
        throw new HttpError(409, "Chưa kiểm tra được tồn kho và đơn đang về hiện tại. Hãy phân tích lại rồi thử lại.");
      }
      const resolved = await resolveOrderLines(tx, businessId, rows, requested, live);
      const blocking = resolved.issues.find((issue) => issue.level === "error");
      if (blocking) throw new HttpError(blocking.status, blocking.message);
      const covered = resolved.issues.find(needsConfirmation);
      if (covered && !confirmed) throw new HttpError(409, covered.message);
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
        }, "ORDERED");
        // The row only remembers the latest order made from it; whether more is needed is read from the live state.
        const updated = await tx.aiReplenishmentItem.updateMany({
          where: { businessId, status: { in: LIVE_STATUSES }, runId: latestRun.id, id: { in: group.map((g) => g.row.id) } },
          data: { status: "ORDERED", poId: order.id, handledBy: userId, handledAt: new Date() },
        });
        if (updated.count !== group.length) throw new HttpError(409, "Gợi ý đã thay đổi. Hãy tải lại trang.");
        created.push({ id: order.id, poCode: order.poCode, supplierId, lines: group.length });
      }
      // The owner acted on these products, so a later alert for them starts out visible.
      await alertHides.clearForVariants(tx, businessId, rows.map((row) => row.variantId));
      return { orders: created };
    });
    forgetLiveSupply(businessId);
    return outcome;
  }
}

export const replenishmentService = new ReplenishmentService();

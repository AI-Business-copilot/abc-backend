import { demoNow } from "../../shared/dates/demo-clock";
import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { withoutFinanceMetrics } from "../../shared/finance/finance-access";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { businessDataService } from "../business-data/business-data.service";
import { attachForecasts } from "../ai-forecast/forecast-client";
import { correctionsOf, loadAccuracyWindows, measureAccuracy, levelWindows, withModelChange, type AccuracyWindow, type ForecastAccuracy } from "../ai-forecast/forecast-accuracy";
import { loadPromotionContext } from "../ai-forecast/forecast-context";
import type { ForecastFactors } from "../ai-forecast/forecast-factors";
import { factorsOf, loadFactorEvidence } from "../ai-forecast/forecast-factors.service";
import { pastCorrections, withPastDecisions, type PastCorrection } from "../ai-forecast/forecast-backtest-corrections";
import { adjustmentsOf } from "../ai-forecast/forecast-factors";
import { persistForecasts, persistReplenishment } from "../ai-forecast/replenishment.service";
import { analyze, withoutLowStockCoveredBy } from "./engine";
import { alertHides, activeHides, hideLookup, insightHiddenWhere, type HideRow } from "./alert-hides";
import { loadInsightSettings, saveInsightSettings, type SaveOptions } from "./settings-store";
import { isStockRiskType, liveInsightsFor, liveSupplyOf, STOCK_RISK_TYPES, type LiveInsight, type StoredInsight } from "./insight-live";
import { addDays, buildSnapshot, businessToday, windowStart } from "./snapshot/build-snapshot";
import { buildSalesHistory } from "./sales-history";
import { loadPromotionNotes } from "./promotion-notes";
import { withLiveLotHandling } from "../inventory/services/lot-handling";
import {
  INSIGHT_GROUPS,
  INSIGHT_GROUP_TYPES,
  INSIGHT_TYPES,
  SEVERITIES,
  groupOfType,
  type InsightGroup,
  type InsightSettings,
  type InsightType,
  type Severity,
} from "./types";

const RUN_COOLDOWN_MS = 60_000;
const STALE_RUN_MS = 15 * 60_000;
export const STALE_DATA_HOURS = 36;

function pick<T extends string>(value: unknown, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new HttpError(400, `${field} is invalid.`);
  }
  return value as T;
}

function positiveInt(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) throw new HttpError(400, "Pagination value is invalid.");
  return parsed;
}

const insightInclude = {
  variant: { select: { sku: true, template: { select: {
    name: true, category: { select: { name: true } },
    // The base unit names the quantities in the alert's sentences ("chai", "tuýp"); a product without unit rows falls
    // back on its unit of measure, as the product list does, and only then do the sentences say "cái".
    units: { where: { isBase: true, isActive: true }, select: { name: true }, take: 1 },
    unitOfMeasure: true,
  } } } },
  lotItem: { select: { expirationDate: true, lot: { select: { id: true, lotNumber: true } } } },
} satisfies Prisma.AiInsightInclude;

/** Largest number of alerts returned at once for the screen to filter itself. */
export const MAX_ALL_INSIGHTS = 500;

interface Entry { row: { priorityScore: number; lastDetectedAt: Date }; hide?: HideRow; live?: LiveInsight }

/** Not hidden first, then hidden, then the ones stock or orders already cover; by priority and recency within each. */
function orderEntries<T extends Entry>(entries: T[]): T[] {
  const rank = (entry: Entry) => (entry.live?.covered ? 2 : entry.hide ? 1 : 0);
  return entries.sort((a, b) => rank(a) - rank(b) ||
    (b.live?.priorityScore ?? b.row.priorityScore) - (a.live?.priorityScore ?? a.row.priorityScore) ||
    b.row.lastDetectedAt.getTime() - a.row.lastDetectedAt.getTime());
}

export class AiInsightsService {
  async getSettings(businessId: string): Promise<InsightSettings> {
    return loadInsightSettings(businessId);
  }

  async updateSettings(businessId: string, userId: string, input: unknown, options?: SaveOptions) {
    return (await saveInsightSettings(businessId, userId, input, options)).settings;
  }

  /**
   * Every active alert in one answer, in the order the screen shows them (not hidden first, then hidden, then the ones
   * stock or orders already cover), so the screen can filter, search and page without asking again. When there are more
   * than `MAX_ALL_INSIGHTS`, only the total comes back with `truncated`, and the screen asks for pages instead.
   */
  private async listAll(businessId: string, finance = true) {
    const where: Prisma.AiInsightWhereInput = { businessId, status: { not: "RESOLVED" } };
    const total = await prisma.aiInsight.count({ where });
    if (total > MAX_ALL_INSIGHTS) return { page: 1, pageSize: MAX_ALL_INSIGHTS, total, items: [], truncated: true };
    const [rows, hides, freshness] = await Promise.all([
      prisma.aiInsight.findMany({ where, include: insightInclude }),
      businessToday().then((today) => activeHides(prisma, businessId, today)),
      this.freshness(businessId),
    ]);
    const live = await this.liveSafely(businessId, rows);
    const lookup = hideLookup(hides);
    const entries = orderEntries(rows.map((row) => ({ row, hide: lookup.forInsight(row), live: live.get(row.id) })));
    return {
      page: 1, pageSize: Math.max(1, entries.length), total: entries.length, truncated: false,
      items: await withLiveLotHandling(businessId, entries.map((entry) => presentInsight(entry.row, freshness, entry.hide, entry.live, finance))),
    };
  }

  /**
   * Alerts that are still active, the ones not hidden first and the hidden ones after them.
   * A hidden alert is still recalculated like any other; it only moves to the end of the list.
   * `includeHidden=false` leaves the hidden ones out. `all=true` returns everything at once (see `listAll`).
   */
  async list(businessId: string, query: Record<string, unknown>, finance = true) {
    if (["true", "1"].includes(String(query.all))) return this.listAll(businessId, finance);
    const type = pick<InsightType>(query.type, INSIGHT_TYPES, "type");
    const group = pick<InsightGroup>(query.group, INSIGHT_GROUPS, "group");
    const severity = pick<Severity>(query.severity, SEVERITIES, "severity");
    const includeHidden = !["false", "0"].includes(String(query.includeHidden ?? "true"));
    const page = positiveInt(query.page, 1, 100_000);
    const pageSize = positiveInt(query.pageSize, 25, 100);
    const groupTypes = group ? INSIGHT_GROUP_TYPES[group] : undefined;
    const typeFilter = type ? (groupTypes && !groupTypes.includes(type) ? { in: [] as InsightType[] } : type)
      : groupTypes ? { in: [...groupTypes] } : undefined;
    const search = query.search === undefined || query.search === "" ? undefined : query.search;
    if (search !== undefined && (typeof search !== "string" || search.length > 100)) throw new HttpError(400, "search is invalid.");
    const needle = search?.trim();

    const baseWhere: Prisma.AiInsightWhereInput = {
      businessId,
      ...(typeFilter ? { type: typeFilter } : {}),
      ...(needle ? { variant: { OR: [
        { sku: { contains: needle, mode: "insensitive" } },
        { template: { name: { contains: needle, mode: "insensitive" } } },
      ] } } : {}),
      status: { not: "RESOLVED" },
    };
    const where: Prisma.AiInsightWhereInput = severity ? { ...baseWhere, severity } : baseWhere;
    const orderBy: Prisma.AiInsightOrderByWithRelationInput[] = [{ priorityScore: "desc" }, { lastDetectedAt: "desc" }];
    const skip = (page - 1) * pageSize;

    const today = await businessToday();
    const hides = await activeHides(prisma, businessId, today);
    const hiddenWhere = insightHiddenWhere(hides);

    // Stock-risk alerts follow the stock and orders as they are now, so their severity, and with it their order,
    // can differ from what was stored: those lists are sorted and paged here instead of in the database.
    const candidateTypes: readonly string[] = typeFilter ? (typeof typeFilter === "string" ? [typeFilter] : [...typeFilter.in]) : INSIGHT_TYPES;
    if (candidateTypes.some(isStockRiskType)) {
      const all = await prisma.aiInsight.findMany({ where: baseWhere, include: insightInclude });
      const [freshness, live] = await Promise.all([this.freshness(businessId), this.liveSafely(businessId, all)]);
      const lookup = hideLookup(hides);
      const decorated = orderEntries(all
        .map((row) => ({ row, hide: lookup.forInsight(row), live: live.get(row.id) }))
        .filter((entry) => (includeHidden || !entry.hide) && (!severity || (entry.live?.severity ?? entry.row.severity) === severity)));
              return {
        page, pageSize, total: decorated.length,
        items: await withLiveLotHandling(businessId, decorated.slice(skip, skip + pageSize).map((entry) => presentInsight(entry.row, freshness, entry.hide, entry.live, finance))),
      };
    }

    let total: number;
    let rows: InsightRow[];
    if (!hiddenWhere) {
      [total, rows] = await Promise.all([
        prisma.aiInsight.count({ where }),
        prisma.aiInsight.findMany({ where, include: insightInclude, orderBy, skip, take: pageSize }),
      ]);
    } else {
      // The visible alerts come first and the hidden ones follow, so a page can span both.
      const visibleWhere: Prisma.AiInsightWhereInput = { AND: [where, { NOT: hiddenWhere }] };
      const hiddenOnly: Prisma.AiInsightWhereInput = { AND: [where, hiddenWhere] };
      const [visibleCount, hiddenCount] = await Promise.all([
        prisma.aiInsight.count({ where: visibleWhere }),
        includeHidden ? prisma.aiInsight.count({ where: hiddenOnly }) : Promise.resolve(0),
      ]);
      total = visibleCount + hiddenCount;
      rows = skip < visibleCount
        ? await prisma.aiInsight.findMany({ where: visibleWhere, include: insightInclude, orderBy, skip, take: pageSize })
        : [];
      const missing = pageSize - rows.length;
      if (includeHidden && missing > 0) {
        rows = [...rows, ...await prisma.aiInsight.findMany({
          where: hiddenOnly, include: insightInclude, orderBy, skip: Math.max(0, skip - visibleCount), take: missing,
        })];
      }
    }
    const freshness = await this.freshness(businessId);
    const lookup = hideLookup(hides);
    return { page, pageSize, total, items: await withLiveLotHandling(businessId, rows.map((row) => presentInsight(row, freshness, lookup.forInsight(row), undefined, finance))) };
  }

  async get(businessId: string, id: string, finance = true) {
    const [row, freshness, hides] = await Promise.all([
      prisma.aiInsight.findFirst({ where: { id, businessId }, include: insightInclude }),
      this.freshness(businessId),
      businessToday().then((today) => activeHides(prisma, businessId, today)),
    ]);
    if (!row) throw new HttpError(404, "Insight not found.");
    const live = await this.liveSafely(businessId, [row]);
    const [item] = await withLiveLotHandling(businessId, [presentInsight(row, freshness, hideLookup(hides).forInsight(row), live.get(row.id), finance)]);
    return item;
  }

  /** The sales of the product behind an alert, from the series the alert rules read, so the numbers match. */
  async salesHistory(businessId: string, id: string) {
    const row = await prisma.aiInsight.findFirst({ where: { id, businessId }, select: { variantId: true } });
    if (!row) throw new HttpError(404, "Insight not found.");
    const today = await businessToday();
    const snapshot = await buildSnapshot(businessId, today, { variantId: row.variantId });
    const variant = snapshot.variants[0];
    if (!variant) return { history: null };
    // The promotions are context only: if they cannot be read, the sales are still shown.
    let promotions: Awaited<ReturnType<typeof loadPromotionNotes>> | null = null;
    try {
      promotions = await loadPromotionNotes(businessId, variant, today, windowStart(snapshot.asOf), addDays(today, 28));
    } catch (error) {
      console.error(`Promotions unavailable for business ${businessId}.`, error);
    }
    return { history: buildSalesHistory(variant, snapshot.asOf, promotions) };
  }

  /** The stock over the next days behind a stock-risk alert, drawn on the evidence screen. */
  async stockProjection(businessId: string, id: string) {
    const row = await prisma.aiInsight.findFirst({
      where: { id, businessId },
      select: { id: true, type: true, variantId: true, severity: true, valueAtRisk: true, priorityScore: true, metrics: true },
    });
    if (!row) throw new HttpError(404, "Insight not found.");
    if (!isStockRiskType(row.type)) throw new HttpError(400, "Only stock alerts have a stock projection.");
    const live = await liveSupplyOf(businessId, row);
    return {
      startDate: live?.today ?? null,
      evaluatedAt: live?.evaluatedAt ?? null,
      forecastAsOf: live?.forecastAsOf ?? null,
      projection: live?.projection ?? null,
    };
  }

  /** The live view of stock-risk alerts; if it cannot be read, the stored alerts are shown rather than failing the page. */
  private async liveSafely(businessId: string, rows: readonly StoredInsight[]): Promise<Map<string, LiveInsight>> {
    try {
      return await liveInsightsFor(businessId, rows);
    } catch (error) {
      console.error(`Live stock view unavailable for business ${businessId}.`, error);
      return new Map();
    }
  }

  /** What "current" means for a finding: produced by the latest successful run, which is recent and (for forecast-based rules) has a ready forecast. */
  private async freshness(businessId: string): Promise<Freshness> {
    const [run, today] = await Promise.all([
      prisma.aiInsightRun.findFirst({
        where: { businessId, status: "SUCCEEDED" },
        orderBy: [{ startedAt: "desc" }, { id: "desc" }],
        select: { id: true, dataAsOf: true, finishedAt: true, summary: true },
      }),
      businessToday(),
    ]);
    if (!run?.finishedAt) return { runId: null, fresh: false, forecastReady: false };
    const summary = run.summary as { forecastStatus?: unknown } | null;
    return {
      runId: run.id,
      fresh: Date.now() - run.finishedAt.getTime() <= STALE_DATA_HOURS * 3_600_000,
      forecastReady: summary?.forecastStatus === "READY" && run.dataAsOf.toISOString().slice(0, 10) === addDays(today, -1),
    };
  }

  async summary(businessId: string, finance = true) {
    const today = await businessToday();
    const hides = await activeHides(prisma, businessId, today);
    const hiddenWhere = insightHiddenWhere(hides);
    const stockTypes = [...STOCK_RISK_TYPES];
    const active: Prisma.AiInsightWhereInput = { businessId, status: { not: "RESOLVED" }, type: { notIn: stockTypes } };
    const countBy = (where: Prisma.AiInsightWhereInput) => prisma.aiInsight.groupBy({
      by: ["type", "severity"],
      where,
      _count: { _all: true },
      _sum: { valueAtRisk: true },
    });
    type Bucket = { type: string; severity: string; count: number; value: number };
    const toBuckets = (rows: Array<{ type: string; severity: string; _count: { _all: number }; _sum: { valueAtRisk: unknown } }>): Bucket[] =>
      rows.map((row) => ({ type: row.type, severity: row.severity, count: row._count._all, value: Number(row._sum.valueAtRisk ?? 0) }));
    // Hidden alerts are left out of the counts and reported on their own, so hiding really quiets the page
    // without hiding that something urgent is still there.
    const [visibleRows, hiddenRows, stockRows, latestRun] = await Promise.all([
      countBy(hiddenWhere ? { AND: [active, { NOT: hiddenWhere }] } : active),
      hiddenWhere ? countBy({ AND: [active, hiddenWhere] }) : Promise.resolve([]),
      prisma.aiInsight.findMany({
        where: { businessId, status: { not: "RESOLVED" }, type: { in: stockTypes } },
        select: { id: true, type: true, severity: true, valueAtRisk: true, priorityScore: true, variantId: true, lotItemId: true, metrics: true },
      }),
      prisma.aiInsightRun.findFirst({ where: { businessId }, orderBy: { startedAt: "desc" } }),
    ]);
    const groups = toBuckets(visibleRows);
    const hiddenGroups = toBuckets(hiddenRows);
    // Stock-risk alerts are counted as they stand now; the ones already covered by stock or orders on the way are
    // reported on their own and are not an open problem.
    const live = await this.liveSafely(businessId, stockRows);
    const lookup = hideLookup(hides);
    let covered = 0;
    for (const row of stockRows) {
      const view = live.get(row.id);
      if (view?.covered) { covered += 1; continue; }
      const bucket: Bucket = {
        type: row.type, severity: view?.severity ?? row.severity, count: 1,
        value: view ? view.valueAtRisk ?? 0 : Number(row.valueAtRisk ?? 0),
      };
      (lookup.forInsight(row) ? hiddenGroups : groups).push(bucket);
    }
    const hidden = { count: 0, bySeverity: {} as Record<string, number> };
    for (const group of hiddenGroups) {
      hidden.count += group.count;
      hidden.bySeverity[group.severity] = (hidden.bySeverity[group.severity] ?? 0) + group.count;
    }

    const byType: Record<string, number> = {};
    const bySeverity: Record<string, number> = {};
    const byGroup = Object.fromEntries(INSIGHT_GROUPS.map((group) => [group, {
      count: 0, valueAtRisk: 0, bySeverity: {} as Record<string, number>,
    }])) as Record<InsightGroup, { count: number; valueAtRisk: number; bySeverity: Record<string, number> }>;
    let valueAtRisk = 0;
    for (const group of groups) {
      byType[group.type] = (byType[group.type] ?? 0) + group.count;
      bySeverity[group.severity] = (bySeverity[group.severity] ?? 0) + group.count;
      valueAtRisk += group.value;
      const bucket = byGroup[groupOfType(group.type as InsightType)];
      bucket.count += group.count;
      bucket.valueAtRisk += group.value;
      bucket.bySeverity[group.severity] = (bucket.bySeverity[group.severity] ?? 0) + group.count;
    }

    const lastSuccess =
      latestRun?.status === "SUCCEEDED"
        ? latestRun
        : await prisma.aiInsightRun.findFirst({
            where: { businessId, status: "SUCCEEDED" },
            orderBy: { startedAt: "desc" },
          });
    const stale =
      !lastSuccess?.finishedAt || Date.now() - lastSuccess.finishedAt.getTime() > STALE_DATA_HOURS * 3_600_000;

    return {
      byType,
      bySeverity,
      totalActive: Object.values(byType).reduce((a, b) => a + b, 0),
      // F10: tong gia tri rui ro suy ra tu gia von, chi Owner duoc xem.
      valueAtRisk: finance ? valueAtRisk : null,
      byGroup: finance
        ? byGroup
        : Object.fromEntries(
            Object.entries(byGroup).map(([group, bucket]) => [
              group,
              { count: bucket.count, valueAtRisk: 0, bySeverity: bucket.bySeverity },
            ]),
          ),
      hidden,
      /** Stock-risk alerts that stock or orders already on the way now cover; they are not counted as open. */
      covered,
      stale,
      latestRun: latestRun && {
        id: latestRun.id,
        status: latestRun.status,
        triggerType: latestRun.triggerType,
        dataAsOf: latestRun.dataAsOf.toISOString().slice(0, 10),
        startedAt: latestRun.startedAt,
        finishedAt: latestRun.finishedAt,
        error: latestRun.error,
      },
      capital: (lastSuccess?.summary as { capital?: unknown } | null)?.capital ?? null,
      warnings: lastSuccess?.warnings ?? [],
    };
  }

  async run(businessId: string, triggerType: "MANUAL" | "SCHEDULED", userId: string | null) {
    const today = await businessToday();
    const asOf = addDays(today, -1);
    const run = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${businessId}), hashtext('ai-insights-persist')) IS NULL AS "locked"`;
      const recent = await tx.aiInsightRun.findFirst({ where: { businessId }, orderBy: [{ startedAt: "desc" }, { id: "desc" }] });
      if (recent) {
        const age = Date.now() - recent.startedAt.getTime();
        if (recent.status === "RUNNING" && age < STALE_RUN_MS) throw new HttpError(409, "An analysis is already running.");
        if (triggerType === "MANUAL" && age < RUN_COOLDOWN_MS) throw new HttpError(429, "Please wait a minute before analyzing again.");
      }
      const now = demoNow() ?? (await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`)[0].now;
      const startedAt = new Date(Math.max(now.getTime(), recent ? recent.startedAt.getTime() + 1 : 0));
      return tx.aiInsightRun.create({
        data: {
          businessId,
          triggerType,
          status: "RUNNING",
          startedAt,
          dataAsOf: new Date(`${asOf}T00:00:00.000Z`),
          triggeredBy: userId,
        },
      });
    });

    try {
      const settings = await this.getSettings(businessId);
      await businessDataService.rebuildPosMetrics(businessId, windowStart(asOf), asOf);
      let snapshot = await buildSnapshot(businessId, today);
      let forecastAvailable = true;
      let accuracy: ForecastAccuracy | null = null;
      let factors: ForecastFactors | null = null;
      try {
        const promotions = await loadPromotionContext(businessId, asOf);
        // The comparable past weeks of each product measure how accurate the forecasts were; a failure here only skips that.
        let windows = new Map<string, AccuracyWindow[]>();
        try {
          windows = await loadAccuracyWindows(businessId, snapshot.variants.map((variant) => variant.variantId), today);
        } catch (error) {
          console.error(`Forecast accuracy unavailable for business ${businessId}.`, error);
        }
        // The weekday, promotion and event factors past forecasts of this shop vouch for go with the next forecast, and the
        // ordinary days of the same forecasts give each product's level (`levelWindows`); a failure here only leaves the factors
        // out and reads the level from whole weeks.
        // The same evidence, cut at each past week the service scores, gives the corrections of that time, so the forecast
        // as served is scored on weeks its corrections never saw.
        const ids = snapshot.variants.map((variant) => variant.variantId);
        let backtestCorrections: Map<string, PastCorrection[]> | undefined;
        let corrections = correctionsOf(windows);
        try {
          const evidence = await loadFactorEvidence(businessId, snapshot.variants, today, settings.forecast.closedRanges);
          factors = factorsOf(evidence);
          const level = levelWindows(evidence.days, windows, evidence.models);
          corrections = withModelChange(withPastDecisions(snapshot.asOf, correctionsOf(level), level), evidence.modelSince);
          backtestCorrections = pastCorrections(snapshot.asOf, evidence, level, ids);
        } catch (error) {
          console.error(`Forecast factors unavailable for business ${businessId}.`, error);
        }
        const adjustments = adjustmentsOf(factors, ids);
        snapshot = await attachForecasts(snapshot, settings, { promotions, corrections, adjustments, backtestCorrections, intervals: factors?.intervals });
        accuracy = measureAccuracy(windows, corrections, today, await this.previousAccuracy(businessId));
      } catch (error) {
        if (!(error instanceof HttpError) || (error.statusCode !== 502 && error.statusCode !== 503)) throw error;
        console.error(`Forecast unavailable for business ${businessId}.`, error);
        forecastAvailable = false;
      }
      const analysis = analyze(snapshot, settings);
      if (!forecastAvailable) analysis.warnings.push({
        code: "FORECAST_UNAVAILABLE",
        message: "Dịch vụ dự báo tạm thời không khả dụng. Cảnh báo và gợi ý nhập dựa trên dự báo trước đó chưa được cập nhật.",
      });
      const summary = await this.persist(businessId, run.id, {
        ...analysis, hasSyntheticSku: snapshot.variants.some((variant) => variant.sku.startsWith("DEMO-")),
      }, settings, today, async (tx) => ({
        ...(forecastAvailable ? {
          forecasts: await persistForecasts(tx, businessId, run.id, snapshot),
          replenishment: await persistReplenishment(tx, businessId, run.id, analysis.replenishment),
          forecastAccuracy: accuracy,
          forecastFactors: factors,
        } : {}),
      }), forecastAvailable);
      return { runId: run.id, ...summary, warnings: analysis.warnings };
    } catch (error) {
      await prisma.aiInsightRun.updateMany({
        where: { id: run.id, businessId, status: "RUNNING" },
        data: { status: "FAILED", finishedAt: new Date(), error: error instanceof Error ? error.message.slice(0, 1000) : "Unknown error" },
      });
      throw error;
    }
  }

  /** The accuracy measured by the last successful analysis, to tell a lasting drift from a bad week. */
  private async previousAccuracy(businessId: string): Promise<ForecastAccuracy | null> {
    const last = await prisma.aiInsightRun.findFirst({
      where: { businessId, status: "SUCCEEDED" }, orderBy: [{ startedAt: "desc" }, { id: "desc" }], select: { summary: true },
    });
    const value = (last?.summary as { forecastAccuracy?: ForecastAccuracy | null } | null)?.forecastAccuracy;
    return value ?? null;
  }

  private async persist(
    businessId: string,
    runId: string,
    analysis: ReturnType<typeof analyze> & { hasSyntheticSku: boolean },
    settings: InsightSettings,
    today: string,
    extra: (tx: Prisma.TransactionClient) => Promise<Record<string, unknown>>,
    forecastAvailable: boolean,
  ) {
    return prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT pg_advisory_xact_lock(hashtext(${businessId}), hashtext('ai-insights-persist')) IS NULL AS "locked"
        `;
        const latest = await tx.aiInsightRun.findFirst({ where: { businessId }, orderBy: [{ startedAt: "desc" }, { id: "desc" }] });
        if (!latest || latest.id !== runId || latest.status !== "RUNNING") {
          throw new HttpError(409, "This analysis has been superseded. Run the analysis again.");
        }
        const existing = await tx.aiInsight.findMany({ where: { businessId } });
        const byFingerprint = new Map(existing.map((row) => [row.fingerprint, row]));
        const keptStockout = new Set(existing.filter((row) => row.type === "STOCKOUT_RISK" && row.status !== "RESOLVED").map((row) => row.variantId));
        const findings = forecastAvailable ? analysis.findings : withoutLowStockCoveredBy(analysis.findings, keptStockout);
        const seen = new Set<string>();
        const now = new Date();
        let created = 0;
        let updated = 0;
        let reopened = 0;

        const toCreate: Prisma.AiInsightCreateManyInput[] = [];
        for (const finding of findings) {
          seen.add(finding.fingerprint);
          const common = {
            severity: finding.severity,
            reasonCode: finding.reasonCode,
            suggestedAction: finding.suggestedAction,
            metrics: finding.metrics as Prisma.InputJsonValue,
            valueAtRisk: finding.valueAtRisk,
            priorityScore: finding.priorityScore,
            lastDetectedAt: now,
            runId,
          };
          const current = byFingerprint.get(finding.fingerprint);
          if (!current) {
            toCreate.push({
              businessId,
              type: finding.type,
              fingerprint: finding.fingerprint,
              variantId: finding.variantId,
              lotItemId: finding.lotItemId,
              ...common,
            });
            created += 1;
            continue;
          }
          const reopening = current.status === "RESOLVED";
          if (reopening) reopened += 1;
          updated += 1;
          await tx.aiInsight.update({
            where: { id: current.id },
            data: { ...common, status: "OPEN", resolvedAt: null },
          });
        }
        if (toCreate.length) await tx.aiInsight.createMany({ data: toCreate });

        const staleIds = existing.filter((row) =>
          !seen.has(row.fingerprint) && row.status !== "RESOLVED" && (forecastAvailable || row.type !== "STOCKOUT_RISK"),
        ).map((row) => row.id);
        if (staleIds.length) {
          await tx.aiInsight.updateMany({ where: { id: { in: staleIds } }, data: { status: "RESOLVED", resolvedAt: now } });
        }
        const outcome = { created, updated, reopened, resolved: staleIds.length, ...(await extra(tx)) };
        // A hide ends with its alert, so a new episode of the same alert starts out visible.
        await alertHides.clearEnded(tx, businessId, today, forecastAvailable);
        const summary = {
          variantsAnalyzed: analysis.variantsAnalyzed,
          findings: findings.length,
          hasSyntheticSku: analysis.hasSyntheticSku,
          ...outcome,
          publicationVersion: 1,
          forecastStatus: forecastAvailable ? "READY" : "UNAVAILABLE",
          capital: analysis.capital,
          settings,
        };
        await tx.aiInsightRun.update({
          where: { id: runId },
          data: {
            status: "SUCCEEDED",
            finishedAt: new Date(),
            summary: summary as unknown as Prisma.InputJsonValue,
            warnings: analysis.warnings as unknown as Prisma.InputJsonValue,
          },
        });
        return summary;
      },
      { timeout: 120_000, maxWait: 10_000 },
    );
  }
}

type InsightRow = Prisma.AiInsightGetPayload<{ include: typeof insightInclude }>;

function presentInsight(row: InsightRow, freshness: Freshness, hide?: HideRow, live?: LiveInsight, finance = true) {
  const metrics = live ? live.metrics : row.metrics;
  return {
    id: row.id,
    type: row.type,
    severity: live ? live.severity : row.severity,
    reasonCode: row.reasonCode,
    suggestedAction: row.suggestedAction,
    // F10: gia von chi Owner duoc xem.
    metrics: withoutFinanceMetrics(metrics, FINANCE_METRIC_KEYS, finance),
    // F10: gia tri rui ro duoc suy ra tu gia von, chi Owner duoc xem.
    valueAtRisk: finance
      ? (live ? live.valueAtRisk : row.valueAtRisk === null ? null : Number(row.valueAtRisk))
      : null,
    priorityScore: live ? live.priorityScore : row.priorityScore,
    /** The day the alert shows again while it is hidden; null when it is not hidden. */
    hiddenUntil: hide?.hiddenUntil ?? null,
    hideId: hide?.id ?? null,
    /** Stock-risk alerts: where the product stands now (stock, orders on the way, what is left to order); null otherwise. */
    // F10: what an order would cost comes from the purchase price, which only the Owner may see.
    supply: live ? (finance || !live.supply?.suggestion ? live.supply : { ...live.supply, suggestion: { ...live.supply.suggestion, amount: null, unitCost: null } }) : null,
    firstDetectedAt: row.firstDetectedAt,
    lastDetectedAt: row.lastDetectedAt,
    variantId: row.variantId,
    sku: row.variant.sku,
    productName: row.variant.template?.name ?? row.variant.sku,
    /** The product's base unit ("chai", "tuýp"); null when it has none. */
    unitName: row.variant.template?.units?.[0]?.name ?? (row.variant.template?.unitOfMeasure?.trim() || null),
    category: row.variant.template?.category?.name ?? null,
    lotItemId: row.lotItemId,
    lotNumber: row.lotItem?.lot.lotNumber ?? null,
    /** The batch the lot item belongs to, so the alert can quarantine it in place. */
    lotId: row.lotItem?.lot.id ?? null,
    expirationDate: row.lotItem?.expirationDate.toISOString().slice(0, 10) ?? null,
    current: isCurrent(row, freshness),
  };
}

type Freshness = { runId: string | null; fresh: boolean; forecastReady: boolean };

/** F10: cac truong trong `metrics` cua canh bao AI ma suy ra tu gia von. */
const FINANCE_METRIC_KEYS = ["costPrice", "valueAtRisk", "stockValue", "lossValue"];

function isCurrent(row: InsightRow, freshness: Freshness) {
  const metrics = row.metrics as { rateSource?: unknown } | null;
  const needsForecast = row.type === "STOCKOUT_RISK" || metrics?.rateSource === "FORECAST";
  return freshness.fresh && row.runId === freshness.runId && (!needsForecast || freshness.forecastReady);
}

export const aiInsightsService = new AiInsightsService();

/** Scheduled analysis for every business that has products; one failing business does not stop the others. */
export async function runScheduledInsights() {
  const businesses = await prisma.productVariant.findMany({ distinct: ["businessId"], select: { businessId: true } });
  let succeeded = 0;
  let failed = 0;
  for (const { businessId } of businesses) {
    try {
      await aiInsightsService.run(businessId, "SCHEDULED", null);
      succeeded += 1;
    } catch (error) {
      failed += 1;
      console.error(`AI insight run failed for business ${businessId}.`, error);
    }
  }
  console.log(`AI insight job finished: ${succeeded} succeeded, ${failed} failed.`);
  return { succeeded, failed };
}

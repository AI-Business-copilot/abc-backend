import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { businessDataService } from "../business-data/business-data.service";
import { attachForecasts } from "../ai-forecast/forecast-client";
import { loadPromotionContext } from "../ai-forecast/forecast-context";
import { persistForecasts, persistReplenishment } from "../ai-forecast/replenishment.service";
import { analyze, nextStatus } from "./engine";
import { DEFAULT_SETTINGS, resolveSettings } from "./settings";
import { addDays, buildSnapshot, businessToday, windowStart } from "./snapshot/build-snapshot";
import {
  INSIGHT_GROUPS,
  INSIGHT_GROUP_TYPES,
  INSIGHT_STATUSES,
  INSIGHT_TYPES,
  SEVERITIES,
  groupOfType,
  type InsightGroup,
  type InsightSettings,
  type InsightStatus,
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
  variant: { select: { sku: true, template: { select: { name: true, category: { select: { name: true } } } } } },
  lotItem: { select: { expirationDate: true, lot: { select: { lotNumber: true } } } },
} satisfies Prisma.AiInsightInclude;

export class AiInsightsService {
  async getSettings(businessId: string): Promise<InsightSettings> {
    const row = await prisma.aiInsightSettings.findUnique({ where: { businessId } });
    if (!row) return DEFAULT_SETTINGS;
    try {
      const settings = resolveSettings(row.settings);
      return { ...settings, forecast: { ...settings.forecast, minSeriesDays: Math.max(28, settings.forecast.minSeriesDays) } };
    } catch {
      return DEFAULT_SETTINGS;
    }
  }

  async updateSettings(businessId: string, userId: string, input: unknown) {
    const settings = resolveSettings(input, DEFAULT_SETTINGS);
    if (settings.forecast.minSeriesDays < 28) throw new HttpError(400, "forecast.minSeriesDays must be at least 28.");
    await prisma.aiInsightSettings.upsert({
      where: { businessId },
      create: { businessId, settings: settings as unknown as Prisma.InputJsonValue, updatedBy: userId },
      update: { settings: settings as unknown as Prisma.InputJsonValue, updatedBy: userId, updatedAt: new Date() },
    });
    return settings;
  }

  async list(businessId: string, query: Record<string, unknown>) {
    const type = pick<InsightType>(query.type, INSIGHT_TYPES, "type");
    const group = pick<InsightGroup>(query.group, INSIGHT_GROUPS, "group");
    const severity = pick<Severity>(query.severity, SEVERITIES, "severity");
    const status = pick<InsightStatus>(query.status, INSIGHT_STATUSES, "status");
    const page = positiveInt(query.page, 1, 100_000);
    const pageSize = positiveInt(query.pageSize, 25, 100);
    const groupTypes = group ? INSIGHT_GROUP_TYPES[group] : undefined;
    const typeFilter = type ? (groupTypes && !groupTypes.includes(type) ? { in: [] as InsightType[] } : type)
      : groupTypes ? { in: [...groupTypes] } : undefined;
    const search = query.search === undefined || query.search === "" ? undefined : query.search;
    if (search !== undefined && (typeof search !== "string" || search.length > 100)) throw new HttpError(400, "search is invalid.");
    const needle = search?.trim();

    const where: Prisma.AiInsightWhereInput = {
      businessId,
      ...(typeFilter ? { type: typeFilter } : {}),
      ...(severity ? { severity } : {}),
      ...(needle ? { variant: { OR: [
        { sku: { contains: needle, mode: "insensitive" } },
        { template: { name: { contains: needle, mode: "insensitive" } } },
      ] } } : {}),
      status: status ?? { in: ["OPEN", "ACKNOWLEDGED"] },
    };

    const [total, rows, freshness] = await Promise.all([
      prisma.aiInsight.count({ where }),
      prisma.aiInsight.findMany({
        where,
        include: insightInclude,
        orderBy: [{ priorityScore: "desc" }, { lastDetectedAt: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.freshness(businessId),
    ]);
    return { page, pageSize, total, items: rows.map((row) => presentInsight(row, freshness)) };
  }

  async get(businessId: string, id: string) {
    const [row, freshness] = await Promise.all([
      prisma.aiInsight.findFirst({ where: { id, businessId }, include: insightInclude }),
      this.freshness(businessId),
    ]);
    if (!row) throw new HttpError(404, "Insight not found.");
    return presentInsight(row, freshness);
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

  async summary(businessId: string) {
    const [groups, latestRun] = await Promise.all([
      prisma.aiInsight.groupBy({
        by: ["type", "severity"],
        where: { businessId, status: { in: ["OPEN", "ACKNOWLEDGED"] } },
        _count: { _all: true },
        _sum: { valueAtRisk: true },
      }),
      prisma.aiInsightRun.findFirst({ where: { businessId }, orderBy: { startedAt: "desc" } }),
    ]);

    const byType: Record<string, number> = {};
    const bySeverity: Record<string, number> = {};
    const byGroup = Object.fromEntries(INSIGHT_GROUPS.map((group) => [group, {
      count: 0, valueAtRisk: 0, bySeverity: {} as Record<string, number>,
    }])) as Record<InsightGroup, { count: number; valueAtRisk: number; bySeverity: Record<string, number> }>;
    let valueAtRisk = 0;
    for (const group of groups) {
      byType[group.type] = (byType[group.type] ?? 0) + group._count._all;
      bySeverity[group.severity] = (bySeverity[group.severity] ?? 0) + group._count._all;
      valueAtRisk += Number(group._sum.valueAtRisk ?? 0);
      const bucket = byGroup[groupOfType(group.type as InsightType)];
      bucket.count += group._count._all;
      bucket.valueAtRisk += Number(group._sum.valueAtRisk ?? 0);
      bucket.bySeverity[group.severity] = (bucket.bySeverity[group.severity] ?? 0) + group._count._all;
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
      valueAtRisk,
      byGroup,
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

  async updateInsight(businessId: string, id: string, userId: string, body: Record<string, unknown>) {
    const status = pick(body.status, ["OPEN", "ACKNOWLEDGED", "DISMISSED"] as const, "status");
    if (!status) throw new HttpError(400, "status is required.");

    let snoozeUntil: Date | null = null;
    if (status === "DISMISSED" && body.snoozeDays !== undefined && body.snoozeDays !== null) {
      const days = Number(body.snoozeDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) throw new HttpError(400, "snoozeDays must be between 1 and 365.");
      snoozeUntil = new Date(`${addDays(await businessToday(), days)}T00:00:00.000Z`);
    }

    const result = await prisma.aiInsight.updateMany({
      where: { id, businessId, status: { not: "RESOLVED" } },
      data: { status, snoozeUntil, handledBy: userId, handledAt: new Date() },
    });
    if (result.count === 0) throw new HttpError(404, "Insight not found or already resolved.");
    return this.get(businessId, id);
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
      const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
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
      try {
        const promotions = await loadPromotionContext(businessId, asOf);
        snapshot = await attachForecasts(snapshot, settings, { promotions });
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
          replenishment: await persistReplenishment(tx, businessId, run.id, analysis.replenishment, today),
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
        const seen = new Set<string>();
        const now = new Date();
        let created = 0;
        let updated = 0;
        let reopened = 0;

        const toCreate: Prisma.AiInsightCreateManyInput[] = [];
        for (const finding of analysis.findings) {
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
          const status = nextStatus(current, finding.severity, today);
          const reopening = status === "OPEN" && current.status !== "OPEN";
          if (reopening) reopened += 1;
          updated += 1;
          await tx.aiInsight.update({
            where: { id: current.id },
            data: {
              ...common,
              status,
              resolvedAt: null,
              ...(reopening ? { snoozeUntil: null, handledBy: null, handledAt: null } : {}),
            },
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
        const summary = {
          variantsAnalyzed: analysis.variantsAnalyzed,
          findings: analysis.findings.length,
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

function presentInsight(row: InsightRow, freshness: Freshness) {
  return {
    id: row.id,
    type: row.type,
    severity: row.severity,
    status: row.status,
    reasonCode: row.reasonCode,
    suggestedAction: row.suggestedAction,
    metrics: row.metrics,
    valueAtRisk: row.valueAtRisk === null ? null : Number(row.valueAtRisk),
    priorityScore: row.priorityScore,
    snoozeUntil: row.snoozeUntil ? row.snoozeUntil.toISOString().slice(0, 10) : null,
    firstDetectedAt: row.firstDetectedAt,
    lastDetectedAt: row.lastDetectedAt,
    variantId: row.variantId,
    sku: row.variant.sku,
    productName: row.variant.template?.name ?? row.variant.sku,
    category: row.variant.template?.category?.name ?? null,
    lotItemId: row.lotItemId,
    lotNumber: row.lotItem?.lot.lotNumber ?? null,
    expirationDate: row.lotItem?.expirationDate.toISOString().slice(0, 10) ?? null,
    current: isCurrent(row, freshness),
  };
}

type Freshness = { runId: string | null; fresh: boolean; forecastReady: boolean };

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

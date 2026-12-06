import { prisma } from "../../shared/infrastructure/database/prisma.client";
import type { DriftLevel, ForecastAccuracy } from "./forecast-accuracy";

export interface ForecastHealthItem extends ForecastAccuracy {
  businessId: string;
  businessName: string;
  /** When the analysis that measured it ran. */
  measuredBy: string;
  /** What the admin should do about it, in words. */
  recommendation: "RETRAIN" | "RETRAIN_AFTER_CORRECTION" | "WATCH" | "NONE";
}

export interface ForecastHealth {
  counts: Record<DriftLevel, number>;
  /** Shops that need a look, the worst first. */
  items: ForecastHealthItem[];
}

const ORDER: Record<DriftLevel, number> = { RETRAIN: 0, WATCH: 1, OK: 2, INSUFFICIENT: 3 };

/**
 * A shop whose forecasts are far off even after the corrections is a sign that the model no longer fits and should be trained again.
 * When most products are off the same way a correction can still follow it, so that is said apart.
 */
export function recommendationOf(accuracy: Pick<ForecastAccuracy, "level" | "pattern">): ForecastHealthItem["recommendation"] {
  if (accuracy.level === "RETRAIN") return accuracy.pattern === "SYSTEMATIC" ? "RETRAIN_AFTER_CORRECTION" : "RETRAIN";
  if (accuracy.level === "WATCH") return "WATCH";
  return "NONE";
}

/** The accuracy each shop measured in its latest real analysis (the demo replays are left out). */
export async function forecastHealth(): Promise<ForecastHealth> {
  const rows = await prisma.$queryRaw<Array<{ businessId: string; businessName: string; startedAt: Date; accuracy: ForecastAccuracy }>>`
    SELECT DISTINCT ON (r."business_id") r."business_id" AS "businessId", b."name" AS "businessName",
           r."started_at" AS "startedAt", r."summary"->'forecastAccuracy' AS "accuracy"
    FROM "ai_insight_runs" r
    JOIN "businesses" b ON b."id" = r."business_id" AND b."status" = 'ACTIVE'
    WHERE r."status" = 'SUCCEEDED' AND r."summary" ? 'forecastAccuracy' AND jsonb_typeof(r."summary"->'forecastAccuracy') = 'object'
      AND COALESCE(r."summary"->>'demoReplay', 'false') <> 'true'
    ORDER BY r."business_id", r."started_at" DESC
  `;
  const counts: Record<DriftLevel, number> = { INSUFFICIENT: 0, OK: 0, WATCH: 0, RETRAIN: 0 };
  const items: ForecastHealthItem[] = [];
  for (const row of rows) {
    counts[row.accuracy.level] += 1;
    if (row.accuracy.level === "WATCH" || row.accuracy.level === "RETRAIN") {
      items.push({ ...row.accuracy, businessId: row.businessId, businessName: row.businessName, measuredBy: row.startedAt.toISOString(), recommendation: recommendationOf(row.accuracy) });
    }
  }
  items.sort((a, b) => ORDER[a.level] - ORDER[b.level] || (b.error ?? 0) - (a.error ?? 0));
  return { counts, items };
}

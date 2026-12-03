import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { DEFAULT_SETTINGS, resolveSettings } from "./settings";
import type { InsightSettings } from "./types";

/** The shop's analysis settings; the defaults when none are saved or the saved ones cannot be read. */
export async function loadInsightSettings(businessId: string): Promise<InsightSettings> {
  const row = await prisma.aiInsightSettings.findUnique({ where: { businessId } });
  if (!row) return DEFAULT_SETTINGS;
  try {
    const settings = resolveSettings(row.settings);
    return { ...settings, forecast: { ...settings.forecast, minSeriesDays: Math.max(28, settings.forecast.minSeriesDays) } };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

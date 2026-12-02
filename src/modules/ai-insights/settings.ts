import { HttpError } from "../../shared/http/http-error";
import type { ClosedRange, InsightSettings } from "./types";

export const DEFAULT_SETTINGS: InsightSettings = {
  minHistoryDays: 14,
  slowMoving: { noSaleDays: 30, maxUnitsInWindow: 2 },
  declining: { periodDays: 14, minBaseUnits: 5, mediumPct: 30, highPct: 50 },
  overstock: { thresholdDays: 60, targetDays: 45 },
  forecast: { minSeriesDays: 28, serviceLevelPct: 90, closedRanges: [] },
  stockout: { highSlackDays: 7, mediumSlackDays: 14 },
};

/** z-score for the supported service levels, used for safety stock = z x sigma x sqrt(lead time). */
export const SERVICE_LEVEL_Z: Record<number, number> = { 80: 0.84, 85: 1.04, 90: 1.28, 95: 1.645, 97: 1.88, 99: 2.33 };

type Limit = [min: number, max: number];

const LIMITS = {
  minHistoryDays: [1, 60] as Limit,
  "slowMoving.noSaleDays": [7, 180] as Limit,
  "slowMoving.maxUnitsInWindow": [0, 1000] as Limit,
  "declining.periodDays": [7, 30] as Limit,
  "declining.minBaseUnits": [1, 10_000] as Limit,
  "declining.mediumPct": [1, 99] as Limit,
  "declining.highPct": [1, 100] as Limit,
  "overstock.thresholdDays": [14, 365] as Limit,
  "overstock.targetDays": [7, 365] as Limit,
  "forecast.minSeriesDays": [14, 60] as Limit,
  "forecast.serviceLevelPct": [80, 99] as Limit,
  "stockout.highSlackDays": [1, 60] as Limit,
  "stockout.mediumSlackDays": [1, 90] as Limit,
};

function readNumber(source: unknown, path: keyof typeof LIMITS, fallback: number): number {
  let value: unknown = source;
  for (const key of path.split(".")) {
    if (value === null || typeof value !== "object") return fallback;
    value = (value as Record<string, unknown>)[key];
  }
  if (value === undefined) return fallback;
  const [min, max] = LIMITS[path];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${path} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

const MAX_CLOSED_RANGES = 40;
const MAX_CLOSED_RANGE_DAYS = 45;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const isCalendarDate = (value: unknown): value is string =>
  typeof value === "string" && DATE_PATTERN.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/** Reads the shop's closed days; ranges are inclusive, sorted and must not overlap. */
function readClosedRanges(source: unknown, fallback: ClosedRange[]): ClosedRange[] {
  const forecast = source !== null && typeof source === "object" ? (source as Record<string, unknown>).forecast : undefined;
  const raw = forecast !== null && typeof forecast === "object" ? (forecast as Record<string, unknown>).closedRanges : undefined;
  if (raw === undefined) return fallback;
  if (!Array.isArray(raw) || raw.length > MAX_CLOSED_RANGES) {
    throw new HttpError(400, `forecast.closedRanges must be a list of at most ${MAX_CLOSED_RANGES} date ranges.`);
  }
  const ranges = raw.map((item): ClosedRange => {
    const row = item !== null && typeof item === "object" ? item as Record<string, unknown> : {};
    if (!isCalendarDate(row.from) || !isCalendarDate(row.to) || row.to < row.from) {
      throw new HttpError(400, "Each closed range needs valid from/to dates (YYYY-MM-DD) with to on or after from.");
    }
    if ((Date.parse(`${row.to}T00:00:00Z`) - Date.parse(`${row.from}T00:00:00Z`)) / 86_400_000 + 1 > MAX_CLOSED_RANGE_DAYS) {
      throw new HttpError(400, `A closed range can span at most ${MAX_CLOSED_RANGE_DAYS} days.`);
    }
    const note = typeof row.note === "string" ? row.note.trim().slice(0, 100) : "";
    return note ? { from: row.from, to: row.to, note } : { from: row.from, to: row.to };
  }).sort((a, b) => a.from.localeCompare(b.from));
  for (let index = 1; index < ranges.length; index++) {
    if (ranges[index].from <= ranges[index - 1].to) throw new HttpError(400, "Closed ranges must not overlap.");
  }
  return ranges;
}

/** Merges user input over a base, rejecting out-of-range values and inconsistent combinations. */
export function resolveSettings(input: unknown, base: InsightSettings = DEFAULT_SETTINGS): InsightSettings {
  if (input !== undefined && (input === null || typeof input !== "object" || Array.isArray(input))) {
    throw new HttpError(400, "settings must be an object.");
  }
  const result: InsightSettings = {
    minHistoryDays: readNumber(input, "minHistoryDays", base.minHistoryDays),
    slowMoving: {
      noSaleDays: readNumber(input, "slowMoving.noSaleDays", base.slowMoving.noSaleDays),
      maxUnitsInWindow: readNumber(input, "slowMoving.maxUnitsInWindow", base.slowMoving.maxUnitsInWindow),
    },
    declining: {
      periodDays: readNumber(input, "declining.periodDays", base.declining.periodDays),
      minBaseUnits: readNumber(input, "declining.minBaseUnits", base.declining.minBaseUnits),
      mediumPct: readNumber(input, "declining.mediumPct", base.declining.mediumPct),
      highPct: readNumber(input, "declining.highPct", base.declining.highPct),
    },
    overstock: {
      thresholdDays: readNumber(input, "overstock.thresholdDays", base.overstock.thresholdDays),
      targetDays: readNumber(input, "overstock.targetDays", base.overstock.targetDays),
    },
    forecast: {
      minSeriesDays: readNumber(input, "forecast.minSeriesDays", base.forecast.minSeriesDays),
      serviceLevelPct: readNumber(input, "forecast.serviceLevelPct", base.forecast.serviceLevelPct),
      closedRanges: readClosedRanges(input, base.forecast.closedRanges ?? []),
    },
    stockout: {
      highSlackDays: readNumber(input, "stockout.highSlackDays", base.stockout.highSlackDays),
      mediumSlackDays: readNumber(input, "stockout.mediumSlackDays", base.stockout.mediumSlackDays),
    },
  };
  if (!(result.forecast.serviceLevelPct in SERVICE_LEVEL_Z)) {
    throw new HttpError(400, `forecast.serviceLevelPct must be one of ${Object.keys(SERVICE_LEVEL_Z).join(", ")}.`);
  }
  if (result.stockout.mediumSlackDays < result.stockout.highSlackDays) {
    throw new HttpError(400, "stockout.mediumSlackDays must not be lower than stockout.highSlackDays.");
  }
  if (result.declining.highPct < result.declining.mediumPct) {
    throw new HttpError(400, "declining.highPct must not be lower than declining.mediumPct.");
  }
  if (result.overstock.targetDays > result.overstock.thresholdDays) {
    throw new HttpError(400, "overstock.targetDays must not exceed overstock.thresholdDays.");
  }
  return result;
}

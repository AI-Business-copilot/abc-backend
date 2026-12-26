import { HttpError } from "../../shared/http/http-error";
import { FORECAST_HISTORY_DAYS, type ClosedRange, type InsightSettings } from "./types";

export const DEFAULT_SETTINGS: InsightSettings = {
  minHistoryDays: 14,
  slowMoving: { noSaleDays: 30, maxUnitsInWindow: 2 },
  declining: { periodDays: 14, minBaseUnits: 5, mediumPct: 30, highPct: 50 },
  overstock: { thresholdDays: 60, targetDays: 45 },
  forecast: { minSeriesDays: 28, serviceLevelPct: 90, closedRanges: [] },
  stockout: { highSlackDays: 7, mediumSlackDays: 14 },
  expiry: { planDays: 180, discountDays: 90, clearanceDays: 30 },
};

/** z-score for the supported service levels, used for safety stock = z x sigma x sqrt(lead time). */
export const SERVICE_LEVEL_Z: Record<number, number> = { 80: 0.84, 85: 1.04, 90: 1.28, 95: 1.645, 97: 1.88, 99: 2.33 };
export const SERVICE_LEVELS = Object.keys(SERVICE_LEVEL_Z).map(Number);

export type NumberSettingPath =
  | "minHistoryDays"
  | "slowMoving.noSaleDays" | "slowMoving.maxUnitsInWindow"
  | "declining.periodDays" | "declining.minBaseUnits" | "declining.mediumPct" | "declining.highPct"
  | "overstock.thresholdDays" | "overstock.targetDays"
  | "forecast.minSeriesDays"
  | "stockout.highSlackDays" | "stockout.mediumSlackDays"
  | "expiry.planDays" | "expiry.discountDays" | "expiry.clearanceDays";

export interface SettingLimit { min: number; max: number; default: number; label: string }

/**
 * The accepted range of every threshold. The ranges keep the alerts meaningful: a threshold of 1 day would flag every new
 * product, and anything beyond the forecast horizon or the 60-day sales window could never trigger. The screens read
 * these from the API, so the server is the only place that defines them.
 */
export const SETTING_LIMITS: Record<NumberSettingPath, SettingLimit> = {
  minHistoryDays: { min: 7, max: 60, default: 14, label: "Số ngày bán tối thiểu để đánh giá" },
  "slowMoving.noSaleDays": { min: 7, max: 90, default: 30, label: "Số ngày không bán được (hàng bán chậm)" },
  "slowMoving.maxUnitsInWindow": { min: 0, max: 50, default: 2, label: "Số sản phẩm bán tối đa trong 30 ngày (hàng bán chậm)" },
  "declining.periodDays": { min: 7, max: 30, default: 14, label: "Độ dài mỗi kỳ so sánh (bán giảm)" },
  "declining.minBaseUnits": { min: 1, max: 1000, default: 5, label: "Số lượng kỳ trước phải bán ít nhất" },
  "declining.mediumPct": { min: 5, max: 95, default: 30, label: "Mức giảm báo “Trung bình”" },
  "declining.highPct": { min: 10, max: 100, default: 50, label: "Mức giảm báo “Cao”" },
  "overstock.thresholdDays": { min: 30, max: 180, default: 60, label: "Số ngày tồn đủ bán để báo tồn nhiều" },
  "overstock.targetDays": { min: 7, max: 179, default: 45, label: "Mức tồn hợp lý nên giữ" },
  "forecast.minSeriesDays": { min: 28, max: 60, default: 28, label: "Số ngày dữ liệu tối thiểu để dự báo" },
  "stockout.highSlackDays": { min: 1, max: 14, default: 7, label: "Số ngày báo “Cao” (hết hàng)" },
  "stockout.mediumSlackDays": { min: 2, max: 28, default: 14, label: "Số ngày báo “Trung bình” (hết hàng)" },
  "expiry.planDays": { min: 30, max: 365, default: 180, label: "Số ngày bắt đầu lên kế hoạch cho lô sắp hết hạn" },
  "expiry.discountDays": { min: 15, max: 364, default: 90, label: "Số ngày nên giảm giá cho lô sắp hết hạn" },
  "expiry.clearanceDays": { min: 8, max: 120, default: 30, label: "Mốc xử lý lô sắp hết hạn (trả nhà cung cấp hoặc cách ly), tính bằng số ngày còn lại" },
};
const PATHS = Object.keys(SETTING_LIMITS) as NumberSettingPath[];

function valueAt(source: unknown, path: string): unknown {
  let value: unknown = source;
  for (const key of path.split(".")) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function readNumber(source: unknown, path: NumberSettingPath, fallback: number): number {
  const value = valueAt(source, path);
  if (value === undefined) return fallback;
  const { min, max, label } = SETTING_LIMITS[path];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${label} phải là số nguyên từ ${min} đến ${max}.`);
  }
  return value;
}

const MAX_CLOSED_RANGES = 40;
const MAX_CLOSED_RANGE_DAYS = 45;
/** A closed range that ended longer ago than the sales history the forecast looks at no longer changes anything. */
export const CLOSED_RANGE_KEEP_DAYS = FORECAST_HISTORY_DAYS;
const MAX_CLOSED_RANGE_AHEAD_DAYS = 365;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

const isCalendarDate = (value: unknown): value is string =>
  typeof value === "string" && DATE_PATTERN.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const display = (date: string) => date.split("-").reverse().join("/");
const rangeText = (range: ClosedRange) => `${display(range.from)} – ${display(range.to)}`;

/** Reads the shop's closed days; ranges are inclusive, sorted and must not overlap. */
function readClosedRanges(source: unknown, fallback: ClosedRange[]): ClosedRange[] {
  const raw = valueAt(source, "forecast.closedRanges");
  if (raw === undefined) return fallback;
  if (!Array.isArray(raw) || raw.length > MAX_CLOSED_RANGES) {
    throw new HttpError(400, `Danh sách ngày nghỉ chỉ được có tối đa ${MAX_CLOSED_RANGES} đợt.`);
  }
  const ranges = raw.map((item, index): ClosedRange => {
    const row = item !== null && typeof item === "object" ? item as Record<string, unknown> : {};
    if (!isCalendarDate(row.from) || !isCalendarDate(row.to)) throw new HttpError(400, `Đợt nghỉ ${index + 1} cần có đủ ngày bắt đầu và ngày kết thúc hợp lệ.`);
    if (row.to < row.from) throw new HttpError(400, `Đợt nghỉ ${index + 1}: ngày kết thúc phải từ ngày bắt đầu trở đi.`);
    if (dayNumber(row.to) - dayNumber(row.from) + 1 > MAX_CLOSED_RANGE_DAYS) {
      throw new HttpError(400, `Đợt nghỉ ${index + 1} dài quá ${MAX_CLOSED_RANGE_DAYS} ngày. Hãy tách thành nhiều đợt.`);
    }
    const note = typeof row.note === "string" ? row.note.trim().slice(0, 100) : "";
    return note ? { from: row.from, to: row.to, note } : { from: row.from, to: row.to };
  }).sort((a, b) => a.from.localeCompare(b.from));
  for (let index = 1; index < ranges.length; index++) {
    if (ranges[index].from <= ranges[index - 1].to) {
      throw new HttpError(400, `Đợt nghỉ ${rangeText(ranges[index])} chồng lên đợt nghỉ ${rangeText(ranges[index - 1])}.`);
    }
  }
  return ranges;
}

/**
 * Applies today's date to the closed days: ranges that ended before the forecast's sales history are dropped (they change
 * nothing and would only fill the list), and a range too far ahead is refused. Returns how many were dropped.
 */
export function limitClosedRanges(ranges: readonly ClosedRange[], today: string): { ranges: ClosedRange[]; dropped: number } {
  const oldest = addDays(today, -CLOSED_RANGE_KEEP_DAYS);
  const latest = addDays(today, MAX_CLOSED_RANGE_AHEAD_DAYS);
  const far = ranges.find((range) => range.to > latest);
  if (far) throw new HttpError(400, `Đợt nghỉ ${rangeText(far)} kết thúc quá xa. Chỉ khai báo các đợt nghỉ trong vòng 1 năm tới.`);
  const kept = ranges.filter((range) => range.to >= oldest);
  return { ranges: kept, dropped: ranges.length - kept.length };
}

export interface SettingConflict { fields: NumberSettingPath[]; message: string }

/** The combinations of thresholds that contradict each other. Equal values count: the lower level would never show. */
export function settingConflicts(s: InsightSettings): SettingConflict[] {
  const conflicts: SettingConflict[] = [];
  if (s.declining.highPct <= s.declining.mediumPct) {
    conflicts.push({ fields: ["declining.mediumPct", "declining.highPct"], message: `Mức giảm báo “Cao” (${s.declining.highPct}%) phải lớn hơn mức “Trung bình” (${s.declining.mediumPct}%).` });
  }
  if (s.stockout.mediumSlackDays <= s.stockout.highSlackDays) {
    conflicts.push({ fields: ["stockout.highSlackDays", "stockout.mediumSlackDays"], message: `Số ngày báo “Trung bình” (${s.stockout.mediumSlackDays}) phải lớn hơn số ngày báo “Cao” (${s.stockout.highSlackDays}).` });
  }
  if (s.overstock.targetDays >= s.overstock.thresholdDays) {
    conflicts.push({ fields: ["overstock.targetDays", "overstock.thresholdDays"], message: `Mức tồn hợp lý (${s.overstock.targetDays} ngày) phải nhỏ hơn ngưỡng báo tồn nhiều (${s.overstock.thresholdDays} ngày).` });
  }
  if (s.slowMoving.noSaleDays < s.minHistoryDays) {
    conflicts.push({ fields: ["minHistoryDays", "slowMoving.noSaleDays"], message: `Số ngày không bán được (${s.slowMoving.noSaleDays}) không được ít hơn số ngày bán tối thiểu để đánh giá (${s.minHistoryDays}); sản phẩm chưa đủ ngày bán thì chưa được đánh giá.` });
  }
  if (s.expiry.discountDays >= s.expiry.planDays) {
    conflicts.push({ fields: ["expiry.planDays", "expiry.discountDays"], message: `Số ngày nên giảm giá (${s.expiry.discountDays}) phải nhỏ hơn số ngày bắt đầu lên kế hoạch (${s.expiry.planDays}).` });
  }
  if (s.expiry.clearanceDays >= s.expiry.discountDays) {
    conflicts.push({ fields: ["expiry.discountDays", "expiry.clearanceDays"], message: `Mốc xử lý (${s.expiry.clearanceDays} ngày) phải nhỏ hơn số ngày nên giảm giá (${s.expiry.discountDays}).` });
  }
  return conflicts;
}

function build(read: (path: NumberSettingPath) => number, closedRanges: ClosedRange[], serviceLevelPct: number): InsightSettings {
  return {
    minHistoryDays: read("minHistoryDays"),
    slowMoving: { noSaleDays: read("slowMoving.noSaleDays"), maxUnitsInWindow: read("slowMoving.maxUnitsInWindow") },
    declining: {
      periodDays: read("declining.periodDays"), minBaseUnits: read("declining.minBaseUnits"),
      mediumPct: read("declining.mediumPct"), highPct: read("declining.highPct"),
    },
    overstock: { thresholdDays: read("overstock.thresholdDays"), targetDays: read("overstock.targetDays") },
    forecast: { minSeriesDays: read("forecast.minSeriesDays"), serviceLevelPct, closedRanges },
    stockout: { highSlackDays: read("stockout.highSlackDays"), mediumSlackDays: read("stockout.mediumSlackDays") },
    expiry: { planDays: read("expiry.planDays"), discountDays: read("expiry.discountDays"), clearanceDays: read("expiry.clearanceDays") },
  };
}

function readServiceLevel(source: unknown, fallback: number): number {
  const value = valueAt(source, "forecast.serviceLevelPct");
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !(value in SERVICE_LEVEL_Z)) {
    throw new HttpError(400, `Mức đáp ứng mục tiêu chỉ nhận một trong các giá trị: ${SERVICE_LEVELS.join(", ")}%.`);
  }
  return value;
}

/** Merges user input over a base, rejecting out-of-range values and values that contradict each other. */
export function resolveSettings(input: unknown, base: InsightSettings = DEFAULT_SETTINGS): InsightSettings {
  if (input !== undefined && (input === null || typeof input !== "object" || Array.isArray(input))) {
    throw new HttpError(400, "Cấu hình ngưỡng không hợp lệ.");
  }
  const baseValue = (path: NumberSettingPath) => valueAt(base, path) as number;
  const result = build(
    (path) => readNumber(input, path, baseValue(path)),
    readClosedRanges(input, base.forecast.closedRanges ?? []),
    readServiceLevel(input, base.forecast.serviceLevelPct),
  );
  const [conflict] = settingConflicts(result);
  if (conflict) throw new HttpError(400, conflict.message);
  return result;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * Brings stored settings that no longer follow the rules back into range, one threshold at a time, so one bad value
 * does not throw away the whole configuration. `adjusted` lists the thresholds that were changed.
 */
export function normalizeSettings(raw: unknown): { settings: InsightSettings; adjusted: NumberSettingPath[] } {
  const adjusted = new Set<NumberSettingPath>();
  const values = new Map<NumberSettingPath, number>();
  for (const path of PATHS) {
    const { min, max, default: fallback } = SETTING_LIMITS[path];
    const stored = valueAt(raw, path);
    if (stored === undefined) { values.set(path, fallback); continue; }
    const fixed = typeof stored === "number" && Number.isFinite(stored) ? clamp(Math.round(stored), min, max) : fallback;
    if (fixed !== stored) adjusted.add(path);
    values.set(path, fixed);
  }
  const get = (path: NumberSettingPath) => values.get(path)!;
  const set = (path: NumberSettingPath, value: number) => { if (get(path) !== value) { values.set(path, value); adjusted.add(path); } };
  // Repair a contradiction by moving the dependent threshold, never past its own range.
  set("declining.highPct", Math.min(SETTING_LIMITS["declining.highPct"].max, Math.max(get("declining.highPct"), get("declining.mediumPct") + 5)));
  set("stockout.mediumSlackDays", Math.min(SETTING_LIMITS["stockout.mediumSlackDays"].max, Math.max(get("stockout.mediumSlackDays"), get("stockout.highSlackDays") + 1)));
  set("overstock.targetDays", Math.min(get("overstock.targetDays"), get("overstock.thresholdDays") - 1));
  set("slowMoving.noSaleDays", Math.max(get("slowMoving.noSaleDays"), get("minHistoryDays")));
  // The stages must shrink from plan to clearance; each is moved below the one before it, never below its own minimum.
  set("expiry.discountDays", Math.max(SETTING_LIMITS["expiry.discountDays"].min, Math.min(get("expiry.discountDays"), get("expiry.planDays") - 1)));
  set("expiry.clearanceDays", Math.max(SETTING_LIMITS["expiry.clearanceDays"].min, Math.min(get("expiry.clearanceDays"), get("expiry.discountDays") - 1)));

  const level = valueAt(raw, "forecast.serviceLevelPct");
  const serviceLevelPct = typeof level === "number" && level in SERVICE_LEVEL_Z ? level : DEFAULT_SETTINGS.forecast.serviceLevelPct;
  let closedRanges: ClosedRange[] = [];
  try { closedRanges = readClosedRanges(raw, []); } catch { closedRanges = []; }
  return { settings: build(get, closedRanges, serviceLevelPct), adjusted: [...adjusted] };
}

/** The thresholds a saved plan holds: everything except the shop's closed days, which are dates and not a preference. */
export type ThresholdSettings = Omit<InsightSettings, "forecast"> & { forecast: Omit<InsightSettings["forecast"], "closedRanges"> };

export function thresholdsOf(settings: InsightSettings): ThresholdSettings {
  const { closedRanges: _closedRanges, ...forecast } = settings.forecast;
  return { ...settings, forecast };
}

/** Validates a plan's thresholds the same way as the settings themselves. */
export function resolveThresholds(input: unknown): ThresholdSettings {
  return thresholdsOf(resolveSettings(input));
}

/** What the screens need to validate input: the allowed range of every threshold, the service levels and how long closed days matter. */
export function settingsMeta() {
  const limits = Object.fromEntries(PATHS.map((path) => {
    const { min, max, label } = SETTING_LIMITS[path];
    return [path, { min, max, label }];
  })) as Record<NumberSettingPath, Omit<SettingLimit, "default">>;
  return { limits, serviceLevels: SERVICE_LEVELS, closedRangeKeepDays: CLOSED_RANGE_KEEP_DAYS };
}

/** Plans every shop gets. They cannot be edited or deleted. */
export const SYSTEM_PLANS: Array<{ id: string; name: string; description: string; settings: ThresholdSettings }> = [
  { id: "default", name: "Mặc định", description: "Cân bằng giữa việc báo sớm và tránh báo thừa.", settings: thresholdsOf(DEFAULT_SETTINGS) },
  {
    id: "sensitive", name: "Nhạy hơn (báo sớm)", description: "Báo sớm hơn và cảnh báo nhiều hơn, phù hợp khi muốn kiểm soát chặt hàng hóa.",
    settings: resolveThresholds({
      minHistoryDays: 7, slowMoving: { noSaleDays: 21, maxUnitsInWindow: 3 }, declining: { periodDays: 7, minBaseUnits: 3, mediumPct: 20, highPct: 40 },
      overstock: { thresholdDays: 45, targetDays: 30 }, forecast: { minSeriesDays: 28, serviceLevelPct: 95 }, stockout: { highSlackDays: 10, mediumSlackDays: 21 },
    }),
  },
  {
    id: "quiet", name: "Ít báo hơn (việc quan trọng)", description: "Chỉ báo khi tình hình rõ ràng, phù hợp cửa hàng ít người theo dõi.",
    settings: resolveThresholds({
      minHistoryDays: 21, slowMoving: { noSaleDays: 45, maxUnitsInWindow: 1 }, declining: { periodDays: 14, minBaseUnits: 10, mediumPct: 40, highPct: 60 },
      overstock: { thresholdDays: 90, targetDays: 60 }, forecast: { minSeriesDays: 28, serviceLevelPct: 90 }, stockout: { highSlackDays: 5, mediumSlackDays: 10 },
    }),
  },
];

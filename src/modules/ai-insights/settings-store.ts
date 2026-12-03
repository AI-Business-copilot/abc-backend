import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import {
  DEFAULT_SETTINGS, SYSTEM_PLANS, limitClosedRanges, normalizeSettings, resolveSettings, resolveThresholds, settingsMeta, thresholdsOf,
  type NumberSettingPath, type ThresholdSettings,
} from "./settings";
import { businessToday } from "./snapshot/build-snapshot";
import type { InsightSettings } from "./types";

/** The shop's analysis settings; stored values that no longer follow the rules are brought back into range. */
export async function loadInsightSettings(businessId: string): Promise<InsightSettings> {
  const row = await prisma.aiInsightSettings.findUnique({ where: { businessId } });
  return row ? normalizeSettings(row.settings).settings : DEFAULT_SETTINGS;
}

const lockSettings = (tx: Prisma.TransactionClient, businessId: string, topic: string) =>
  tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${businessId}), hashtext(${topic})) IS NULL AS "locked"`;

export interface SaveOptions {
  /** The `updatedAt` the screen was loaded with. When another change was saved since, saving is refused. */
  expectedUpdatedAt?: string | null;
}

/**
 * Validates and saves the settings. Closed days that ended before the forecast's sales history are dropped; the result says
 * how many. The values are merged over the defaults, so a partial input resets whatever it leaves out.
 */
export async function saveInsightSettings(businessId: string, userId: string, input: unknown, options: SaveOptions = {}) {
  const resolved = resolveSettings(input, DEFAULT_SETTINGS);
  const limited = limitClosedRanges(resolved.forecast.closedRanges, await businessToday());
  const settings: InsightSettings = { ...resolved, forecast: { ...resolved.forecast, closedRanges: limited.ranges } };

  const expected = options.expectedUpdatedAt;
  const expectedTime = expected === undefined || expected === null ? expected : Date.parse(expected);
  if (typeof expectedTime === "number" && Number.isNaN(expectedTime)) throw new HttpError(400, "Phiên bản cấu hình không hợp lệ.");

  const updatedAt = new Date();
  await prisma.$transaction(async (tx) => {
    await lockSettings(tx, businessId, "ai-insight-settings");
    if (expectedTime !== undefined) {
      const current = await tx.aiInsightSettings.findUnique({ where: { businessId }, select: { updatedAt: true } });
      if ((current?.updatedAt.getTime() ?? null) !== expectedTime) {
        throw new HttpError(409, "Ngưỡng cảnh báo vừa được người khác thay đổi. Hãy đóng cửa sổ này, mở lại để xem bản mới rồi chỉnh tiếp.");
      }
    }
    const data = { settings: settings as unknown as Prisma.InputJsonValue, updatedBy: userId, updatedAt };
    await tx.aiInsightSettings.upsert({ where: { businessId }, create: { businessId, ...data }, update: data });
  });
  return { settings, droppedClosedRanges: limited.dropped, updatedAt: updatedAt.toISOString() };
}

const MAX_PLANS = 10;
const MAX_NAME = 50;

function planName(value: unknown): string {
  const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  if (!name || name.length > MAX_NAME) throw new HttpError(400, `Tên phương án phải từ 1 đến ${MAX_NAME} ký tự.`);
  if (SYSTEM_PLANS.some((plan) => plan.name.toLowerCase() === name.toLowerCase())) {
    throw new HttpError(409, "Tên này trùng với một phương án có sẵn. Hãy đặt tên khác.");
  }
  return name;
}

const DUPLICATE_NAME = "Đã có một phương án với tên này. Hãy đặt tên khác.";

export interface PresentedPlan {
  id: string;
  name: string;
  description: string | null;
  /** Built-in plans cannot be renamed, changed or deleted. */
  system: boolean;
  settings: ThresholdSettings;
  updatedAt: string;
}

const presentPlan = (row: { id: string; name: string; settings: Prisma.JsonValue; updatedAt: Date }): PresentedPlan => ({
  id: row.id, name: row.name, description: null, system: false,
  settings: thresholdsOf(normalizeSettings(row.settings).settings), updatedAt: row.updatedAt.toISOString(),
});

/** The built-in plans first, then the ones the owner saved, oldest first. */
export async function listPlans(businessId: string): Promise<PresentedPlan[]> {
  const rows = await prisma.aiSettingPlan.findMany({ where: { businessId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return [
    ...SYSTEM_PLANS.map((plan): PresentedPlan => ({ id: plan.id, name: plan.name, description: plan.description, system: true, settings: plan.settings, updatedAt: "" })),
    ...rows.map(presentPlan),
  ];
}

const isDuplicate = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

export async function createPlan(businessId: string, userId: string, input: { name: unknown; settings: unknown }) {
  const name = planName(input.name);
  const settings: ThresholdSettings = resolveThresholds(input.settings);
  try {
    const row = await prisma.$transaction(async (tx) => {
      await lockSettings(tx, businessId, "ai-setting-plans");
      if ((await tx.aiSettingPlan.count({ where: { businessId } })) >= MAX_PLANS) {
        throw new HttpError(409, `Bạn đã lưu tối đa ${MAX_PLANS} phương án. Hãy xóa bớt một phương án trước khi lưu thêm.`);
      }
      return tx.aiSettingPlan.create({ data: { businessId, name, settings: settings as unknown as Prisma.InputJsonValue, createdBy: userId } });
    });
    return presentPlan(row);
  } catch (error) {
    if (isDuplicate(error)) throw new HttpError(409, DUPLICATE_NAME);
    throw error;
  }
}

/** Renames a saved plan and/or replaces its thresholds. */
export async function updatePlan(businessId: string, id: string, input: { name?: unknown; settings?: unknown }) {
  if (input.name === undefined && input.settings === undefined) throw new HttpError(400, "Không có gì để cập nhật.");
  const data: Prisma.AiSettingPlanUpdateManyMutationInput = { updatedAt: new Date() };
  if (input.name !== undefined) data.name = planName(input.name);
  if (input.settings !== undefined) data.settings = resolveThresholds(input.settings) as unknown as Prisma.InputJsonValue;
  try {
    const result = await prisma.aiSettingPlan.updateMany({ where: { id, businessId }, data });
    if (result.count === 0) throw new HttpError(404, "Không tìm thấy phương án này.");
  } catch (error) {
    if (isDuplicate(error)) throw new HttpError(409, DUPLICATE_NAME);
    throw error;
  }
  const row = await prisma.aiSettingPlan.findFirst({ where: { id, businessId } });
  if (!row) throw new HttpError(404, "Không tìm thấy phương án này.");
  return presentPlan(row);
}

export async function deletePlan(businessId: string, id: string) {
  const result = await prisma.aiSettingPlan.deleteMany({ where: { id, businessId } });
  if (result.count === 0) throw new HttpError(404, "Không tìm thấy phương án này.");
}

/** Everything the settings screen needs in one read: values, what was adjusted, limits, defaults and the plans. */
export async function settingsScreen(businessId: string) {
  const [row, plans] = await Promise.all([
    prisma.aiInsightSettings.findUnique({ where: { businessId } }),
    listPlans(businessId),
  ]);
  const normalized = row ? normalizeSettings(row.settings) : { settings: DEFAULT_SETTINGS, adjusted: [] as NumberSettingPath[] };
  const updater = row?.updatedBy ? await prisma.user.findUnique({ where: { id: row.updatedBy }, select: { fullName: true } }) : null;
  return {
    settings: normalized.settings,
    /** Thresholds that were out of range in the stored settings. They are shown, and already used, at the nearest valid value. */
    adjusted: normalized.adjusted,
    updatedAt: row ? row.updatedAt.toISOString() : null,
    updatedByName: updater?.fullName ?? null,
    plans,
    ...settingsMeta(),
  };
}

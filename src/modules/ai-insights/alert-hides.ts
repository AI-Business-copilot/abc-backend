import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { addDays, businessToday } from "./snapshot/build-snapshot";
import { INSIGHT_GROUPS, INSIGHT_GROUP_TYPES, groupOfType, type InsightGroup, type InsightType } from "./types";

/** The forecast looks 28 days ahead, so hiding an alert for longer would outlast what the system can judge. */
export const MAX_HIDE_DAYS = 28;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isoDate = (value: Date) => value.toISOString().slice(0, 10);
const asDate = (value: string) => new Date(`${value}T00:00:00.000Z`);

export function parseHideDays(value: unknown): number {
  const days = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isInteger(days) || days < 1 || days > MAX_HIDE_DAYS) {
    throw new HttpError(400, `days must be a whole number from 1 to ${MAX_HIDE_DAYS}.`);
  }
  return days;
}

/** An alert is hidden while today is before the day it shows again. */
export const isHiddenOn = (hiddenUntil: string | null | undefined, today: string) => Boolean(hiddenUntil) && today < hiddenUntil!;

export interface HideRow {
  id: string;
  variantId: string;
  group: InsightGroup;
  lotItemId: string | null;
  hiddenUntil: string;
}

const toHideRow = (row: { id: string; variantId: string; alertGroup: string; lotItemId: string | null; hiddenUntil: Date }): HideRow => ({
  id: row.id,
  variantId: row.variantId,
  group: row.alertGroup as InsightGroup,
  lotItemId: row.lotItemId,
  hiddenUntil: isoDate(row.hiddenUntil),
});

type Db = Prisma.TransactionClient | typeof prisma;

/** The hides still in force today. */
export async function activeHides(db: Db, businessId: string, today: string): Promise<HideRow[]> {
  const rows = await db.aiAlertHide.findMany({ where: { businessId, hiddenUntil: { gt: asDate(today) } } });
  return rows.map(toHideRow);
}

/** Finds the hide that covers an alert row: by product for product alerts, by lot for lot alerts. */
export function hideLookup(hides: readonly HideRow[]) {
  const byKey = new Map(hides.map((hide) => [`${hide.group}:${hide.variantId}:${hide.lotItemId ?? ""}`, hide]));
  return {
    forInsight: (row: { type: string; variantId: string; lotItemId: string | null }) => {
      const group = groupOfType(row.type as InsightType);
      return byKey.get(`${group}:${row.variantId}:${group === "expiry" ? row.lotItemId ?? "" : ""}`);
    },
    forVariant: (variantId: string, group: InsightGroup = "out_of_stock") => byKey.get(`${group}:${variantId}:`),
  };
}

/** A Prisma condition matching the insights that are hidden, or null when nothing is hidden. */
export function insightHiddenWhere(hides: readonly HideRow[]): Prisma.AiInsightWhereInput | null {
  const conditions: Prisma.AiInsightWhereInput[] = [];
  for (const group of INSIGHT_GROUPS) {
    const types = [...INSIGHT_GROUP_TYPES[group]];
    const ofGroup = hides.filter((hide) => hide.group === group);
    const lotIds = ofGroup.flatMap((hide) => (hide.lotItemId ? [hide.lotItemId] : []));
    const variantIds = ofGroup.flatMap((hide) => (hide.lotItemId ? [] : [hide.variantId]));
    if (variantIds.length) conditions.push({ type: { in: types }, variantId: { in: variantIds } });
    if (lotIds.length) conditions.push({ type: { in: types }, lotItemId: { in: lotIds } });
  }
  return conditions.length ? { OR: conditions } : null;
}

async function hasActiveAlert(db: Db, businessId: string, group: InsightGroup, variantId: string, lotItemId: string | null) {
  const insights = await db.aiInsight.count({
    where: {
      businessId, variantId, type: { in: [...INSIGHT_GROUP_TYPES[group]] }, status: { not: "RESOLVED" },
      ...(lotItemId ? { lotItemId } : {}),
    },
  });
  if (insights > 0) return true;
  if (group !== "out_of_stock") return false;
  return (await db.aiReplenishmentItem.count({ where: { businessId, variantId, status: { in: ["PENDING", "ORDERED"] } } })) > 0;
}

export interface HideInput { variantId: unknown; group: unknown; lotItemId?: unknown; days: unknown }

export const alertHides = {
  /** Hides an alert for a number of days. Hiding again replaces the earlier hide. */
  async hide(businessId: string, userId: string | null, input: HideInput) {
    if (typeof input.variantId !== "string" || !UUID.test(input.variantId)) throw new HttpError(400, "variantId is invalid.");
    const group = INSIGHT_GROUPS.find((entry) => entry === input.group);
    if (!group) throw new HttpError(400, "group is invalid.");
    const lotItemId = input.lotItemId === undefined || input.lotItemId === null || input.lotItemId === "" ? null : input.lotItemId;
    if (lotItemId !== null && (typeof lotItemId !== "string" || !UUID.test(lotItemId))) throw new HttpError(400, "lotItemId is invalid.");
    if ((group === "expiry") !== (lotItemId !== null)) throw new HttpError(400, "Only expiry alerts are hidden per lot.");
    const days = parseHideDays(input.days);

    if (!(await hasActiveAlert(prisma, businessId, group, input.variantId, lotItemId))) {
      throw new HttpError(409, "Không còn cảnh báo này để ẩn.");
    }
    const hiddenUntil = asDate(addDays(await businessToday(), days));
    const scope = { businessId, variantId: input.variantId, alertGroup: group, lotItemId };
    const save = async () => {
      const existing = await prisma.aiAlertHide.findFirst({ where: scope, select: { id: true } });
      return existing
        ? prisma.aiAlertHide.update({ where: { id: existing.id }, data: { hiddenUntil, createdBy: userId, createdAt: new Date() } })
        : prisma.aiAlertHide.create({ data: { ...scope, hiddenUntil, createdBy: userId } });
    };
    try {
      return toHideRow(await save());
    } catch (error) {
      // Two requests created the same hide at once: the second one just updates it.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return toHideRow(await save());
      throw error;
    }
  },

  /** Shows the alert again. Doing it twice is harmless. */
  async unhide(businessId: string, id: string) {
    if (!UUID.test(id)) throw new HttpError(400, "id is invalid.");
    await prisma.aiAlertHide.deleteMany({ where: { id, businessId } });
  },

  /** Removes the hides of products that were just ordered, so the next alert for them starts visible. */
  async clearForVariants(db: Db, businessId: string, variantIds: readonly string[], group: InsightGroup = "out_of_stock") {
    if (!variantIds.length) return 0;
    const result = await db.aiAlertHide.deleteMany({ where: { businessId, alertGroup: group, variantId: { in: [...variantIds] } } });
    return result.count;
  },

  /**
   * Removes the hides that are over or whose alert has ended, so a new episode of the alert starts
   * visible. While the forecast service is down the stock-out alerts were not re-evaluated, so their
   * hides are kept.
   */
  async clearEnded(db: Db, businessId: string, today: string, forecastAvailable: boolean) {
    const rows = await db.aiAlertHide.findMany({ where: { businessId } });
    if (!rows.length) return 0;
    const endedIds = rows.filter((row) => isoDate(row.hiddenUntil) <= today).map((row) => row.id);
    const live = rows.filter((row) => isoDate(row.hiddenUntil) > today);
    if (live.length) {
      const variantIds = [...new Set(live.map((row) => row.variantId))];
      const [insights, items] = await Promise.all([
        db.aiInsight.findMany({ where: { businessId, variantId: { in: variantIds }, status: { not: "RESOLVED" } }, select: { type: true, variantId: true, lotItemId: true } }),
        db.aiReplenishmentItem.findMany({ where: { businessId, variantId: { in: variantIds }, status: { in: ["PENDING", "ORDERED"] } }, select: { variantId: true } }),
      ]);
      for (const row of live) {
        if (row.alertGroup === "out_of_stock" && !forecastAvailable) continue;
        const active =
          insights.some((insight) =>
            insight.variantId === row.variantId && groupOfType(insight.type as InsightType) === row.alertGroup &&
            (row.lotItemId === null || insight.lotItemId === row.lotItemId)) ||
          (row.alertGroup === "out_of_stock" && items.some((item) => item.variantId === row.variantId));
        if (!active) endedIds.push(row.id);
      }
    }
    if (!endedIds.length) return 0;
    return (await db.aiAlertHide.deleteMany({ where: { id: { in: endedIds } } })).count;
  },
};

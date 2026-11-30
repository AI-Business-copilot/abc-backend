import { Prisma } from "@prisma/client";

import { metricDate } from "../../shared/dates/date-range";
import type { buildPosMetricRows } from "./business-data.service";

type MetricRow = ReturnType<typeof buildPosMetricRows>[number];
type Range = { from: string; to: string; dayCount: number };

/** Longer periods are summed per week so the chart stays readable. */
export const WEEKLY_AFTER_DAYS = 62;

type Amounts = {
  unitsSold: number; unitsReturned: number;
  grossSales: Prisma.Decimal; discountAmount: Prisma.Decimal; refundAmount: Prisma.Decimal;
  netRevenue: Prisma.Decimal; netCogs: Prisma.Decimal;
};

const empty = (): Amounts => ({
  unitsSold: 0, unitsReturned: 0, grossSales: new Prisma.Decimal(0), discountAmount: new Prisma.Decimal(0),
  refundAmount: new Prisma.Decimal(0), netRevenue: new Prisma.Decimal(0), netCogs: new Prisma.Decimal(0),
});

function addDays(day: string, offset: number) {
  const value = metricDate(day);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

const serialize = (amounts: Amounts) => ({
  unitsSold: amounts.unitsSold,
  unitsReturned: amounts.unitsReturned,
  grossSales: amounts.grossSales.toFixed(2),
  discountAmount: amounts.discountAmount.toFixed(2),
  refundAmount: amounts.refundAmount.toFixed(2),
  netRevenue: amounts.netRevenue.toFixed(2),
  netCogs: amounts.netCogs.toFixed(2),
  grossProfit: amounts.netRevenue.minus(amounts.netCogs).toFixed(2),
});

/**
 * Sums POS metric rows per day (or per 7-day block for long periods) for the current period and the previous one,
 * lined up by position so that "day 3 of this period" faces "day 3 of the previous period".
 * Days without sales are kept as zeros so the chart line is continuous.
 */
export function buildTrend(rows: Array<Pick<MetricRow, "metricDate" | "unitsSold" | "unitsReturned" | "grossSales" | "discountAmount" | "refundAmount" | "netRevenue" | "netCogs">>,
  ranges: { current: Range; previous: Range }, today: string) {
  const byDay = new Map<string, Amounts>();
  for (const row of rows) {
    const key = new Date(row.metricDate).toISOString().slice(0, 10);
    const target = byDay.get(key) ?? empty();
    target.unitsSold += row.unitsSold;
    target.unitsReturned += row.unitsReturned;
    target.grossSales = target.grossSales.plus(row.grossSales);
    target.discountAmount = target.discountAmount.plus(row.discountAmount);
    target.refundAmount = target.refundAmount.plus(row.refundAmount);
    target.netRevenue = target.netRevenue.plus(row.netRevenue);
    target.netCogs = target.netCogs.plus(row.netCogs);
    byDay.set(key, target);
  }

  const days = ranges.current.dayCount;
  const granularity = days > WEEKLY_AFTER_DAYS ? "week" as const : "day" as const;
  const size = granularity === "week" ? 7 : 1;
  const sum = (from: string, length: number) => {
    const total = empty();
    for (let index = 0; index < length; index += 1) {
      const day = byDay.get(addDays(from, index));
      if (!day) continue;
      total.unitsSold += day.unitsSold;
      total.unitsReturned += day.unitsReturned;
      total.grossSales = total.grossSales.plus(day.grossSales);
      total.discountAmount = total.discountAmount.plus(day.discountAmount);
      total.refundAmount = total.refundAmount.plus(day.refundAmount);
      total.netRevenue = total.netRevenue.plus(day.netRevenue);
      total.netCogs = total.netCogs.plus(day.netCogs);
    }
    return total;
  };

  const points = Array.from({ length: Math.ceil(days / size) }, (_, index) => {
    const offset = index * size;
    const length = Math.min(size, days - offset);
    const currentFrom = addDays(ranges.current.from, offset);
    const currentTo = addDays(currentFrom, length - 1);
    const previousFrom = addDays(ranges.previous.from, offset);
    return {
      index: index + 1,
      days: length,
      current: { from: currentFrom, to: currentTo, partial: currentTo >= today, ...serialize(sum(currentFrom, length)) },
      previous: { from: previousFrom, to: addDays(previousFrom, length - 1), partial: false, ...serialize(sum(previousFrom, length)) },
    };
  });
  return { granularity, points };
}

import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { date, decimal, id, isoDate, money, oneOf, optionalText, text } from "./hr.input";
import {
  earlyLeaveMinutes,
  lateMinutes,
  summarizeAttendance,
} from "./attendance-calculations";

/** Decimal.js khong co phuong thuc max tren instance; dung ham rieng de tranh luong am. */
function nonNegative(value: Prisma.Decimal) {
  return value.lt(0) ? new Prisma.Decimal(0) : value;
}

function addDays(value: Date, days: number) {
  const result = new Date(value.getTime());
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function dec(value: Prisma.Decimal | number | string) {
  return value instanceof Prisma.Decimal ? value : new Prisma.Decimal(String(value));
}

function sum(values: Prisma.Decimal[]) {
  return values.reduce((acc, value) => acc.add(value), new Prisma.Decimal(0));
}

function violationDeduction(
  minutes: number,
  deduction: Prisma.DeductionGetPayload<Record<string, never>>,
  base: Prisma.Decimal,
) {
  if (minutes <= 0) return new Prisma.Decimal(0);
  const multiplier = deduction.conditionType === "PER_MINUTES" && deduction.intervalMinutes
    ? Math.max(1, Math.ceil(minutes / deduction.intervalMinutes))
    : 1;
  const amount = deduction.amountType === "PERCENT"
    ? base.mul(deduction.amount).div(100)
    : deduction.amount;
  return amount.mul(multiplier);
}

function commissionFor(
  template: Prisma.SalaryTemplateGetPayload<Record<string, never>> | null,
  revenue: Prisma.Decimal,
) {
  if (!template || !template.commissionEnabled) return new Prisma.Decimal(0);
  const tiers = (Array.isArray(template.commissionTiers) ? template.commissionTiers : []) as Array<Record<string, unknown>>;
  if (!tiers.length) return new Prisma.Decimal(0);
  const rate = (tier: Record<string, unknown>) => dec((tier.ratePercent as string) ?? 0).div(100);
  const fixed = (tier: Record<string, unknown>) => dec((tier.amount as string) ?? 0);
  if (template.commissionType === "PERSONAL_REVENUE" && template.revenueMode === "TIER") {
    let matched: Record<string, unknown> | null = null;
    for (const tier of tiers) {
      if (revenue.gte(dec((tier.fromAmount as string) ?? 0))) matched = tier;
    }
    return matched ? revenue.mul(rate(matched)).add(fixed(matched)) : new Prisma.Decimal(0);
  }
  if (template.commissionType === "PERSONAL_REVENUE" && template.revenueMode === "ABOVE_MIN") {
    const minimum = template.minRevenue ?? new Prisma.Decimal(0);
    const excess = revenue.sub(minimum);
    if (excess.lte(0)) return new Prisma.Decimal(0);
    return excess.mul(rate(tiers[0])).add(fixed(tiers[0]));
  }
  const tier = tiers[0];
  return revenue.mul(rate(tier)).add(fixed(tier));
}

export class PayrollService {
  /** Ky han mac dinh: thang chua tu ngay bat dau, hoac khoang tuy chon trong cai dat. */
  async resolvePeriod(businessId: string, query: Record<string, unknown>) {
    const setting = await prisma.payrollSetting.findUnique({ where: { businessId } });
    const fromQuery = date(query.from, "from", false);
    const toQuery = date(query.to, "to", false);
    if (fromQuery || toQuery) {
      const from = fromQuery ?? new Date(Date.UTC(2000, 0, 1));
      const to = toQuery ?? new Date(Date.UTC(2100, 0, 1));
      if (to < from) throw new HttpError(400, "Den ngay phai sau tu ngay.");
      return { from, to };
    }
    if (setting?.periodType === "CUSTOM" && setting.fromDate && setting.toDate) {
      return { from: setting.fromDate, to: setting.toDate };
    }
    const startDay = setting?.startDayOfMonth ?? 1;
    const today = new Date();
    const anchor = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), startDay));
    if (today.getUTCDate() < startDay) anchor.setUTCMonth(anchor.getUTCMonth() - 1);
    return { from: anchor, to: addDays(new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, startDay)), -1) };
  }

  async summary(businessId: string, query: Record<string, unknown>) {
    const { from, to } = await this.resolvePeriod(businessId, query);
    const [employees, setting, holidays, orders, payments, debts, events, allowances, deductions, templates, attendanceRecords] = await Promise.all([
      prisma.employee.findMany({ where: { businessId, status: "ACTIVE" }, orderBy: { code: "asc" } }),
      prisma.payrollSetting.findUnique({ where: { businessId } }),
      prisma.holiday.findMany({ where: { businessId } }),
      prisma.order.findMany({
        where: { businessId, status: "COMPLETED", createdAt: { gte: from, lt: addDays(to, 1) } },
        select: { cashierId: true, totalNetAmount: true, grossProfit: true, createdAt: true },
        // Lay dung ky han UTC; truoc day lay rong them 1-2 ngay lam chon doanh thu ngoai ky.
      }),
      prisma.payrollPayment.findMany({ where: { businessId, paidAt: { gte: from, lte: to } } }),
      prisma.employeeDebt.findMany({ where: { businessId } }),
      prisma.deductionEvent.findMany({ where: { businessId, happenedAt: { gte: from, lte: to } } }),
      prisma.allowance.findMany({ where: { businessId } }),
      prisma.deduction.findMany({ where: { businessId } }),
      prisma.salaryTemplate.findMany({ where: { businessId } }),
      prisma.attendanceRecord.findMany({
        where: { businessId, workDate: { gte: from, lte: to } },
      }),
    ]);
    const salaries = await prisma.employeeSalary.findMany({ where: { businessId } });
    const salariesByEmployee = new Map(salaries.map((row) => [row.employeeId, row]));
    const templatesById = new Map(templates.map((row) => [row.id, row]));
    const allowancesById = new Map(allowances.map((row) => [row.id, row]));
    const deductionsById = new Map(deductions.map((row) => [row.id, row]));
    const paidHolidayIds = new Set((setting?.paidHolidayIds as string[] | undefined) ?? []);
    const storeRevenue = sum(orders.map((order) => dec(order.totalNetAmount)));
    const storeProfit = sum(orders.map((order) => dec(order.grossProfit)));

    const items = employees.map((employee) => {
      const salary = salariesByEmployee.get(employee.id);
      const employeeAttendance = attendanceRecords.filter((record) => record.employeeId === employee.id);
      const attendance = summarizeAttendance(employeeAttendance);
      const inSettingScope = setting?.applyToAll === true
        || ((setting?.employeeIds as string[] | undefined) ?? []).includes(employee.id);
      const applicablePaidHolidays = inSettingScope
        ? holidays.filter((holiday) =>
          paidHolidayIds.has(holiday.id)
          && holiday.date >= from
          && holiday.date <= to
          && employeeAttendance.some((record) =>
            record.checkOutAt !== null && isoDate(record.workDate) === isoDate(holiday.date),
          ),
        )
        : [];
      const paidDays = applicablePaidHolidays.length;
      const effectiveDays = attendance.workedDays;
      const effectiveHours = new Prisma.Decimal(attendance.workedMinutes).div(60);
      const base = !salary ? new Prisma.Decimal(0)
        : salary.paymentType === "FIXED" ? dec(salary.rate)
        : salary.paymentType === "HOURLY" ? effectiveHours.mul(dec(salary.rate))
        : dec(salary.rate).mul(effectiveDays);

      const employeeOrders = employee.userId ? orders.filter((order) => order.cashierId === employee.userId) : [];
      const personalRevenue = sum(employeeOrders.map((order) => dec(order.totalNetAmount)));
      const personalProfit = sum(employeeOrders.map((order) => dec(order.grossProfit)));
      const template = salary?.templateId ? templatesById.get(salary.templateId) ?? null : null;
      const commissionBase = template?.commissionType === "STORE_REVENUE" ? storeRevenue
        : template?.commissionType === "GROSS_PROFIT" ? storeProfit : personalRevenue;
      const commission = setting?.hasCommission === false ? new Prisma.Decimal(0) : commissionFor(template, commissionBase);

      const selectedAllowances = ((salary?.allowanceIds as string[] | undefined) ?? [])
        .map((itemId) => allowancesById.get(itemId)).filter((item): item is NonNullable<typeof item> => Boolean(item));
      const allowanceAmount = sum(selectedAllowances.map((item) =>
        item.amountType === "PERCENT" ? base.mul(dec(item.amount)).div(100)
          : item.applyMode === "PER_DAY" ? dec(item.amount).mul(effectiveDays) : dec(item.amount),
      ));

      const employeeEvents = events.filter((event) => event.employeeId === employee.id);
      const eventAmount = sum(employeeEvents.map((event) => {
        const config = event.deductionId ? deductionsById.get(event.deductionId) : undefined;
        const multiplier = config?.conditionType === "PER_MINUTES" && config.intervalMinutes && event.minutes
          ? Math.max(1, Math.ceil(event.minutes / config.intervalMinutes)) : 1;
        const raw = dec(event.amount);
        const amount = config?.amountType === "PERCENT" ? base.mul(raw).div(100) : raw;
        return amount.mul(multiplier);
      }));
      const fixedDeductions = ((salary?.deductionIds as string[] | undefined) ?? [])
        .map((itemId) => deductionsById.get(itemId)).filter((item): item is NonNullable<typeof item> => Boolean(item))
        .filter((item) => item.reasonType === "FIXED");
      const fixedAmount = sum(fixedDeductions.map((item) =>
        item.amountType === "PERCENT" ? base.mul(dec(item.amount)).div(100) : dec(item.amount),
      ));
      const attendanceDeductions = ((salary?.deductionIds as string[] | undefined) ?? [])
        .map((itemId) => deductionsById.get(itemId))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .filter((item) => item.reasonType === "LATE" || item.reasonType === "EARLY")
        .flatMap((deduction) => employeeAttendance
          .filter((record) => record.checkOutAt !== null)
          .filter((record) => {
            const reason = deduction.reasonType;
            const minutes = reason === "LATE"
              ? lateMinutes({
                scheduledStartAt: record.scheduledStartAt,
                scheduledEndAt: record.scheduledEndAt,
                checkInAt: record.checkInAt,
                checkOutAt: record.checkOutAt,
              })
              : earlyLeaveMinutes({
                scheduledStartAt: record.scheduledStartAt,
                scheduledEndAt: record.scheduledEndAt,
                checkInAt: record.checkInAt,
                checkOutAt: record.checkOutAt,
              });
            const manualEventExists = employeeEvents.some((event) =>
              event.reasonType === reason
              && isoDate(event.happenedAt) === isoDate(record.workDate)
              && (!event.deductionId || event.deductionId === deduction.id),
            );
            return minutes > 0 && !manualEventExists;
          })
          .map((record) => {
            const timing = {
              scheduledStartAt: record.scheduledStartAt,
              scheduledEndAt: record.scheduledEndAt,
              checkInAt: record.checkInAt,
              checkOutAt: record.checkOutAt,
            };
            const minutes = deduction.reasonType === "LATE"
              ? lateMinutes(timing)
              : earlyLeaveMinutes(timing);
            return violationDeduction(minutes, deduction, base);
          }));
      const deductionAmount = eventAmount.add(fixedAmount).add(sum(attendanceDeductions));
      const gross = base.add(allowanceAmount).add(commission).sub(deductionAmount);
      const paid = sum(payments.filter((payment) => payment.employeeId === employee.id).map((payment) => dec(payment.amount)));
      const debtEntries = debts.filter((entry) => entry.employeeId === employee.id);
      const debt = sum(debtEntries.map((entry) =>
        entry.direction === "INCREASE" ? dec(entry.amount) : dec(entry.amount).neg(),
      ));
      return {
        employee: { id: employee.id, code: employee.code, fullName: employee.fullName, email: employee.email },
        configured: Boolean(salary),
        paymentType: salary?.paymentType ?? null,
        rate: salary ? money(salary.rate) : null,
        workDays: attendance.workedDays,
        workHours: money(effectiveHours),
        lateMinutes: attendance.lateMinutes,
        earlyLeaveMinutes: attendance.earlyLeaveMinutes,
        paidDays,
        baseSalary: money(base),
        allowance: money(allowanceAmount),
        commission: money(commission),
        deduction: money(deductionAmount),
        gross: money(nonNegative(gross)),
        paid: money(paid),
        shortfall: money(nonNegative(gross.sub(paid))),
        debt: money(nonNegative(debt)),
        salesRevenue: money(personalRevenue),
        salesProfit: money(personalProfit),
        orderCount: employeeOrders.length,
      };
    });
    const totals = items.reduce((acc, item) => ({
      gross: acc.gross.add(dec(item.gross)),
      paid: acc.paid.add(dec(item.paid)),
      shortfall: acc.shortfall.add(dec(item.shortfall)),
      debt: acc.debt.add(dec(item.debt)),
    }), { gross: new Prisma.Decimal(0), paid: new Prisma.Decimal(0), shortfall: new Prisma.Decimal(0), debt: new Prisma.Decimal(0) });
    return {
      period: { from: isoDate(from), to: isoDate(to) },
      items,
      totals: {
        gross: money(totals.gross), paid: money(totals.paid),
        shortfall: money(totals.shortfall), debt: money(totals.debt),
      },
    };
  }

  async salesHistory(businessId: string, query: Record<string, unknown>) {
    const employeeId = id(query.employeeId, "employeeId");
    const employee = await prisma.employee.findFirst({ where: { id: employeeId, businessId } });
    if (!employee) throw new HttpError(404, "Khong tim thay nhan vien.");
    const { from, to } = await this.resolvePeriod(businessId, query);
    const orders = await prisma.order.findMany({
      where: {
        businessId, status: "COMPLETED", ...(employee.userId ? { cashierId: employee.userId } : { cashierId: "" }),
        createdAt: { gte: from, lt: addDays(to, 1) },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: { id: true, orderCode: true, createdAt: true, totalNetAmount: true, grossProfit: true },
    });
    return {
      orders: orders.map((order) => ({
        id: order.id, code: order.orderCode,
        createdAt: order.createdAt ? order.createdAt.toISOString() : null,
        revenue: money(order.totalNetAmount), profit: money(order.grossProfit),
      })),
      totalRevenue: money(sum(orders.map((order) => dec(order.totalNetAmount)))),
      totalProfit: money(sum(orders.map((order) => dec(order.grossProfit)))),
      period: { from: isoDate(from), to: isoDate(to) },
    };
  }

  async deductionHistory(businessId: string, query: Record<string, unknown>) {
    const employeeId = id(query.employeeId, "employeeId");
    const employee = await prisma.employee.findFirst({ where: { id: employeeId, businessId } });
    if (!employee) throw new HttpError(404, "Khong tim thay nhan vien.");
    const { from, to } = await this.resolvePeriod(businessId, query);
    const rows = await prisma.deductionEvent.findMany({
      where: { businessId, employeeId, happenedAt: { gte: from, lte: to } },
      orderBy: { happenedAt: "desc" },
      take: 200,
    });
    const deductionIds = rows.map((row) => row.deductionId).filter(Boolean) as string[];
    const configs = deductionIds.length ? await prisma.deduction.findMany({ where: { id: { in: deductionIds } } }) : [];
    const nameById = new Map(configs.map((row) => [row.id, row.name]));
    return {
      events: rows.map((row) => ({
        id: row.id, happenedAt: isoDate(row.happenedAt), reasonType: row.reasonType,
        name: row.deductionId ? nameById.get(row.deductionId) ?? "Giam tru" : "Giam tru khac",
        amount: money(row.amount), minutes: row.minutes, note: row.note,
      })),
      total: money(sum(rows.map((row) => dec(row.amount)))),
      period: { from: isoDate(from), to: isoDate(to) },
    };
  }

  async payments(businessId: string, query: Record<string, unknown>) {
    const employeeId = query.employeeId ? id(query.employeeId, "employeeId") : undefined;
    const rows = await prisma.payrollPayment.findMany({
      where: { businessId, ...(employeeId ? { employeeId } : {}) },
      orderBy: [{ paidAt: "desc" }, { createdAt: "desc" }],
      take: 300,
      include: { employee: { select: { code: true, fullName: true } } },
    });
    return { payments: rows.map((row) => ({
      id: row.id, employeeId: row.employeeId, employeeName: row.employee.fullName, employeeCode: row.employee.code,
      amount: money(row.amount), paidAt: isoDate(row.paidAt), note: row.note,
    })) };
  }

  async recordPayment(businessId: string, userId: string, body: Record<string, unknown>) {
    const employeeId = id(body.employeeId, "employeeId");
    const employee = await prisma.employee.findFirst({ where: { id: employeeId, businessId } });
    if (!employee) throw new HttpError(404, "Khong tim thay nhan vien.");
    const row = await prisma.payrollPayment.create({
      data: {
        businessId, employeeId,
        amount: decimal(body.amount, "So tien tra luong", 0.01),
        paidAt: date(body.paidAt, "Ngay tra luong")!,
        note: optionalText(body.note, "Ghi chu", 1000),
        createdBy: userId,
      },
    });
    return { payment: { id: row.id, amount: money(row.amount), paidAt: isoDate(row.paidAt) } };
  }

  async debts(businessId: string, query: Record<string, unknown>) {
    const employeeId = query.employeeId ? id(query.employeeId, "employeeId") : undefined;
    const rows = await prisma.employeeDebt.findMany({
      where: { businessId, ...(employeeId ? { employeeId } : {}) },
      orderBy: [{ createdAt: "desc" }],
      take: 300,
      include: { employee: { select: { code: true, fullName: true } } },
    });
    const balance = sum(rows.map((row) => row.direction === "INCREASE" ? dec(row.amount) : dec(row.amount).neg()));
    return {
      balance: money(nonNegative(balance)),
      entries: rows.map((row) => ({
        id: row.id, employeeId: row.employeeId, employeeName: row.employee.fullName, employeeCode: row.employee.code,
        amount: money(row.amount), direction: row.direction, category: row.category,
        note: row.note, createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  async recordDebt(businessId: string, userId: string, body: Record<string, unknown>) {
    const employeeId = id(body.employeeId, "employeeId");
    const employee = await prisma.employee.findFirst({ where: { id: employeeId, businessId } });
    if (!employee) throw new HttpError(404, "Khong tim thay nhan vien.");
    const row = await prisma.employeeDebt.create({
      data: {
        businessId, employeeId,
        amount: decimal(body.amount, "So tien", 0.01),
        direction: oneOf(body.direction, "Chieu no", ["INCREASE", "DECREASE"] as const),
        category: text(body.category, "Loai cong no", 50),
        note: optionalText(body.note, "Ghi chu", 1000),
        createdBy: userId,
      },
    });
    return { entry: { id: row.id, amount: money(row.amount), direction: row.direction } };
  }

  async recordDeductionEvent(businessId: string, userId: string, body: Record<string, unknown>) {
    const employeeId = id(body.employeeId, "employeeId");
    const employee = await prisma.employee.findFirst({ where: { id: employeeId, businessId } });
    if (!employee) throw new HttpError(404, "Khong tim thay nhan vien.");
    const deductionId = body.deductionId ? id(body.deductionId, "Giam tru") : null;
    const config = deductionId ? await prisma.deduction.findFirst({ where: { id: deductionId, businessId } }) : null;
    if (deductionId && !config) throw new HttpError(404, "Khong tim thay giam tru.");
    const reasonType = oneOf(body.reasonType ?? config?.reasonType ?? "FIXED", "Loai vi pham", ["LATE", "EARLY", "FIXED"] as const);
    let amount = body.amount === undefined ? null : decimal(body.amount, "So tien tru", 0);
    if (!amount) {
      if (!config) throw new HttpError(400, "Nhap so tien tru hoac chon mau giam tru.");
      amount = config.amountType === "PERCENT"
        ? dec((await prisma.employeeSalary.findUnique({ where: { businessId_employeeId: { businessId, employeeId } } }))?.rate ?? 0)
          .mul(config.amount).div(100)
        : config.amount;
    }
    const minutes = body.minutes === undefined || body.minutes === null || body.minutes === ""
      ? null : Math.max(0, Number(body.minutes));
    if (minutes !== null && !Number.isFinite(minutes)) throw new HttpError(400, "So phut khong hop le.");
    const row = await prisma.deductionEvent.create({
      data: {
        businessId, employeeId, deductionId, reasonType, amount,
        minutes: minutes === null ? null : Math.round(minutes),
        happenedAt: date(body.happenedAt, "Ngay vi pham")!,
        note: optionalText(body.note, "Ghi chu", 1000),
        createdBy: userId,
      },
    });
    return { event: { id: row.id, amount: money(row.amount), reasonType: row.reasonType } };
  }
}

export const payrollService = new PayrollService();

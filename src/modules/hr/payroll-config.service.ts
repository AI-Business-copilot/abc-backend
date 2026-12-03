import ExcelJS from "exceljs";
import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { annualKey } from "./attendance-calculations";
import {
  boolean, date, decimal, id, integer, isoDate, jsonArray, money, oneOf, optionalText, stringArray, text,
} from "./hr.input";

function presentSetting(row: {
  startDayOfMonth: number; hasCommission: boolean; paidHolidayIds: unknown; periodType: string;
  fromDate: Date | null; toDate: Date | null; applyToAll: boolean; employeeIds: unknown;
}) {
  return {
    startDayOfMonth: row.startDayOfMonth,
    hasCommission: row.hasCommission,
    paidHolidayIds: row.paidHolidayIds,
    periodType: row.periodType,
    fromDate: isoDate(row.fromDate),
    toDate: isoDate(row.toDate),
    applyToAll: row.applyToAll,
    employeeIds: row.employeeIds,
  };
}

function presentTemplate(
  row: Prisma.SalaryTemplateGetPayload<Record<string, never>>,
  monthlyStartDay = row.periodStartDay,
) {
  return {
    id: row.id,
    name: row.name,
    periodType: row.periodType,
    periodStartDay: row.periodType === "MONTH" ? monthlyStartDay : row.periodStartDay,
    periodEndDay: row.periodType === "MONTH" ? null : row.periodEndDay,
    customFrom: isoDate(row.customFrom),
    customTo: isoDate(row.customTo),
    commissionEnabled: row.commissionEnabled,
    commissionType: row.commissionType,
    revenueMode: row.revenueMode,
    minRevenue: row.minRevenue ? money(row.minRevenue) : null,
    commissionTiers: row.commissionTiers,
    note: row.note,
  };
}

function presentAllowance(row: { id: string; name: string; amountType: string; amount: Prisma.Decimal; applyMode: string; isActive: boolean }) {
  return { id: row.id, name: row.name, amountType: row.amountType, amount: money(row.amount), applyMode: row.applyMode, isActive: row.isActive };
}

function presentDeduction(row: {
  id: string; name: string; amountType: string; amount: Prisma.Decimal; reasonType: string;
  conditionType: string; intervalMinutes: number | null; isActive: boolean;
}) {
  return {
    id: row.id, name: row.name, amountType: row.amountType, amount: money(row.amount),
    reasonType: row.reasonType, conditionType: row.conditionType,
    intervalMinutes: row.intervalMinutes, isActive: row.isActive,
  };
}

type CommissionBonusType = "FIXED" | "SALARY_PERCENT" | "EXCESS_REVENUE_PERCENT";
type CommissionTier = {
  name: string; fromAmount: string; ratePercent: string; amount: string; bonusType?: CommissionBonusType;
};

function parseTiers(value: unknown): CommissionTier[] {
  const raw = jsonArray(value, "Bang hoa hong");
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new HttpError(400, `Dong hoa hong ${index + 1} khong hop le.`);
    }
    const item = entry as Record<string, unknown>;
    const bonusType = item.bonusType === undefined
      ? undefined
      : oneOf(item.bonusType, "Cach tinh hoa hong vuot muc", ["FIXED", "SALARY_PERCENT", "EXCESS_REVENUE_PERCENT"] as const);
    return {
      name: text(item.name, `Ten muc hoa hong dong ${index + 1}`, 100),
      fromAmount: money(decimal(item.fromAmount ?? 0, "Tu tien", 0)),
      ratePercent: money(decimal(item.ratePercent ?? 0, "Ty le hoa hong", 0, 100)),
      amount: money(decimal(item.amount ?? 0, "Tien hoa hong co dinh", 0)),
      ...(bonusType ? { bonusType } : {}),
    };
  }).sort((a, b) => Number(a.fromAmount) - Number(b.fromAmount));
}

export class PayrollConfigService {
  // === Cai dat luong ===
  async getSetting(businessId: string) {
    const [setting, holidays, employees] = await Promise.all([
      prisma.payrollSetting.findUnique({ where: { businessId } }),
      prisma.holiday.findMany({ where: { businessId }, select: { id: true, name: true, date: true, isPaid: true } }),
      prisma.employee.findMany({ where: { businessId, status: "ACTIVE" }, orderBy: { code: "asc" }, select: { id: true, code: true, fullName: true, email: true } }),
    ]);
    return {
      setting: setting ? presentSetting(setting) : {
        startDayOfMonth: 1, hasCommission: false, paidHolidayIds: [], periodType: "MONTH",
        fromDate: null, toDate: null, applyToAll: true, employeeIds: [],
      },
      holidays: holidays
        .sort((a, b) => annualKey(a.date).localeCompare(annualKey(b.date)) || a.name.localeCompare(b.name, "vi"))
        .map((row) => ({
          id: row.id,
          name: row.name,
          month: row.date.getUTCMonth() + 1,
          day: row.date.getUTCDate(),
          date: isoDate(row.date),
          isPaid: row.isPaid,
        })),
      employees,
    };
  }

  async upsertSetting(businessId: string, body: Record<string, unknown>) {
    const startDayOfMonth = integer(body.startDayOfMonth, "Ngay bat dau tinh luong", 1, 28);
    const periodType = oneOf(body.periodType, "Loai ky han", ["MONTH", "CUSTOM"] as const);
    const fromDate = date(body.fromDate, "Tu ngay", periodType === "CUSTOM");
    const toDate = date(body.toDate, "Den ngay", periodType === "CUSTOM");
    if (fromDate && toDate && toDate < fromDate) throw new HttpError(400, "Den ngay phai sau tu ngay.");
    const paidHolidayIds = stringArray(body.paidHolidayIds, "Ngay le tinh luong");
    const employeeIds = stringArray(body.employeeIds, "Nhan vien ap dung");
    const hasCommission = boolean(body.hasCommission, "Co hoa hong");
    const applyToAll = boolean(body.applyToAll, "Ap dung tat ca");
    const [holidayCount, employeeCount] = await Promise.all([
      prisma.holiday.count({ where: { businessId, id: { in: paidHolidayIds } } }),
      prisma.employee.count({ where: { businessId, id: { in: employeeIds } } }),
    ]);
    if (holidayCount !== paidHolidayIds.length) throw new HttpError(400, "Ngay le chon khong hop le.");
    if (employeeCount !== employeeIds.length) throw new HttpError(400, "Nhan vien chon khong hop le.");
    if (!applyToAll && employeeIds.length === 0) {
      throw new HttpError(400, "Chon it nhat mot nhan vien ap dung.");
    }
    const setting = await prisma.$transaction(async (tx) => {
      const row = await tx.payrollSetting.upsert({
        where: { businessId },
        create: {
          businessId, startDayOfMonth, periodType, fromDate, toDate, paidHolidayIds: paidHolidayIds as unknown as Prisma.InputJsonValue,
          hasCommission, applyToAll, employeeIds: employeeIds as unknown as Prisma.InputJsonValue,
        },
        update: {
          startDayOfMonth, periodType, fromDate, toDate, paidHolidayIds: paidHolidayIds as unknown as Prisma.InputJsonValue,
          hasCommission, applyToAll, employeeIds: employeeIds as unknown as Prisma.InputJsonValue,
        },
      });
      // Trang thai tinh luong cua ngay le duoc luu truc tiep tren bang ngay le.
      await tx.holiday.updateMany({ where: { businessId }, data: { isPaid: false } });
      if (paidHolidayIds.length) {
        await tx.holiday.updateMany({ where: { businessId, id: { in: paidHolidayIds } }, data: { isPaid: true } });
      }
      return row;
    });
    return { setting: presentSetting(setting) };
  }

  // === Mau luong ===
  async listTemplates(businessId: string) {
    const [rows, setting] = await Promise.all([
      prisma.salaryTemplate.findMany({ where: { businessId }, orderBy: { name: "asc" } }),
      prisma.payrollSetting.findUnique({ where: { businessId }, select: { startDayOfMonth: true } }),
    ]);
    const monthlyStartDay = setting?.startDayOfMonth ?? 1;
    return { templates: rows.map((row) => presentTemplate(row, monthlyStartDay)) };
  }

  async createTemplate(businessId: string, body: Record<string, unknown>) {
    const name = text(body.name, "Ten mau luong", 150);
    const duplicate = await prisma.salaryTemplate.findFirst({ where: { businessId, name } });
    if (duplicate) throw new HttpError(409, "Ten mau luong nay da ton tai.");
    const periodType = oneOf(body.periodType, "Ky han", ["MONTH", "CUSTOM"] as const);
    const monthlyStartDay = periodType === "MONTH"
      ? (await prisma.payrollSetting.findUnique({ where: { businessId }, select: { startDayOfMonth: true } }))?.startDayOfMonth ?? 1
      : null;
    const commissionEnabled = boolean(body.commissionEnabled, "Co hoa hong");
    const commissionType = commissionEnabled
      ? oneOf(body.commissionType, "Loai hoa hong", ["PERSONAL_REVENUE", "GROSS_PROFIT", "STORE_REVENUE"] as const)
      : null;
    const revenueMode = commissionType === "PERSONAL_REVENUE"
      ? oneOf(body.revenueMode, "Hinh thuc doanh thu ca nhan", ["TOTAL", "TIER", "ABOVE_MIN"] as const)
      : null;
    const row = await prisma.salaryTemplate.create({
      data: {
        businessId, name, periodType,
        periodStartDay: monthlyStartDay,
        periodEndDay: null,
        customFrom: periodType === "CUSTOM" ? date(body.customFrom, "Tu ngay") : null,
        customTo: periodType === "CUSTOM" ? date(body.customTo, "Den ngay") : null,
        commissionEnabled, commissionType, revenueMode,
        minRevenue: revenueMode === "ABOVE_MIN" ? decimal(body.minRevenue, "Doanh thu toi thieu", 0) : null,
        commissionTiers: parseTiers(body.commissionTiers) as unknown as Prisma.InputJsonValue,
        note: optionalText(body.note, "Ghi chu", 1000),
      },
    });
    return { template: presentTemplate(row, monthlyStartDay) };
  }

  async updateTemplate(businessId: string, templateId: string, body: Record<string, unknown>) {
    id(templateId, "templateId");
    const existing = await prisma.salaryTemplate.findFirst({ where: { id: templateId, businessId } });
    if (!existing) throw new HttpError(404, "Khong tim thay mau luong.");
    const name = body.name === undefined ? existing.name : text(body.name, "Ten mau luong", 150);
    const duplicate = await prisma.salaryTemplate.findFirst({ where: { businessId, name, id: { not: templateId } } });
    if (duplicate) throw new HttpError(409, "Ten mau luong nay da ton tai.");
    const periodType = body.periodType === undefined ? existing.periodType : oneOf(body.periodType, "Ky han", ["MONTH", "CUSTOM"] as const);
    const monthlyStartDay = periodType === "MONTH"
      ? (await prisma.payrollSetting.findUnique({ where: { businessId }, select: { startDayOfMonth: true } }))?.startDayOfMonth ?? 1
      : null;
    const commissionEnabled = body.commissionEnabled === undefined
      ? existing.commissionEnabled : boolean(body.commissionEnabled, "Co hoa hong");
    const commissionType = commissionEnabled
      ? oneOf(body.commissionType ?? existing.commissionType, "Loai hoa hong", ["PERSONAL_REVENUE", "GROSS_PROFIT", "STORE_REVENUE"] as const)
      : null;
    const revenueMode = commissionType === "PERSONAL_REVENUE"
      ? oneOf(body.revenueMode ?? existing.revenueMode, "Hinh thuc doanh thu ca nhan", ["TOTAL", "TIER", "ABOVE_MIN"] as const)
      : null;
    const row = await prisma.salaryTemplate.update({
      where: { id: templateId },
      data: {
        name, periodType,
        periodStartDay: monthlyStartDay,
        periodEndDay: null,
        customFrom: periodType === "CUSTOM" ? date(body.customFrom ?? isoDate(existing.customFrom), "Tu ngay")! : null,
        customTo: periodType === "CUSTOM" ? date(body.customTo ?? isoDate(existing.customTo), "Den ngay")! : null,
        commissionEnabled, commissionType, revenueMode,
        minRevenue: revenueMode === "ABOVE_MIN" ? decimal(body.minRevenue ?? existing.minRevenue?.toString() ?? 0, "Doanh thu toi thieu", 0) : null,
        commissionTiers: (body.commissionTiers === undefined
          ? existing.commissionTiers : parseTiers(body.commissionTiers)) as unknown as Prisma.InputJsonValue,
        note: body.note === undefined ? existing.note : optionalText(body.note, "Ghi chu", 1000),
      },
    });
    return { template: presentTemplate(row, monthlyStartDay) };
  }

  async removeTemplate(businessId: string, templateId: string) {
    id(templateId, "templateId");
    const used = await prisma.employeeSalary.count({ where: { businessId, templateId } });
    if (used) throw new HttpError(409, "Mau luong dang duoc su dung. Hay doi mau cua nhan vien truoc.");
    const result = await prisma.salaryTemplate.deleteMany({ where: { id: templateId, businessId } });
    if (!result.count) throw new HttpError(404, "Khong tim thay mau luong.");
    return { ok: true };
  }

  /** Doc bang hoa hong tu Excel de nap vao mau luong; khong ghi DB. */
  async importCommissionTiers(file: Express.Multer.File) {
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(file.buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    } catch {
      throw new HttpError(400, "Khong doc duoc file. Hay dung file Excel .xlsx.");
    }
    const sheet = workbook.worksheets[0];
    if (!sheet || sheet.rowCount < 2) throw new HttpError(400, "File can co tieu de va it nhat mot dong hoa hong.");
    if (sheet.rowCount > 501) throw new HttpError(400, "Moi file toi da 500 muc hoa hong.");
    const raw = (value: ExcelJS.CellValue): string => {
      if (value === null || value === undefined) return "";
      if (typeof value === "object") {
        if ("richText" in value) return value.richText.map((part) => part.text).join("").trim();
        if ("text" in value) return String(value.text).trim();
        return "";
      }
      return String(value).trim();
    };
    const tiers: CommissionTier[] = [];
    const errors: Array<{ row: number; message: string }> = [];
    sheet.eachRow((row, index) => {
      if (index === 1) return;
      const name = raw(row.getCell(1).value);
      const fromAmount = raw(row.getCell(2).value);
      const ratePercent = raw(row.getCell(3).value);
      const amount = raw(row.getCell(4).value);
      if (!name && !fromAmount && !ratePercent && !amount) return;
      try {
        tiers.push({
          name: text(name, "Ten muc", 100),
          fromAmount: money(decimal(fromAmount || 0, "Tu tien", 0)),
          ratePercent: money(decimal(ratePercent || 0, "Ty le %", 0, 100)),
          amount: money(decimal(amount || 0, "Tien hoa hong", 0)),
        });
      } catch (error) {
        errors.push({ row: index, message: error instanceof Error ? error.message : "Dong khong hop le." });
      }
    });
    if (!tiers.length && !errors.length) throw new HttpError(400, "File khong co muc hoa hong nao.");
    return { tiers: tiers.sort((a, b) => Number(a.fromAmount) - Number(b.fromAmount)), errors };
  }

  async commissionTemplate() {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Hoa hong");
    sheet.addRow(["Ten muc", "Tu tien (VND)", "Ty le (%)", "Tien co dinh (VND)"]);
    sheet.getRow(1).font = { bold: true };
    sheet.addRow(["Muc 1", "0", "5", "0"]);
    sheet.columns = [{ width: 24 }, { width: 20 }, { width: 16 }, { width: 22 }];
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  // === Thiet lap luong cho nhan vien ===
  async listEmployeeSalaries(businessId: string) {
    const [employees, salaries, templates, allowances, deductions] = await Promise.all([
      prisma.employee.findMany({ where: { businessId }, orderBy: { code: "asc" } }),
      prisma.employeeSalary.findMany({ where: { businessId } }),
      prisma.salaryTemplate.findMany({ where: { businessId }, orderBy: { name: "asc" } }),
      prisma.allowance.findMany({ where: { businessId }, orderBy: { name: "asc" } }),
      prisma.deduction.findMany({ where: { businessId }, orderBy: { name: "asc" } }),
    ]);
    const salaryByEmployee = new Map(salaries.map((row) => [row.employeeId, row]));
    return {
      items: employees.map((employee) => {
        const salary = salaryByEmployee.get(employee.id);
        return {
          employee: { id: employee.id, code: employee.code, fullName: employee.fullName, email: employee.email, status: employee.status },
          configured: Boolean(salary),
          salary: salary ? {
            id: salary.id,
            paymentType: salary.paymentType,
            rate: money(salary.rate),
            templateId: salary.templateId,
            allowanceIds: salary.allowanceIds,
            deductionIds: salary.deductionIds,
            effectiveFrom: isoDate(salary.effectiveFrom),
            note: salary.note,
          } : null,
        };
      }),
      templates: templates.map(presentTemplate),
      allowances: allowances.map(presentAllowance),
      deductions: deductions.map(presentDeduction),
    };
  }

  async upsertEmployeeSalary(businessId: string, employeeId: string, body: Record<string, unknown>) {
    id(employeeId, "employeeId");
    const employee = await prisma.employee.findFirst({ where: { id: employeeId, businessId } });
    if (!employee) throw new HttpError(404, "Khong tim thay nhan vien.");
    const paymentType = oneOf(body.paymentType, "Hinh thuc tra luong", ["FIXED", "HOURLY", "DAILY", "SHIFT"] as const);
    const rate = decimal(body.rate, "Muc luong", 0);
    const effectiveFrom = date(body.effectiveFrom, "Ap dung tu ngay")!;
    const templateId = body.templateId ? id(body.templateId, "Mau luong") : null;
    if (templateId) {
      const template = await prisma.salaryTemplate.findFirst({ where: { id: templateId, businessId } });
      if (!template) throw new HttpError(404, "Khong tim thay mau luong.");
    }
    const allowanceIds = stringArray(body.allowanceIds, "Phu cap");
    const deductionIds = stringArray(body.deductionIds, "Giam tru");
    const [allowanceCount, deductionCount] = await Promise.all([
      prisma.allowance.count({ where: { businessId, id: { in: allowanceIds } } }),
      prisma.deduction.count({ where: { businessId, id: { in: deductionIds } } }),
    ]);
    if (allowanceCount !== allowanceIds.length || deductionCount !== deductionIds.length) {
      throw new HttpError(400, "Phu cap hoac giam tru duoc chon khong hop le.");
    }
    const row = await prisma.employeeSalary.upsert({
      where: { businessId_employeeId: { businessId, employeeId } },
      create: {
        businessId, employeeId, templateId, paymentType, rate, effectiveFrom,
        allowanceIds: allowanceIds as unknown as Prisma.InputJsonValue,
        deductionIds: deductionIds as unknown as Prisma.InputJsonValue,
        note: optionalText(body.note, "Ghi chu", 1000),
      },
      update: {
        templateId, paymentType, rate, effectiveFrom,
        allowanceIds: allowanceIds as unknown as Prisma.InputJsonValue,
        deductionIds: deductionIds as unknown as Prisma.InputJsonValue,
        note: optionalText(body.note, "Ghi chu", 1000),
      },
    });
    return { salary: {
      id: row.id, paymentType: row.paymentType, rate: money(row.rate), templateId: row.templateId,
      allowanceIds: row.allowanceIds, deductionIds: row.deductionIds,
      effectiveFrom: isoDate(row.effectiveFrom), note: row.note,
    } };
  }

  async removeEmployeeSalary(businessId: string, employeeId: string) {
    id(employeeId, "employeeId");
    const result = await prisma.employeeSalary.deleteMany({ where: { businessId, employeeId } });
    if (!result.count) throw new HttpError(404, "Nhan vien chua co thiet lap luong.");
    return { ok: true };
  }

  // === Phu cap ===
  async listAllowances(businessId: string) {
    const rows = await prisma.allowance.findMany({ where: { businessId }, orderBy: { name: "asc" } });
    return { allowances: rows.map(presentAllowance) };
  }

  async createAllowance(businessId: string, body: Record<string, unknown>) {
    const name = text(body.name, "Ten phu cap", 150);
    const duplicate = await prisma.allowance.findFirst({ where: { businessId, name } });
    if (duplicate) throw new HttpError(409, "Ten phu cap nay da ton tai.");
    const amountType = oneOf(body.amountType, "Don vi phu cap", ["AMOUNT", "PERCENT"] as const);
    const row = await prisma.allowance.create({
      data: {
        businessId, name, amountType,
        amount: decimal(body.amount, "So tien phu cap", 0, amountType === "PERCENT" ? 100 : 1_000_000_000),
        applyMode: oneOf(body.applyMode, "Ap dung phu cap", ["FIXED", "PER_DAY"] as const),
        isActive: boolean(body.isActive, "isActive", true),
      },
    });
    return { allowance: presentAllowance(row) };
  }

  async updateAllowance(businessId: string, allowanceId: string, body: Record<string, unknown>) {
    id(allowanceId, "allowanceId");
    const existing = await prisma.allowance.findFirst({ where: { id: allowanceId, businessId } });
    if (!existing) throw new HttpError(404, "Khong tim thay phu cap.");
    const name = body.name === undefined ? existing.name : text(body.name, "Ten phu cap", 150);
    const duplicate = await prisma.allowance.findFirst({ where: { businessId, name, id: { not: allowanceId } } });
    if (duplicate) throw new HttpError(409, "Ten phu cap nay da ton tai.");
    const amountType = body.amountType === undefined ? existing.amountType : oneOf(body.amountType, "Don vi phu cap", ["AMOUNT", "PERCENT"] as const);
    const amount = body.amount === undefined ? existing.amount : decimal(body.amount, "So tien phu cap", 0, amountType === "PERCENT" ? 100 : 1_000_000_000);
    const row = await prisma.allowance.update({
      where: { id: allowanceId },
      data: {
        name, amountType, amount,
        applyMode: body.applyMode === undefined ? existing.applyMode : oneOf(body.applyMode, "Ap dung phu cap", ["FIXED", "PER_DAY"] as const),
        isActive: body.isActive === undefined ? existing.isActive : boolean(body.isActive, "isActive"),
      },
    });
    return { allowance: presentAllowance(row) };
  }

  async removeAllowance(businessId: string, allowanceId: string) {
    id(allowanceId, "allowanceId");
    const result = await prisma.allowance.deleteMany({ where: { id: allowanceId, businessId } });
    if (!result.count) throw new HttpError(404, "Khong tim thay phu cap.");
    return { ok: true };
  }

  // === Giam tru ===
  async listDeductions(businessId: string) {
    const rows = await prisma.deduction.findMany({ where: { businessId }, orderBy: { name: "asc" } });
    return { deductions: rows.map(presentDeduction) };
  }

  async createDeduction(businessId: string, body: Record<string, unknown>) {
    const name = text(body.name, "Ten giam tru", 150);
    const duplicate = await prisma.deduction.findFirst({ where: { businessId, name } });
    if (duplicate) throw new HttpError(409, "Ten giam tru nay da ton tai.");
    const amountType = oneOf(body.amountType, "Don vi giam tru", ["AMOUNT", "PERCENT"] as const);
    const conditionType = oneOf(body.conditionType, "Dieu kien giam tru", ["ONCE", "PER_MINUTES"] as const);
    const row = await prisma.deduction.create({
      data: {
        businessId, name, amountType,
        amount: decimal(body.amount, "So tien giam tru", 0, amountType === "PERCENT" ? 100 : 1_000_000_000),
        reasonType: oneOf(body.reasonType, "Loai giam tru", ["LATE", "EARLY", "FIXED"] as const),
        conditionType,
        intervalMinutes: conditionType === "PER_MINUTES" ? integer(body.intervalMinutes, "So phut moi lan tru", 1, 480) : null,
        isActive: boolean(body.isActive, "isActive", true),
      },
    });
    return { deduction: presentDeduction(row) };
  }

  async updateDeduction(businessId: string, deductionId: string, body: Record<string, unknown>) {
    id(deductionId, "deductionId");
    const existing = await prisma.deduction.findFirst({ where: { id: deductionId, businessId } });
    if (!existing) throw new HttpError(404, "Khong tim thay giam tru.");
    const name = body.name === undefined ? existing.name : text(body.name, "Ten giam tru", 150);
    const duplicate = await prisma.deduction.findFirst({ where: { businessId, name, id: { not: deductionId } } });
    if (duplicate) throw new HttpError(409, "Ten giam tru nay da ton tai.");
    const amountType = body.amountType === undefined ? existing.amountType : oneOf(body.amountType, "Don vi giam tru", ["AMOUNT", "PERCENT"] as const);
    const conditionType = body.conditionType === undefined ? existing.conditionType : oneOf(body.conditionType, "Dieu kien giam tru", ["ONCE", "PER_MINUTES"] as const);
    const row = await prisma.deduction.update({
      where: { id: deductionId },
      data: {
        name, amountType, conditionType,
        amount: body.amount === undefined ? existing.amount : decimal(body.amount, "So tien giam tru", 0, amountType === "PERCENT" ? 100 : 1_000_000_000),
        reasonType: body.reasonType === undefined ? existing.reasonType : oneOf(body.reasonType, "Loai giam tru", ["LATE", "EARLY", "FIXED"] as const),
        intervalMinutes: conditionType === "PER_MINUTES"
          ? integer(body.intervalMinutes ?? existing.intervalMinutes, "So phut moi lan tru", 1, 480) : null,
        isActive: body.isActive === undefined ? existing.isActive : boolean(body.isActive, "isActive"),
      },
    });
    return { deduction: presentDeduction(row) };
  }

  async removeDeduction(businessId: string, deductionId: string) {
    id(deductionId, "deductionId");
    const result = await prisma.deduction.deleteMany({ where: { id: deductionId, businessId } });
    if (!result.count) throw new HttpError(404, "Khong tim thay giam tru.");
    return { ok: true };
  }
}

export const payrollConfigService = new PayrollConfigService();

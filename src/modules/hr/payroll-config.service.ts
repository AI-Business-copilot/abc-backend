import ExcelJS from "exceljs";
import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import {
  boolean, date, decimal, id, integer, isoDate, jsonArray, money, oneOf, optionalText, stringArray, text,
} from "./hr.input";

function presentSetting(row: { startDayOfMonth: number; hasCommission: boolean }) {
  return {
    startDayOfMonth: row.startDayOfMonth,
    hasCommission: row.hasCommission,
  };
}

function presentTemplate(row: Prisma.SalaryTemplateGetPayload<Record<string, never>>) {
  return {
    id: row.id,
    name: row.name,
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

/** Doc mot o Excel thanh chuoi da trim, ho tro ca richText va hyperlink. */
function sheetText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((part) => part.text).join("").trim();
    if ("text" in value) return String(value.text).trim();
    return "";
  }
  return String(value).trim();
}

/** Chuyen nhan tieng Viet hoac ma tieng Anh trong Excel ve ma noi bo. */
function excelChoice<T extends string>(value: string, map: Record<string, T>, label: string): T {
  const key = value.trim().toLowerCase();
  if (!key) throw new HttpError(400, `${label} khong duoc de trong.`);
  const found = map[key];
  if (!found) throw new HttpError(400, `${label} khong hop le: ${value}`);
  return found;
}

function excelBoolean(value: string, fallback: boolean): boolean {
  const key = value.trim().toLowerCase();
  if (!key) return fallback;
  if (["co", "có", "yes", "true", "1", "x", "dang ap dung", "đang áp dụng"].includes(key)) return true;
  if (["khong", "không", "no", "false", "0", "ngung", "ngừng", "ngung ap dung", "ngừng áp dụng"].includes(key)) return false;
  throw new HttpError(400, `Gia tri dung/sai khong hop le: ${value}`);
}

const AMOUNT_TYPE_LABELS: Record<string, "AMOUNT" | "PERCENT"> = {
  "tien": "AMOUNT", "tiền": "AMOUNT", "amount": "AMOUNT",
  "phan tram": "PERCENT", "phần trăm": "PERCENT", "percent": "PERCENT", "%": "PERCENT",
};
const ALLOWANCE_MODE_LABELS: Record<string, "FIXED" | "PER_DAY"> = {
  "co dinh": "FIXED", "cố định": "FIXED", "fixed": "FIXED",
  "theo ngay cong": "PER_DAY", "theo ngày công": "PER_DAY", "per_day": "PER_DAY",
  "ngay cong": "PER_DAY", "ngày công": "PER_DAY",
};
const DEDUCTION_REASON_LABELS: Record<string, "LATE" | "EARLY" | "FIXED"> = {
  "di muon": "LATE", "đi muộn": "LATE", "late": "LATE",
  "ve som": "EARLY", "về sớm": "EARLY", "early": "EARLY",
  "co dinh": "FIXED", "cố định": "FIXED", "fixed": "FIXED",
};
const DEDUCTION_CONDITION_LABELS: Record<string, "ONCE" | "PER_MINUTES"> = {
  "moi lan vi pham": "ONCE", "mỗi lần vi phạm": "ONCE", "once": "ONCE",
  "theo so phut vuot": "PER_MINUTES", "theo số phút vượt": "PER_MINUTES",
  "per_minutes": "PER_MINUTES", "so phut": "PER_MINUTES", "số phút": "PER_MINUTES",
};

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
    const setting = await prisma.payrollSetting.findUnique({ where: { businessId } });
    return {
      setting: setting
        ? presentSetting(setting)
        : { startDayOfMonth: 1, hasCommission: false },
    };
  }

  async upsertSetting(businessId: string, body: Record<string, unknown>) {
    const startDayOfMonth = integer(body.startDayOfMonth, "Ngay bat dau tinh luong", 1, 28);
    const hasCommission = boolean(body.hasCommission, "Co hoa hong");
    const setting = await prisma.payrollSetting.upsert({
      where: { businessId },
      create: { businessId, startDayOfMonth, hasCommission },
      update: { startDayOfMonth, hasCommission },
    });
    return { setting: presentSetting(setting) };
  }

  /** Hoa hồng chỉ được bật khi thiết lập chung của doanh nghiệp đang bật. */
  private async globalCommissionEnabled(businessId: string) {
    const setting = await prisma.payrollSetting.findUnique({
      where: { businessId },
      select: { hasCommission: true },
    });
    return setting?.hasCommission ?? false;
  }

  // === Mau luong ===
  async listTemplates(businessId: string) {
    const rows = await prisma.salaryTemplate.findMany({ where: { businessId }, orderBy: { name: "asc" } });
    return { templates: rows.map(presentTemplate) };
  }

  async createTemplate(businessId: string, body: Record<string, unknown>) {
    const name = text(body.name, "Ten mau luong", 150);
    const duplicate = await prisma.salaryTemplate.findFirst({ where: { businessId, name } });
    if (duplicate) throw new HttpError(409, "Ten mau luong nay da ton tai.");
    const commissionEnabled = boolean(body.commissionEnabled, "Co hoa hong");
    if (commissionEnabled && !(await this.globalCommissionEnabled(businessId))) {
      throw new HttpError(400, "Bat hoa hong trong thiet lap ky luong truoc khi cau hinh mau luong.");
    }
    const commissionType = commissionEnabled
      ? oneOf(body.commissionType, "Loai hoa hong", ["PERSONAL_REVENUE", "GROSS_PROFIT", "STORE_REVENUE"] as const)
      : null;
    const revenueMode = commissionType === "PERSONAL_REVENUE"
      ? oneOf(body.revenueMode, "Hinh thuc doanh thu ca nhan", ["TOTAL", "TIER", "ABOVE_MIN"] as const)
      : null;
    const row = await prisma.salaryTemplate.create({
      data: {
        businessId, name, commissionEnabled, commissionType, revenueMode,
        minRevenue: revenueMode === "ABOVE_MIN" ? decimal(body.minRevenue, "Doanh thu toi thieu", 0) : null,
        commissionTiers: parseTiers(body.commissionTiers) as unknown as Prisma.InputJsonValue,
        note: optionalText(body.note, "Ghi chu", 1000),
      },
    });
    return { template: presentTemplate(row) };
  }

  async updateTemplate(businessId: string, templateId: string, body: Record<string, unknown>) {
    id(templateId, "templateId");
    const existing = await prisma.salaryTemplate.findFirst({ where: { id: templateId, businessId } });
    if (!existing) throw new HttpError(404, "Khong tim thay mau luong.");
    const name = body.name === undefined ? existing.name : text(body.name, "Ten mau luong", 150);
    const duplicate = await prisma.salaryTemplate.findFirst({ where: { businessId, name, id: { not: templateId } } });
    if (duplicate) throw new HttpError(409, "Ten mau luong nay da ton tai.");
    const requestedCommission = body.commissionEnabled === undefined
      ? undefined : boolean(body.commissionEnabled, "Co hoa hong");
    if (requestedCommission === true && !(await this.globalCommissionEnabled(businessId))) {
      throw new HttpError(400, "Bat hoa hong trong thiet lap ky luong truoc khi cau hinh mau luong.");
    }
    const commissionEnabled = requestedCommission === undefined ? existing.commissionEnabled : requestedCommission;
    const commissionType = commissionEnabled
      ? oneOf(body.commissionType ?? existing.commissionType, "Loai hoa hong", ["PERSONAL_REVENUE", "GROSS_PROFIT", "STORE_REVENUE"] as const)
      : null;
    const revenueMode = commissionType === "PERSONAL_REVENUE"
      ? oneOf(body.revenueMode ?? existing.revenueMode, "Hinh thuc doanh thu ca nhan", ["TOTAL", "TIER", "ABOVE_MIN"] as const)
      : null;
    const row = await prisma.salaryTemplate.update({
      where: { id: templateId },
      data: {
        name, commissionEnabled, commissionType, revenueMode,
        minRevenue: revenueMode === "ABOVE_MIN" ? decimal(body.minRevenue ?? existing.minRevenue?.toString() ?? 0, "Doanh thu toi thieu", 0) : null,
        commissionTiers: (body.commissionTiers === undefined
          ? existing.commissionTiers : parseTiers(body.commissionTiers)) as unknown as Prisma.InputJsonValue,
        note: body.note === undefined ? existing.note : optionalText(body.note, "Ghi chu", 1000),
      },
    });
    return { template: presentTemplate(row) };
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

  /** Doc file Excel phu cap va upsert theo ten; dong loi khong lam hong cac dong hop le. */
  async importAllowances(businessId: string, file: Express.Multer.File) {
    const sheet = await this.readPolicySheet(file);
    const errors: Array<{ row: number; message: string }> = [];
    let created = 0;
    let updated = 0;
    for (let index = 2; index <= sheet.rowCount; index += 1) {
      const row = sheet.getRow(index);
      const nameValue = sheetText(row.getCell(1).value);
      const typeValue = sheetText(row.getCell(2).value);
      const amountValue = sheetText(row.getCell(3).value);
      if (!nameValue && !typeValue && !amountValue) continue;
      try {
        const name = text(nameValue, "Ten phu cap", 150);
        const amountType = excelChoice(typeValue, AMOUNT_TYPE_LABELS, "Don vi phu cap");
        const amount = decimal(amountValue, "So tien phu cap", 0, amountType === "PERCENT" ? 100 : 1_000_000_000);
        const applyMode = amountType === "PERCENT"
          ? "FIXED"
          : excelChoice(sheetText(row.getCell(4).value), ALLOWANCE_MODE_LABELS, "Cach ap dung phu cap");
        const isActive = excelBoolean(sheetText(row.getCell(5).value), true);
        const existing = await prisma.allowance.findFirst({ where: { businessId, name } });
        if (existing) {
          await prisma.allowance.update({
            where: { id: existing.id },
            data: { amountType, amount, applyMode, isActive },
          });
          updated += 1;
        } else {
          await prisma.allowance.create({
            data: { businessId, name, amountType, amount, applyMode, isActive },
          });
          created += 1;
        }
      } catch (error) {
        errors.push({ row: index, message: error instanceof Error ? error.message : "Dong khong hop le." });
      }
    }
    if (!created && !updated && !errors.length) throw new HttpError(400, "File khong co dong phu cap nao.");
    return { created, updated, errors };
  }

  async allowanceTemplate() {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Phu cap");
    sheet.addRow(["Ten phu cap", "Don vi", "Gia tri", "Cach ap dung", "Dang ap dung"]);
    sheet.getRow(1).font = { bold: true };
    sheet.addRow(["Phu cap xang xe", "Tien", "500000", "Co dinh", "Co"]);
    sheet.addRow(["Phu cap an trua", "Phan tram", "5", "Co dinh", "Co"]);
    sheet.addRow(["Phu cap chuyen can", "Tien", "100000", "Theo ngay cong", "Co"]);
    sheet.columns = [{ width: 28 }, { width: 14 }, { width: 16 }, { width: 22 }, { width: 16 }];
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  /** Doc file Excel giam tru va upsert theo ten. */
  async importDeductions(businessId: string, file: Express.Multer.File) {
    const sheet = await this.readPolicySheet(file);
    const errors: Array<{ row: number; message: string }> = [];
    let created = 0;
    let updated = 0;
    for (let index = 2; index <= sheet.rowCount; index += 1) {
      const row = sheet.getRow(index);
      const nameValue = sheetText(row.getCell(1).value);
      const typeValue = sheetText(row.getCell(2).value);
      const amountValue = sheetText(row.getCell(3).value);
      if (!nameValue && !typeValue && !amountValue) continue;
      try {
        const name = text(nameValue, "Ten giam tru", 150);
        const amountType = excelChoice(typeValue, AMOUNT_TYPE_LABELS, "Don vi giam tru");
        const amount = decimal(amountValue, "So tien giam tru", 0, amountType === "PERCENT" ? 100 : 1_000_000_000);
        const reasonType = excelChoice(sheetText(row.getCell(4).value), DEDUCTION_REASON_LABELS, "Loai vi pham");
        const conditionType = reasonType === "FIXED"
          ? "ONCE"
          : excelChoice(sheetText(row.getCell(5).value), DEDUCTION_CONDITION_LABELS, "Dieu kien giam tru");
        const intervalMinutes = conditionType === "PER_MINUTES"
          ? integer(sheetText(row.getCell(6).value), "So phut moi lan tru", 1, 480)
          : null;
        const isActive = excelBoolean(sheetText(row.getCell(7).value), true);
        const existing = await prisma.deduction.findFirst({ where: { businessId, name } });
        if (existing) {
          await prisma.deduction.update({
            where: { id: existing.id },
            data: { amountType, amount, reasonType, conditionType, intervalMinutes, isActive },
          });
          updated += 1;
        } else {
          await prisma.deduction.create({
            data: { businessId, name, amountType, amount, reasonType, conditionType, intervalMinutes, isActive },
          });
          created += 1;
        }
      } catch (error) {
        errors.push({ row: index, message: error instanceof Error ? error.message : "Dong khong hop le." });
      }
    }
    if (!created && !updated && !errors.length) throw new HttpError(400, "File khong co dong giam tru nao.");
    return { created, updated, errors };
  }

  async deductionTemplate() {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Giam tru");
    sheet.addRow(["Ten giam tru", "Don vi", "Gia tri", "Loai vi pham", "Dieu kien", "So phut moi lan tru", "Dang ap dung"]);
    sheet.getRow(1).font = { bold: true };
    sheet.addRow(["Di muon", "Tien", "50000", "Di muon", "Moi lan vi pham", "", "Co"]);
    sheet.addRow(["Ve som theo phut", "Tien", "10000", "Ve som", "Theo so phut vuot", "15", "Co"]);
    sheet.addRow(["Tam ung", "Tien", "200000", "Co dinh", "", "", "Co"]);
    sheet.columns = [{ width: 28 }, { width: 14 }, { width: 16 }, { width: 18 }, { width: 22 }, { width: 20 }, { width: 16 }];
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  private async readPolicySheet(file: Express.Multer.File) {
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(file.buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    } catch {
      throw new HttpError(400, "Khong doc duoc file. Hay dung file Excel .xlsx.");
    }
    const sheet = workbook.worksheets[0];
    if (!sheet || sheet.rowCount < 2) throw new HttpError(400, "File can co tieu de va it nhat mot dong.");
    if (sheet.rowCount > 1001) throw new HttpError(400, "Moi file toi da 1000 dong.");
    return sheet;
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

import type { Request, Response } from "express";

import { HttpError } from "../../shared/http/http-error";
import { attendanceService } from "./attendance.service";
import { attendanceRecordsService } from "./attendance-records.service";
import { employeesService } from "./employees.service";
import { payrollConfigService } from "./payroll-config.service";
import { payrollService } from "./payroll.service";

const business = (res: Response) => String(res.locals.businessId);
const actor = (req: Request, res: Response) => String(res.locals.userId ?? req.identity?.id ?? "");
const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
const query = (req: Request) => req.query as Record<string, unknown>;

export class HrController {
  // Nhan vien
  async listEmployees(req: Request, res: Response) {
    return res.json(await employeesService.list(business(res), query(req)));
  }
  async myEmployee(_req: Request, res: Response) {
    return res.json(await employeesService.myProfile(business(res), String(res.locals.userId)));
  }
  async createEmployee(req: Request, res: Response) {
    return res.status(201).json(await employeesService.create(business(res), body(req)));
  }
  async updateEmployee(req: Request, res: Response) {
    return res.json(await employeesService.update(business(res), String(req.params.id), body(req)));
  }
  async removeEmployee(req: Request, res: Response) {
    return res.json(await employeesService.remove(business(res), String(req.params.id)));
  }
  async importEmployees(req: Request, res: Response) {
    return res.status(201).json(await employeesService.import(business(res), req.file!));
  }
  async syncEmployees(_req: Request, res: Response) {
    return res.json(await employeesService.syncMembers(business(res)));
  }
  async employeeTemplate(_req: Request, res: Response) {
    const buffer = await employeesService.template();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="hr-employee-template.xlsx"');
    return res.send(buffer);
  }

  // Cham cong
  async listShifts(_req: Request, res: Response) {
    return res.json(await attendanceService.listShifts(business(res)));
  }
  async createShift(req: Request, res: Response) {
    return res.status(201).json(await attendanceService.createShift(business(res), body(req)));
  }
  async updateShift(req: Request, res: Response) {
    return res.json(await attendanceService.updateShift(business(res), String(req.params.id), body(req)));
  }
  async removeShift(req: Request, res: Response) {
    return res.json(await attendanceService.removeShift(business(res), String(req.params.id)));
  }
  async listHolidays(_req: Request, res: Response) {
    return res.json(await attendanceService.listHolidays(business(res)));
  }
  async createHoliday(req: Request, res: Response) {
    return res.status(201).json(await attendanceService.createHoliday(business(res), body(req)));
  }
  async removeHoliday(req: Request, res: Response) {
    return res.json(await attendanceService.removeHoliday(business(res), String(req.params.id)));
  }
  async listSchedules(_req: Request, res: Response) {
    return res.json(await attendanceService.listSchedules(business(res)));
  }
  async createSchedule(req: Request, res: Response) {
    return res.status(201).json(await attendanceService.createSchedule(business(res), body(req)));
  }
  async updateSchedule(req: Request, res: Response) {
    return res.json(await attendanceService.updateSchedule(business(res), String(req.params.id), body(req)));
  }
  async assignSchedule(req: Request, res: Response) {
    return res.json(await attendanceService.assign(business(res), String(req.params.id), body(req).employeeIds));
  }
  async removeSchedule(req: Request, res: Response) {
    return res.json(await attendanceService.removeSchedule(business(res), String(req.params.id)));
  }
  async attendanceTemplate(req: Request, res: Response) {
    const kind = String(req.params.kind);
    if (!["shifts", "holidays", "schedules"].includes(kind)) throw new HttpError(404, "Khong tim thay mau import.");
    const buffer = await attendanceService.importTemplate(kind as "shifts" | "holidays" | "schedules");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="hr-attendance-${kind}-template.xlsx"`);
    return res.send(buffer);
  }
  async importAttendance(req: Request, res: Response) {
    const kind = String(req.params.kind);
    if (kind === "shifts") return res.status(201).json(await attendanceService.importShifts(business(res), req.file!));
    if (kind === "holidays") return res.status(201).json(await attendanceService.importHolidays(business(res), req.file!));
    if (kind === "schedules") return res.status(201).json(await attendanceService.importSchedules(business(res), req.file!));
    throw new HttpError(404, "Khong tim thay loai import.");
  }
  async attendanceSettings(_req: Request, res: Response) {
    return res.json(await attendanceRecordsService.getSettings(business(res)));
  }
  async saveAttendanceSettings(req: Request, res: Response) {
    return res.json(await attendanceRecordsService.saveSettings(business(res), body(req)));
  }
  async myAttendance(req: Request, res: Response) {
    return res.json(await attendanceRecordsService.myOccurrences(business(res), actor(req, res), query(req)));
  }
  async checkIn(req: Request, res: Response) {
    return res.status(201).json(await attendanceRecordsService.checkIn(business(res), actor(req, res), body(req), req.file));
  }
  async checkOut(req: Request, res: Response) {
    return res.json(await attendanceRecordsService.checkOut(business(res), actor(req, res), String(req.params.recordId), req.file));
  }
  async attendanceRecords(req: Request, res: Response) {
    return res.json(await attendanceRecordsService.listBusinessOccurrences(business(res), query(req)));
  }

  // Cai dat luong
  async getSetting(_req: Request, res: Response) {
    return res.json(await payrollConfigService.getSetting(business(res)));
  }
  async upsertSetting(req: Request, res: Response) {
    return res.json(await payrollConfigService.upsertSetting(business(res), body(req)));
  }
  async listTemplates(_req: Request, res: Response) {
    return res.json(await payrollConfigService.listTemplates(business(res)));
  }
  async createTemplate(req: Request, res: Response) {
    return res.status(201).json(await payrollConfigService.createTemplate(business(res), body(req)));
  }
  async updateTemplate(req: Request, res: Response) {
    return res.json(await payrollConfigService.updateTemplate(business(res), String(req.params.id), body(req)));
  }
  async removeTemplate(req: Request, res: Response) {
    return res.json(await payrollConfigService.removeTemplate(business(res), String(req.params.id)));
  }
  async importCommissions(req: Request, res: Response) {
    return res.json(await payrollConfigService.importCommissionTiers(req.file!));
  }
  async commissionTemplate(_req: Request, res: Response) {
    const buffer = await payrollConfigService.commissionTemplate();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="hr-commission-template.xlsx"');
    return res.send(buffer);
  }
  async importAllowances(req: Request, res: Response) {
    return res.json(await payrollConfigService.importAllowances(business(res), req.file!));
  }
  async allowanceTemplate(_req: Request, res: Response) {
    const buffer = await payrollConfigService.allowanceTemplate();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="hr-allowance-template.xlsx"');
    return res.send(buffer);
  }
  async importDeductions(req: Request, res: Response) {
    return res.json(await payrollConfigService.importDeductions(business(res), req.file!));
  }
  async deductionTemplate(_req: Request, res: Response) {
    const buffer = await payrollConfigService.deductionTemplate();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="hr-deduction-template.xlsx"');
    return res.send(buffer);
  }
  async listEmployeeSalaries(_req: Request, res: Response) {
    return res.json(await payrollConfigService.listEmployeeSalaries(business(res)));
  }
  async upsertEmployeeSalary(req: Request, res: Response) {
    return res.json(await payrollConfigService.upsertEmployeeSalary(business(res), String(req.params.employeeId), body(req)));
  }
  async removeEmployeeSalary(req: Request, res: Response) {
    return res.json(await payrollConfigService.removeEmployeeSalary(business(res), String(req.params.employeeId)));
  }
  async listAllowances(_req: Request, res: Response) {
    return res.json(await payrollConfigService.listAllowances(business(res)));
  }
  async createAllowance(req: Request, res: Response) {
    return res.status(201).json(await payrollConfigService.createAllowance(business(res), body(req)));
  }
  async updateAllowance(req: Request, res: Response) {
    return res.json(await payrollConfigService.updateAllowance(business(res), String(req.params.id), body(req)));
  }
  async removeAllowance(req: Request, res: Response) {
    return res.json(await payrollConfigService.removeAllowance(business(res), String(req.params.id)));
  }
  async listDeductions(_req: Request, res: Response) {
    return res.json(await payrollConfigService.listDeductions(business(res)));
  }
  async createDeduction(req: Request, res: Response) {
    return res.status(201).json(await payrollConfigService.createDeduction(business(res), body(req)));
  }
  async updateDeduction(req: Request, res: Response) {
    return res.json(await payrollConfigService.updateDeduction(business(res), String(req.params.id), body(req)));
  }
  async removeDeduction(req: Request, res: Response) {
    return res.json(await payrollConfigService.removeDeduction(business(res), String(req.params.id)));
  }

  // Tinh luong, cong no va lich su
  async summary(req: Request, res: Response) {
    return res.json(await payrollService.summary(business(res), query(req)));
  }
  async salesHistory(req: Request, res: Response) {
    return res.json(await payrollService.salesHistory(business(res), query(req)));
  }
  async deductionHistory(req: Request, res: Response) {
    return res.json(await payrollService.deductionHistory(business(res), query(req)));
  }
  async payments(req: Request, res: Response) {
    return res.json(await payrollService.payments(business(res), query(req)));
  }
  async recordPayment(req: Request, res: Response) {
    return res.status(201).json(await payrollService.recordPayment(business(res), actor(req, res), body(req)));
  }
  async debts(req: Request, res: Response) {
    return res.json(await payrollService.debts(business(res), query(req)));
  }
  async recordDebt(req: Request, res: Response) {
    return res.status(201).json(await payrollService.recordDebt(business(res), actor(req, res), body(req)));
  }
  async recordDeductionEvent(req: Request, res: Response) {
    return res.status(201).json(await payrollService.recordDeductionEvent(business(res), actor(req, res), body(req)));
  }
}

export const hrController = new HrController();

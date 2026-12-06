import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";

import { HttpError } from "../../shared/http/http-error";
import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { requirePermission } from "../../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { STORAGE_LIMITS } from "../../shared/infrastructure/storage/supabase-storage";
import { hrController } from "./hr.controller";

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 2, fieldSize: 4096 },
}).single("file");
const attendancePhoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: STORAGE_LIMITS.maxBytes, files: 1, fields: 3, fieldSize: 4096 },
}).single("photo");

function workbook(req: Request, res: Response, next: NextFunction) {
  upload(req, res, (error) => {
    if (error) {
      return next(error instanceof multer.MulterError
        ? new HttpError(400, "Chon mot file Excel toi da 5 MB.")
        : error);
    }
    if (!req.file || !/\.xlsx$/i.test(req.file.originalname)) {
      return next(new HttpError(400, "Chon file Excel .xlsx."));
    }
    next();
  });
}

function photo(req: Request, res: Response, next: NextFunction) {
  attendancePhoto(req, res, (error) => {
    if (error) {
      return next(error instanceof multer.MulterError
        ? new HttpError(400, "Ảnh chấm công không được vượt quá 5 MB.")
        : error);
    }
    next();
  });
}

router.use(requireSupabaseIdentity, requireBusinessScope);

// Nhan vien
router.get("/employees", requirePermission("employees.read"), hrController.listEmployees.bind(hrController));
router.get("/employees/me", hrController.myEmployee.bind(hrController));
router.post("/employees", requirePermission("employees.manage"), hrController.createEmployee.bind(hrController));
router.patch("/employees/:id", requirePermission("employees.manage"), hrController.updateEmployee.bind(hrController));
router.delete("/employees/:id", requirePermission("employees.manage"), hrController.removeEmployee.bind(hrController));
router.get("/employees/import-template", requirePermission("employees.read"), hrController.employeeTemplate.bind(hrController));
router.post("/employees/import", requirePermission("employees.manage"), workbook, hrController.importEmployees.bind(hrController));
router.post("/employees/sync-members", requirePermission("employees.manage"), hrController.syncEmployees.bind(hrController));

// Ca lam va lich
router.get("/shifts", requirePermission("employees.read"), hrController.listShifts.bind(hrController));
router.post("/shifts", requirePermission("attendance.manage"), hrController.createShift.bind(hrController));
router.patch("/shifts/:id", requirePermission("attendance.manage"), hrController.updateShift.bind(hrController));
router.delete("/shifts/:id", requirePermission("attendance.manage"), hrController.removeShift.bind(hrController));
router.get("/holidays", requirePermission("employees.read"), hrController.listHolidays.bind(hrController));
router.post("/holidays", requirePermission("attendance.manage"), hrController.createHoliday.bind(hrController));
router.delete("/holidays/:id", requirePermission("attendance.manage"), hrController.removeHoliday.bind(hrController));
router.get("/schedules", requirePermission("employees.read"), hrController.listSchedules.bind(hrController));
router.post("/schedules", requirePermission("attendance.manage"), hrController.createSchedule.bind(hrController));
router.patch("/schedules/:id", requirePermission("attendance.manage"), hrController.updateSchedule.bind(hrController));
router.post("/schedules/:id/assignments", requirePermission("attendance.manage"), hrController.assignSchedule.bind(hrController));
router.delete("/schedules/:id", requirePermission("attendance.manage"), hrController.removeSchedule.bind(hrController));
router.get("/attendance/import-template/:kind", requirePermission("employees.read"), hrController.attendanceTemplate.bind(hrController));
router.post("/attendance/import/:kind", requirePermission("attendance.manage"), workbook, hrController.importAttendance.bind(hrController));
router.get("/attendance/settings", requirePermission("employees.read"), hrController.attendanceSettings.bind(hrController));
router.put("/attendance/settings", requirePermission("attendance.manage"), hrController.saveAttendanceSettings.bind(hrController));
router.get("/attendance/me", hrController.myAttendance.bind(hrController));
router.post("/attendance/me/check-in", photo, hrController.checkIn.bind(hrController));
router.post("/attendance/me/:recordId/check-out", photo, hrController.checkOut.bind(hrController));
router.get("/attendance/records", requirePermission("attendance.manage"), hrController.attendanceRecords.bind(hrController));

// Cai dat va mau luong
router.get("/payroll-settings", requirePermission("payroll.read"), hrController.getSetting.bind(hrController));
router.put("/payroll-settings", requirePermission("payroll.manage"), hrController.upsertSetting.bind(hrController));
router.get("/salary-templates", requirePermission("payroll.read"), hrController.listTemplates.bind(hrController));
router.post("/salary-templates", requirePermission("payroll.manage"), hrController.createTemplate.bind(hrController));
router.patch("/salary-templates/:id", requirePermission("payroll.manage"), hrController.updateTemplate.bind(hrController));
router.delete("/salary-templates/:id", requirePermission("payroll.manage"), hrController.removeTemplate.bind(hrController));
router.get("/salary-templates/commission-template", requirePermission("payroll.read"), hrController.commissionTemplate.bind(hrController));
router.post("/salary-templates/import-commissions", requirePermission("payroll.manage"), workbook, hrController.importCommissions.bind(hrController));
router.get("/employee-salaries", requirePermission("payroll.read"), hrController.listEmployeeSalaries.bind(hrController));
router.put("/employee-salaries/:employeeId", requirePermission("payroll.manage"), hrController.upsertEmployeeSalary.bind(hrController));
router.delete("/employee-salaries/:employeeId", requirePermission("payroll.manage"), hrController.removeEmployeeSalary.bind(hrController));
router.get("/allowances", requirePermission("payroll.read"), hrController.listAllowances.bind(hrController));
router.get("/allowances/template", requirePermission("payroll.read"), hrController.allowanceTemplate.bind(hrController));
router.post("/allowances/import", requirePermission("payroll.manage"), workbook, hrController.importAllowances.bind(hrController));
router.post("/allowances", requirePermission("payroll.manage"), hrController.createAllowance.bind(hrController));
router.patch("/allowances/:id", requirePermission("payroll.manage"), hrController.updateAllowance.bind(hrController));
router.delete("/allowances/:id", requirePermission("payroll.manage"), hrController.removeAllowance.bind(hrController));
router.get("/deductions", requirePermission("payroll.read"), hrController.listDeductions.bind(hrController));
router.get("/deductions/template", requirePermission("payroll.read"), hrController.deductionTemplate.bind(hrController));
router.post("/deductions/import", requirePermission("payroll.manage"), workbook, hrController.importDeductions.bind(hrController));
router.post("/deductions", requirePermission("payroll.manage"), hrController.createDeduction.bind(hrController));
router.patch("/deductions/:id", requirePermission("payroll.manage"), hrController.updateDeduction.bind(hrController));
router.delete("/deductions/:id", requirePermission("payroll.manage"), hrController.removeDeduction.bind(hrController));

// Tong hop luong, cong no va lich su
router.get("/payroll/summary", requirePermission("payroll.read"), hrController.summary.bind(hrController));
router.get("/payroll/sales-history", requirePermission("payroll.read"), hrController.salesHistory.bind(hrController));
router.get("/payroll/deduction-history", requirePermission("payroll.read"), hrController.deductionHistory.bind(hrController));
router.get("/payroll/payments", requirePermission("payroll.read"), hrController.payments.bind(hrController));
router.post("/payroll/payments", requirePermission("payroll.manage"), hrController.recordPayment.bind(hrController));
router.get("/payroll/debts", requirePermission("payroll.read"), hrController.debts.bind(hrController));
router.post("/payroll/debts", requirePermission("payroll.manage"), hrController.recordDebt.bind(hrController));
router.post("/payroll/deduction-events", requirePermission("payroll.manage"), hrController.recordDeductionEvent.bind(hrController));

export default router;

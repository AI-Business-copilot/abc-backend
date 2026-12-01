import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import {
  boolean, date, id, integer, isoDate, money, numberArray, oneOf, stringArray, text, time,
} from "./hr.input";

function shiftHours(startTime: string, endTime: string) {
  const [startHour, startMinute] = startTime.split(":").map(Number);
  const [endHour, endMinute] = endTime.split(":").map(Number);
  let durationMinutes = endHour * 60 + endMinute - (startHour * 60 + startMinute);
  if (durationMinutes <= 0) durationMinutes += 24 * 60;
  return new Prisma.Decimal(durationMinutes).dividedBy(60).toDecimalPlaces(2);
}

function presentShift(row: Prisma.ShiftGetPayload<Record<string, never>>) {
  return {
    id: row.id,
    name: row.name,
    startTime: row.startTime,
    endTime: row.endTime,
    totalHours: money(row.totalHours),
    isActive: row.isActive,
  };
}

function presentHoliday(row: { id: string; name: string; date: Date; isPaid: boolean }) {
  return { id: row.id, name: row.name, date: isoDate(row.date), isPaid: row.isPaid };
}

export class AttendanceService {
  // === Ca lam viec ===
  async listShifts(businessId: string) {
    const rows = await prisma.shift.findMany({ where: { businessId }, orderBy: { name: "asc" } });
    return { shifts: rows.map(presentShift) };
  }

  async createShift(businessId: string, body: Record<string, unknown>) {
    const name = text(body.name, "Ten ca", 100);
    const startTime = time(body.startTime, "Gio bat dau");
    const endTime = time(body.endTime, "Gio ket thuc");
    const totalHours = shiftHours(startTime, endTime);
    const duplicate = await prisma.shift.findFirst({ where: { businessId, name } });
    if (duplicate) throw new HttpError(409, "Ten ca nay da ton tai.");
    const row = await prisma.shift.create({
      data: { businessId, name, startTime, endTime, totalHours, isActive: boolean(body.isActive, "isActive", true) },
    });
    return { shift: presentShift(row) };
  }

  async updateShift(businessId: string, shiftId: string, body: Record<string, unknown>) {
    id(shiftId, "shiftId");
    const existing = await prisma.shift.findFirst({ where: { id: shiftId, businessId } });
    if (!existing) throw new HttpError(404, "Khong tim thay ca lam viec.");
    const name = body.name === undefined ? existing.name : text(body.name, "Ten ca", 100);
    const startTime = body.startTime === undefined ? existing.startTime : time(body.startTime, "Gio bat dau");
    const endTime = body.endTime === undefined ? existing.endTime : time(body.endTime, "Gio ket thuc");
    const totalHours = startTime === existing.startTime && endTime === existing.endTime
      ? existing.totalHours
      : shiftHours(startTime, endTime);
    const duplicate = await prisma.shift.findFirst({ where: { businessId, name, id: { not: shiftId } } });
    if (duplicate) throw new HttpError(409, "Ten ca nay da ton tai.");
    const row = await prisma.shift.update({
      where: { id: shiftId },
      data: { name, startTime, endTime, totalHours, isActive: body.isActive === undefined ? existing.isActive : boolean(body.isActive, "isActive") },
    });
    return { shift: presentShift(row) };
  }

  async removeShift(businessId: string, shiftId: string) {
    id(shiftId, "shiftId");
    const used = await prisma.workSchedule.count({ where: { businessId, shiftId } });
    if (used) throw new HttpError(409, "Ca nay dang duoc lich su dung. Hay doi lich sang ca khac truoc.");
    const result = await prisma.shift.deleteMany({ where: { id: shiftId, businessId } });
    if (!result.count) throw new HttpError(404, "Khong tim thay ca lam viec.");
    return { ok: true };
  }

  // === Ngay le ===
  async listHolidays(businessId: string) {
    const rows = await prisma.holiday.findMany({ where: { businessId }, orderBy: { date: "asc" } });
    return { holidays: rows.map(presentHoliday) };
  }

  async createHoliday(businessId: string, body: Record<string, unknown>) {
    const name = text(body.name, "Ten ngay le", 150);
    const holidayDate = date(body.date, "Ngay le")!;
    const duplicate = await prisma.holiday.findFirst({ where: { businessId, date: holidayDate } });
    if (duplicate) throw new HttpError(409, "Ngay le nay da ton tai.");
    const row = await prisma.holiday.create({
      data: { businessId, name, date: holidayDate, isPaid: boolean(body.isPaid, "isPaid") },
    });
    return { holiday: presentHoliday(row) };
  }

  async removeHoliday(businessId: string, holidayId: string) {
    id(holidayId, "holidayId");
    const result = await prisma.holiday.deleteMany({ where: { id: holidayId, businessId } });
    if (!result.count) throw new HttpError(404, "Khong tim thay ngay le.");
    return { ok: true };
  }

  // === Lich lam viec ===
  private async verifyHolidayIds(businessId: string, ids: string[]) {
    if (!ids.length) return;
    const count = await prisma.holiday.count({ where: { businessId, id: { in: ids } } });
    if (count !== ids.length) throw new HttpError(400, "Ngay le chon khong hop le.");
  }

  private async presentSchedule(row: Prisma.WorkScheduleGetPayload<{
    include: { shift: true; assignments: { include: { employee: true } } };
  }>) {
    return {
      id: row.id,
      name: row.name,
      startDate: isoDate(row.startDate),
      endDate: isoDate(row.endDate),
      repeatUnit: row.repeatUnit,
      repeatCount: row.repeatCount,
      weekdays: row.weekdays,
      monthDays: row.monthDays,
      workingHolidayIds: row.workingHolidayIds,
      shiftId: row.shiftId,
      shift: presentShift(row.shift),
      status: row.status,
      employees: row.assignments.map((assignment) => ({
        id: assignment.employee.id,
        code: assignment.employee.code,
        fullName: assignment.employee.fullName,
        email: assignment.employee.email,
      })),
    };
  }

  async listSchedules(businessId: string) {
    const rows = await prisma.workSchedule.findMany({
      where: { businessId },
      orderBy: [{ startDate: "asc" }, { name: "asc" }],
      include: { shift: true, assignments: { include: { employee: true } } },
    });
    return { schedules: await Promise.all(rows.map((row) => this.presentSchedule(row))) };
  }

  async createSchedule(businessId: string, body: Record<string, unknown>) {
    const name = text(body.name, "Ten lich lam viec", 150);
    const startDate = date(body.startDate, "Ngay bat dau")!;
    const endDate = date(body.endDate, "Ngay ket thuc", false);
    if (endDate && endDate < startDate) throw new HttpError(400, "Ngay ket thuc phai sau ngay bat dau.");
    const repeatUnit = oneOf(body.repeatUnit, "Don vi lap lai", ["DAY", "WEEK"] as const);
    const repeatCount = integer(body.repeatCount, "So luong lap lai", 1, 31);
    const weekdays = numberArray(body.weekdays, "Thu trong tuan", 0, 6);
    const monthDays = numberArray(body.monthDays, "Ngay trong thang", 1, 31);
    if (repeatUnit === "WEEK" && !weekdays.length) throw new HttpError(400, "Chon it nhat mot thu trong tuan.");
    if (repeatUnit === "DAY" && !monthDays.length) throw new HttpError(400, "Chon it nhat mot ngay trong thang.");
    const workingHolidayIds = stringArray(body.workingHolidayIds, "Ngay le lam viec");
    await this.verifyHolidayIds(businessId, workingHolidayIds);
    const shiftId = id(body.shiftId, "Ca lam viec");
    const shift = await prisma.shift.findFirst({ where: { id: shiftId, businessId } });
    if (!shift) throw new HttpError(400, "Ca lam viec khong hop le.");
    const row = await prisma.workSchedule.create({
      data: {
        businessId, name, startDate, endDate, repeatUnit, repeatCount, weekdays, monthDays,
        workingHolidayIds: workingHolidayIds as unknown as Prisma.InputJsonValue,
        shiftId, status: "ACTIVE",
      },
    });
    await this.assign(businessId, row.id, body.employeeIds ?? []);
    return { schedule: await this.getSchedule(businessId, row.id) };
  }

  async updateSchedule(businessId: string, scheduleId: string, body: Record<string, unknown>) {
    id(scheduleId, "scheduleId");
    const existing = await prisma.workSchedule.findFirst({ where: { id: scheduleId, businessId } });
    if (!existing) throw new HttpError(404, "Khong tim thay lich lam viec.");
    const startDate = body.startDate === undefined ? existing.startDate : date(body.startDate, "Ngay bat dau")!;
    const endDate = body.endDate === undefined ? existing.endDate : date(body.endDate, "Ngay ket thuc", false);
    if (endDate && endDate < startDate) throw new HttpError(400, "Ngay ket thuc phai sau ngay bat dau.");
    const repeatUnit = body.repeatUnit === undefined ? existing.repeatUnit : oneOf(body.repeatUnit, "Don vi lap lai", ["DAY", "WEEK"] as const);
    const repeatCount = body.repeatCount === undefined ? existing.repeatCount : integer(body.repeatCount, "So luong lap lai", 1, 31);
    const weekdays = body.weekdays === undefined ? existing.weekdays : numberArray(body.weekdays, "Thu trong tuan", 0, 6);
    const monthDays = body.monthDays === undefined ? existing.monthDays : numberArray(body.monthDays, "Ngay trong thang", 1, 31);
    if (repeatUnit === "WEEK" && !weekdays.length) throw new HttpError(400, "Chon it nhat mot thu trong tuan.");
    if (repeatUnit === "DAY" && !monthDays.length) throw new HttpError(400, "Chon it nhat mot ngay trong thang.");
    const workingHolidayIds = body.workingHolidayIds === undefined
      ? (existing.workingHolidayIds as string[])
      : stringArray(body.workingHolidayIds, "Ngay le lam viec");
    await this.verifyHolidayIds(businessId, workingHolidayIds);
    const shiftId = body.shiftId === undefined ? existing.shiftId : id(body.shiftId, "Ca lam viec");
    const shift = await prisma.shift.findFirst({ where: { id: shiftId, businessId } });
    if (!shift) throw new HttpError(400, "Ca lam viec khong hop le.");
    await prisma.workSchedule.update({
      where: { id: scheduleId },
      data: {
        name: body.name === undefined ? existing.name : text(body.name, "Ten lich lam viec", 150),
        startDate, endDate, repeatUnit, repeatCount, weekdays, monthDays,
        workingHolidayIds: workingHolidayIds as unknown as Prisma.InputJsonValue,
        shiftId,
        status: body.status === undefined ? existing.status : oneOf(body.status, "Trang thai", ["ACTIVE", "INACTIVE"] as const),
      },
    });
    if (body.employeeIds !== undefined) await this.assign(businessId, scheduleId, body.employeeIds);
    return { schedule: await this.getSchedule(businessId, scheduleId) };
  }

  async getSchedule(businessId: string, scheduleId: string) {
    const row = await prisma.workSchedule.findFirst({
      where: { id: scheduleId, businessId },
      include: { shift: true, assignments: { include: { employee: true } } },
    });
    if (!row) throw new HttpError(404, "Khong tim thay lich lam viec.");
    return this.presentSchedule(row);
  }

  /** Gan danh sach nhan vien vao lich; danh sach gui len thay the hoan toan. */
  async assign(businessId: string, scheduleId: string, value: unknown) {
    const employeeIds = stringArray(value, "Danh sach nhan vien");
    const schedule = await prisma.workSchedule.findFirst({ where: { id: scheduleId, businessId } });
    if (!schedule) throw new HttpError(404, "Khong tim thay lich lam viec.");
    if (employeeIds.length) {
      const count = await prisma.employee.count({ where: { businessId, id: { in: employeeIds } } });
      if (count !== employeeIds.length) throw new HttpError(400, "Nhan vien duoc chon khong hop le.");
    }
    await prisma.$transaction([
      prisma.scheduleAssignment.deleteMany({ where: { businessId, scheduleId } }),
      prisma.scheduleAssignment.createMany({
        data: employeeIds.map((employeeId) => ({ businessId, scheduleId, employeeId })),
      }),
    ]);
    return { schedule: await this.getSchedule(businessId, scheduleId) };
  }

  async removeSchedule(businessId: string, scheduleId: string) {
    id(scheduleId, "scheduleId");
    const result = await prisma.workSchedule.deleteMany({ where: { id: scheduleId, businessId } });
    if (!result.count) throw new HttpError(404, "Khong tim thay lich lam viec.");
    return { ok: true };
  }
}

export const attendanceService = new AttendanceService();

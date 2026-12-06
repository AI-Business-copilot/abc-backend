import ExcelJS from "exceljs";
import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { annualKey, scheduleEndDate, type ScheduleRepeatUnit } from "./attendance-calculations";
import {
  boolean, date, id, integer, isoDate, money, numberArray, oneOf, stringArray, text, time,
} from "./hr.input";

type ImportKind = "shifts" | "holidays" | "schedules";
type ImportError = { row: number; message: string };

const normalize = (value: string) =>
  value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").trim();

/** Doc gia tri o Excel, ho tro ca date object va cell cong thuc. */
function cellText(row: ExcelJS.Row, column: number): string {
  const raw: unknown = row.getCell(column).value;
  if (raw === null || raw === undefined) return "";
  if (raw instanceof Date) return raw.toISOString().slice(0, 10);
  if (typeof raw === "number" && raw >= 0 && raw < 1) {
    const totalMinutes = Math.round(raw * 24 * 60);
    return `${String(Math.floor(totalMinutes / 60)).padStart(2, "0")}:${String(totalMinutes % 60).padStart(2, "0")}`;
  }
  if (typeof raw === "object") {
    if ("result" in raw) return String((raw as { result?: unknown }).result ?? "").trim();
    if ("text" in raw) return String((raw as { text?: unknown }).text ?? "").trim();
    if ("richText" in raw) {
      const rich = (raw as { richText?: Array<{ text?: string }> }).richText ?? [];
      return rich.map((item) => item.text ?? "").join("").trim();
    }
    return "";
  }
  return String(raw).trim();
}

function splitList(value: string): string[] {
  return value.split(/[,;|]+/).map((item) => item.trim()).filter(Boolean);
}

/** Doc trang thai/cot co-khong tu Excel theo ca chu co dau va khong dau. */
function isNegativeText(value: string): boolean {
  const text = normalize(value);
  return ["0", "false", "inactive", "unpaid"].includes(text)
    || text.includes("khong")
    || text.includes("ngung");
}

const weekdayAliases: Record<string, number> = {
  cn: 0, "chu nhat": 0, "chua nhat": 0,
  t2: 1, th2: 1, "thu 2": 1,
  t3: 2, th3: 2, "thu 3": 2,
  t4: 3, th4: 3, "thu 4": 3,
  t5: 4, th5: 4, "thu 5": 4,
  t6: 5, th6: 5, "thu 6": 5,
  t7: 6, th7: 6, "thu 7": 6,
};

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

function annualHolidayDate(month: number, day: number) {
  const value = new Date(Date.UTC(2000, month - 1, day));
  if (value.getUTCFullYear() !== 2000 || value.getUTCMonth() !== month - 1 || value.getUTCDate() !== day) {
    throw new HttpError(400, "Ngay le khong hop le.");
  }
  return value;
}

/** Nhan DD/MM hoac YYYY-MM-DD, sau do dua ve moc nam 2000 de lap lai hang nam. */
function parseHolidayDate(value: string) {
  const trimmed = value.trim();
  const short = /^(\d{1,2})[\/\-.](\d{1,2})$/.exec(trimmed);
  if (short) return annualHolidayDate(Number(short[2]), Number(short[1]));
  const full = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (full) return annualHolidayDate(Number(full[2]), Number(full[3]));
  throw new HttpError(400, "Ngay le phai co dang DD/MM hoac YYYY-MM-DD.");
}

function holidayDateFromBody(body: Record<string, unknown>) {
  if (body.month !== undefined || body.day !== undefined) {
    return annualHolidayDate(
      integer(body.month, "Thang", 1, 12),
      integer(body.day, "Ngay", 1, 31),
    );
  }
  return parseHolidayDate(String(body.date ?? ""));
}

function presentHoliday(row: { id: string; name: string; date: Date; isPaid: boolean }) {
  return {
    id: row.id,
    name: row.name,
    month: row.date.getUTCMonth() + 1,
    day: row.date.getUTCDate(),
    date: isoDate(row.date),
    isPaid: row.isPaid,
  };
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
    const rows = await prisma.holiday.findMany({ where: { businessId } });
    rows.sort((a, b) => annualKey(a.date).localeCompare(annualKey(b.date)) || a.name.localeCompare(b.name, "vi"));
    return { holidays: rows.map(presentHoliday) };
  }

  async createHoliday(businessId: string, body: Record<string, unknown>) {
    const name = text(body.name, "Ten ngay le", 150);
    const holidayDate = holidayDateFromBody(body);
    const existing = await prisma.holiday.findMany({ where: { businessId }, select: { date: true } });
    if (existing.some((row) => annualKey(row.date) === annualKey(holidayDate))) {
      throw new HttpError(409, "Ngay le nay da ton tai.");
    }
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
      repeatCycles: row.repeatCycles,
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
    const repeatUnit = oneOf(body.repeatUnit, "Don vi lap lai", ["DAY", "WEEK", "MONTH", "ONCE"] as const);
    let repeatCount = body.repeatCount === undefined || body.repeatCount === null || body.repeatCount === ""
      ? 1
      : integer(body.repeatCount, "Chu ky lap", 1, 31);
    let repeatCycles = body.repeatCycles === undefined || body.repeatCycles === null || body.repeatCycles === ""
      ? null
      : integer(body.repeatCycles, "So chu ky", 1, 5200);
    if (repeatCycles !== null && body.endDate !== undefined && body.endDate !== null && body.endDate !== "") {
      throw new HttpError(400, "Chi chon ngay ket thuc hoac so chu ky.");
    }
    let endDate = repeatCycles === null
      ? date(body.endDate, "Ngay ket thuc", false)
      : scheduleEndDate(startDate, repeatUnit, repeatCount, repeatCycles);
    let weekdays = numberArray(body.weekdays, "Thu trong tuan", 0, 6);
    let monthDays = numberArray(body.monthDays, "Ngay trong thang", 1, 31);
    if (repeatUnit === "WEEK" && !weekdays.length) throw new HttpError(400, "Chon it nhat mot thu trong tuan.");
    if ((repeatUnit === "DAY" || repeatUnit === "MONTH") && !monthDays.length) {
      throw new HttpError(400, "Chon it nhat mot ngay trong thang.");
    }
    if (repeatUnit === "ONCE") {
      repeatCount = 1;
      repeatCycles = null;
      weekdays = [];
      monthDays = [];
      endDate = startDate;
    }
    if (endDate && endDate < startDate) throw new HttpError(400, "Ngay ket thuc phai sau ngay bat dau.");
    const workingHolidayIds = stringArray(body.workingHolidayIds, "Ngay le lam viec");
    await this.verifyHolidayIds(businessId, workingHolidayIds);
    const shiftId = id(body.shiftId, "Ca lam viec");
    const shift = await prisma.shift.findFirst({ where: { id: shiftId, businessId } });
    if (!shift) throw new HttpError(400, "Ca lam viec khong hop le.");
    const row = await prisma.workSchedule.create({
      data: {
        businessId, name, startDate, endDate, repeatUnit, repeatCount, repeatCycles, weekdays, monthDays,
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
    const repeatUnit = body.repeatUnit === undefined
      ? oneOf(existing.repeatUnit, "Don vi lap lai", ["DAY", "WEEK", "MONTH", "ONCE"] as const)
      : oneOf(body.repeatUnit, "Don vi lap lai", ["DAY", "WEEK", "MONTH", "ONCE"] as const);
    let repeatCount = body.repeatCount === undefined
      ? existing.repeatCount
      : body.repeatCount === null || body.repeatCount === ""
        ? 1
        : integer(body.repeatCount, "Chu ky lap", 1, 31);
    let repeatCycles = body.repeatCycles === undefined
      ? existing.repeatCycles
      : body.repeatCycles === null || body.repeatCycles === ""
        ? null
        : integer(body.repeatCycles, "So chu ky", 1, 5200);
    if (repeatCycles !== null && body.endDate !== undefined && body.endDate !== null && body.endDate !== "") {
      throw new HttpError(400, "Chi chon ngay ket thuc hoac so chu ky.");
    }
    let endDate = repeatCycles !== null
      ? scheduleEndDate(startDate, repeatUnit, repeatCount, repeatCycles)
      : body.endDate === undefined
        ? existing.endDate
        : date(body.endDate, "Ngay ket thuc", false);
    let weekdays = body.weekdays === undefined ? existing.weekdays : numberArray(body.weekdays, "Thu trong tuan", 0, 6);
    let monthDays = body.monthDays === undefined ? existing.monthDays : numberArray(body.monthDays, "Ngay trong thang", 1, 31);
    if (repeatUnit === "WEEK" && !weekdays.length) throw new HttpError(400, "Chon it nhat mot thu trong tuan.");
    if ((repeatUnit === "DAY" || repeatUnit === "MONTH") && !monthDays.length) {
      throw new HttpError(400, "Chon it nhat mot ngay trong thang.");
    }
    if (repeatUnit === "ONCE") {
      repeatCount = 1;
      repeatCycles = null;
      weekdays = [];
      monthDays = [];
      endDate = startDate;
    }
    if (endDate && endDate < startDate) throw new HttpError(400, "Ngay ket thuc phai sau ngay bat dau.");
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
        startDate, endDate, repeatUnit, repeatCount, repeatCycles, weekdays, monthDays,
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

  // === Import Excel ===
  private async readImportSheet(file: Express.Multer.File, kind: ImportKind = "shifts") {
    const noun = { shifts: "ca lam viec", holidays: "ngay le", schedules: "lich lam viec" }[kind];
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(file.buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    } catch {
      throw new HttpError(400, "Khong doc duoc file. Hay dung mau Excel .xlsx.");
    }
    const sheet = workbook.worksheets[0];
    if (!sheet || sheet.rowCount < 2) throw new HttpError(400, `File can co tieu de o dong dau va it nhat mot ${noun}.`);
    if (sheet.rowCount > 1001) throw new HttpError(400, `Moi file toi da 1000 ${noun}.`);
    const headers = Array.from(
      { length: Math.max(sheet.columnCount, 8) },
      (_, index) => normalize(cellText(sheet.getRow(1), index + 1)),
    );
    const column = (aliases: string[]) => headers.findIndex((header) => aliases.includes(header)) + 1;
    return { sheet, column };
  }

  async importShifts(businessId: string, file: Express.Multer.File) {
    const { sheet, column } = await this.readImportSheet(file);
    const columns = {
      name: column(["ten ca", "ten", "name"]),
      start: column(["gio bat dau", "bat dau", "start", "starttime"]),
      end: column(["gio ket thuc", "ket thuc", "end", "endtime"]),
      active: column(["trang thai", "status"]),
    };
    if (!columns.name || !columns.start || !columns.end) {
      throw new HttpError(400, "Thieu cot bat buoc: Ten ca, Gio bat dau hoac Gio ket thuc.");
    }
    const existing = await prisma.shift.findMany({ where: { businessId }, select: { name: true } });
    const used = new Set(existing.map((row) => normalize(row.name)));
    const errors: ImportError[] = [];
    const accepted: Array<{
      row: number; name: string; startTime: string; endTime: string; totalHours: Prisma.Decimal; isActive: boolean;
    }> = [];

    sheet.eachRow((row, index) => {
      if (index === 1) return;
      const rawName = cellText(row, columns.name);
      const rawStart = cellText(row, columns.start);
      const rawEnd = cellText(row, columns.end);
      const rawActive = columns.active ? cellText(row, columns.active) : "";
      if (!rawName && !rawStart && !rawEnd) return;
      try {
        const name = text(rawName, "Ten ca", 100);
        const startTime = time(rawStart, "Gio bat dau");
        const endTime = time(rawEnd, "Gio ket thuc");
        const totalHours = shiftHours(startTime, endTime);
        const key = normalize(name);
        if (used.has(key)) throw new HttpError(400, "Ten ca da ton tai.");
        const isActive = !rawActive.trim() || !isNegativeText(rawActive);
        used.add(key);
        accepted.push({ row: index, name, startTime, endTime, totalHours, isActive });
      } catch (error) {
        errors.push({ row: index, message: error instanceof Error ? error.message : "Dong khong hop le." });
      }
    });
    if (!accepted.length && !errors.length) throw new HttpError(400, "File khong co ca lam viec nao.");

    const created: Prisma.ShiftGetPayload<Record<string, never>>[] = [];
    for (const entry of accepted) {
      const duplicate = await prisma.shift.findFirst({ where: { businessId, name: entry.name }, select: { id: true } });
      if (duplicate) {
        errors.push({ row: entry.row, message: `Ca "${entry.name}" da ton tai.` });
        continue;
      }
      created.push(await prisma.shift.create({
        data: {
          businessId, name: entry.name, startTime: entry.startTime, endTime: entry.endTime,
          totalHours: entry.totalHours, isActive: entry.isActive,
        },
      }));
    }
    return { created: created.length, skipped: errors.length, errors, shifts: created.map(presentShift) };
  }

  async importHolidays(businessId: string, file: Express.Multer.File) {
    const { sheet, column } = await this.readImportSheet(file);
    const columns = {
      name: column(["ten ngay le", "ten", "name"]),
      date: column(["ngay", "ngay le", "ngay (dd/mm)", "date"]),
      paid: column(["tinh luong", "co luong", "paid", "ispaid"]),
    };
    if (!columns.name || !columns.date) throw new HttpError(400, "Thieu cot bat buoc: Ten ngay le hoac Ngay.");
    const existing = await prisma.holiday.findMany({ where: { businessId }, select: { date: true } });
    const used = new Set(existing.map((row) => annualKey(row.date)));
    const errors: ImportError[] = [];
    const accepted: Array<{ row: number; name: string; date: Date; isPaid: boolean }> = [];

    sheet.eachRow((row, index) => {
      if (index === 1) return;
      const rawName = cellText(row, columns.name);
      const rawDate = cellText(row, columns.date);
      const rawPaid = columns.paid ? cellText(row, columns.paid) : "";
      if (!rawName && !rawDate) return;
      try {
        const name = text(rawName, "Ten ngay le", 150);
        const holidayDate = parseHolidayDate(rawDate);
        const key = annualKey(holidayDate);
        if (used.has(key)) throw new HttpError(400, "Ngay le nay da ton tai.");
        const isPaid = !rawPaid.trim() || !isNegativeText(rawPaid);
        used.add(key);
        accepted.push({ row: index, name, date: holidayDate, isPaid });
      } catch (error) {
        errors.push({ row: index, message: error instanceof Error ? error.message : "Dong khong hop le." });
      }
    });
    if (!accepted.length && !errors.length) throw new HttpError(400, "File khong co ngay le nao.");

    const created: Array<{ id: string; name: string; date: Date; isPaid: boolean }> = [];
    for (const entry of accepted) {
      try {
        created.push(await prisma.holiday.create({
          data: { businessId, name: entry.name, date: entry.date, isPaid: entry.isPaid },
        }));
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          errors.push({ row: entry.row, message: "Ngay le nay da ton tai." });
          continue;
        }
        throw error;
      }
    }
    return { created: created.length, skipped: errors.length, errors, holidays: created.map(presentHoliday) };
  }

  async importSchedules(businessId: string, file: Express.Multer.File) {
    const { sheet, column } = await this.readImportSheet(file);
    const columns = {
      name: column(["ten lich", "ten lich lam viec", "ten", "name"]),
      start: column(["ngay bat dau", "bat dau", "start", "startdate"]),
      end: column(["ngay ket thuc", "ket thuc", "end", "enddate"]),
      unit: column(["lap theo", "don vi lap", "repeat", "repeatunit"]),
      count: column(["so lan lap", "lan lap", "count", "repeatcount"]),
      cycles: column(["so chu ky", "so ky lap", "repeatcycles"]),
      weekdays: column(["thu", "thu trong tuan", "weekdays"]),
      monthDays: column(["ngay trong thang", "monthdays"]),
      shift: column(["ca lam viec", "ca", "shift"]),
      holidays: column(["ngay le lam viec", "working holidays"]),
      status: column(["trang thai", "status"]),
    };
    if (!columns.name || !columns.start || !columns.shift) {
      throw new HttpError(400, "Thieu cot bat buoc: Ten lich, Ngay bat dau hoac Ca lam viec.");
    }
    const [shifts, holidays, existing] = await Promise.all([
      prisma.shift.findMany({ where: { businessId }, select: { id: true, name: true } }),
      prisma.holiday.findMany({ where: { businessId }, select: { id: true, name: true } }),
      prisma.workSchedule.findMany({ where: { businessId }, select: { name: true } }),
    ]);
    const shiftIds = new Map(shifts.map((row) => [normalize(row.name), row.id]));
    const holidayIds = new Map(holidays.map((row) => [normalize(row.name), row.id]));
    const used = new Set(existing.map((row) => normalize(row.name)));
    const errors: ImportError[] = [];
    const accepted: Array<{ row: number; payload: Record<string, unknown> }> = [];

    sheet.eachRow((row, index) => {
      if (index === 1) return;
      const rawName = cellText(row, columns.name);
      const rawStart = cellText(row, columns.start);
      const rawShift = cellText(row, columns.shift);
      if (!rawName && !rawStart && !rawShift) return;
      try {
        const name = text(rawName, "Ten lich lam viec", 150);
        const key = normalize(name);
        if (used.has(key)) throw new HttpError(400, "Ten lich lam viec da ton tai.");
        const startDate = date(rawStart, "Ngay bat dau")!;
        const endDate = columns.end ? date(cellText(row, columns.end), "Ngay ket thuc", false) : null;
        if (endDate && endDate < startDate) throw new HttpError(400, "Ngay ket thuc phai sau ngay bat dau.");
        const unitText = columns.unit ? normalize(cellText(row, columns.unit)) : "";
        const repeatUnit: ScheduleRepeatUnit = !unitText || unitText.includes("tuan") || unitText.includes("week")
          ? "WEEK"
          : unitText.includes("khong") || unitText.includes("mot lan") || unitText.includes("once")
            ? "ONCE"
            : unitText.includes("thang") || unitText.includes("month") || unitText.includes("ngay") || unitText.includes("day")
              ? "MONTH"
              : oneOf(cellText(row, columns.unit).toUpperCase(), "Don vi lap lai", ["DAY", "WEEK", "MONTH", "ONCE"] as const);
        const repeatCount = integer(columns.count ? cellText(row, columns.count) || 1 : 1, "Chu ky lap", 1, 31);
        const repeatCycles = columns.cycles && cellText(row, columns.cycles)
          ? integer(cellText(row, columns.cycles), "So chu ky", 1, 5200)
          : null;
        const weekdays = numberArray(
          (columns.weekdays ? splitList(cellText(row, columns.weekdays)) : [])
            .map((item) => weekdayAliases[normalize(item)])
            .filter((item): item is number => item !== undefined),
          "Thu trong tuan", 0, 6,
        );
        const monthDays = numberArray(
          (columns.monthDays ? cellText(row, columns.monthDays).split(/[^\d]+/) : [])
            .map((item) => Number(item))
            .filter((item) => Number.isFinite(item)),
          "Ngay trong thang", 1, 31,
        );
        if (repeatUnit === "WEEK" && !weekdays.length) throw new HttpError(400, "Chon it nhat mot thu trong tuan.");
        if ((repeatUnit === "DAY" || repeatUnit === "MONTH") && !monthDays.length) {
          throw new HttpError(400, "Chon it nhat mot ngay trong thang.");
        }
        const shiftId = shiftIds.get(normalize(rawShift));
        if (!shiftId) throw new HttpError(400, `Khong tim thay ca lam viec "${rawShift}". Hay import ca truoc.`);
        const workingHolidayIds = (columns.holidays ? splitList(cellText(row, columns.holidays)) : []).map((item) => {
          const found = holidayIds.get(normalize(item));
          if (!found) throw new HttpError(400, `Khong tim thay ngay le "${item}".`);
          return found;
        });
        const statusText = columns.status ? cellText(row, columns.status) : "";
        const status = statusText.trim() && isNegativeText(statusText) ? "INACTIVE" : "ACTIVE";
        used.add(key);
        accepted.push({
          row: index,
          payload: {
            name, startDate: startDate.toISOString().slice(0, 10),
            endDate: endDate ? endDate.toISOString().slice(0, 10) : null,
            repeatUnit, repeatCount, repeatCycles, weekdays, monthDays,
            workingHolidayIds: [...new Set(workingHolidayIds)], shiftId, status,
          },
        });
      } catch (error) {
        errors.push({ row: index, message: error instanceof Error ? error.message : "Dong khong hop le." });
      }
    });
    if (!accepted.length && !errors.length) throw new HttpError(400, "File khong co lich lam viec nao.");

    const created: Array<Awaited<ReturnType<AttendanceService["getSchedule"]>>> = [];
    for (const entry of accepted) {
      try {
        const result = await this.createSchedule(businessId, entry.payload);
        created.push(result.schedule);
      } catch (error) {
        errors.push({ row: entry.row, message: error instanceof Error ? error.message : "Dong khong hop le." });
      }
    }
    return { created: created.length, skipped: errors.length, errors, schedules: created };
  }

  async importTemplate(kind: ImportKind) {
    const workbook = new ExcelJS.Workbook();
    const titles: Record<ImportKind, string> = {
      shifts: "Ca lam viec", holidays: "Ngay le", schedules: "Lich lam viec",
    };
    const sheet = workbook.addWorksheet(titles[kind]);
    if (kind === "shifts") {
      sheet.addRow(["Ten ca", "Gio bat dau", "Gio ket thuc", "Trang thai"]);
      sheet.addRow(["Ca sang", "08:00", "17:00", "Dang su dung"]);
      sheet.columns = [{ width: 24 }, { width: 16 }, { width: 16 }, { width: 18 }];
    } else if (kind === "holidays") {
      sheet.addRow(["Ten ngay le", "Ngay (DD/MM)", "Tinh luong"]);
      sheet.addRow(["Ngay quoc te lao dong", "01/05", "Co"]);
      sheet.columns = [{ width: 32 }, { width: 16 }, { width: 16 }];
    } else {
      sheet.addRow(["Ten lich", "Ngay bat dau", "Ngay ket thuc", "Lap theo", "So ky lap", "Thu", "Ngay trong thang", "Ca lam viec", "Ngay le lam viec", "Trang thai"]);
      sheet.addRow(["Lich ca sang", "2026-05-01", "", "Tuan", "", "T2, T3, T4, T5, T6", "", "Ca sang", "", "Dang ap dung"]);
      sheet.columns = [
        { width: 24 }, { width: 16 }, { width: 16 }, { width: 14 }, { width: 14 },
        { width: 24 }, { width: 20 }, { width: 20 }, { width: 28 }, { width: 18 },
      ];
    }
    sheet.getRow(1).font = { bold: true };
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }
}

export const attendanceService = new AttendanceService();

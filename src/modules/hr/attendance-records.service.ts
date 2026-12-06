import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import {
  createSignedUrls,
  deleteObjects,
  STORAGE_LIMITS,
  uploadObject,
} from "../../shared/infrastructure/storage/supabase-storage";
import { date, id, isoDate } from "./hr.input";
import {
  annualKey,
  attendanceMinutes,
  earlyLeaveMinutes,
  lateMinutes,
  localShiftTimes,
  scheduleOccursOnDate,
  shiftsOverlap,
} from "./attendance-calculations";

const TIMEZONE = "Asia/Ho_Chi_Minh";
const DEFAULT_SETTINGS = {
  checkInOpensBeforeMinutes: 120,
  checkInClosesAfterMinutes: 180,
  checkOutOpensBeforeMinutes: 240,
  checkOutClosesAfterMinutes: 480,
};
const MAX_RANGE_DAYS = 31;

type Settings = typeof DEFAULT_SETTINGS;
type Schedule = Prisma.WorkScheduleGetPayload<{
  include: { shift: true; assignments: { include: { employee: true } } };
}>;
type RecordRow = Prisma.AttendanceRecordGetPayload<Record<string, never>>;
type ManagerRecordRow = Prisma.AttendanceRecordGetPayload<{
  include: { employee: { select: { id: true; code: true; fullName: true } } };
}>;

function vietnamToday() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function range(query: Record<string, unknown>) {
  const today = vietnamToday();
  const from = date(query.from ?? today, "Từ ngày")!;
  const to = date(query.to ?? today, "Đến ngày")!;
  const days = Math.round((to.getTime() - from.getTime()) / 86_400_000);
  if (days < 0 || days >= MAX_RANGE_DAYS) {
    throw new HttpError(400, `Khoảng ngày phải từ 1 đến ${MAX_RANGE_DAYS} ngày.`);
  }
  return { from, to };
}

function addDays(value: Date, count: number) {
  const result = new Date(value.getTime());
  result.setUTCDate(result.getUTCDate() + count);
  return result;
}

function minutesFromNow(value: Date, minutes: number) {
  return new Date(value.getTime() + minutes * 60_000);
}

function statusOf(record: RecordRow | undefined, now: Date, checkInClosesAt: Date) {
  if (record?.checkOutAt) return "COMPLETE";
  if (record) return "IN_PROGRESS";
  return now > checkInClosesAt ? "ABSENT" : "SCHEDULED";
}

function photoUrl(path: string | null, urls: Map<string, string>) {
  return path ? urls.get(path) ?? null : null;
}

function presentOccurrence(
  employee: { id: string; code: string; fullName: string },
  workDate: Date,
  schedule: Schedule | null,
  record: RecordRow | undefined,
  settings: Settings,
  now: Date,
  urls: Map<string, string>,
  overlapBlocked = false,
) {
  const shiftName = record?.shiftName ?? schedule?.shift.name ?? "Ca đã lưu";
  const times = record
    ? { start: record.scheduledStartAt, end: record.scheduledEndAt }
    : localShiftTimes(workDate, schedule!.shift.startTime, schedule!.shift.endTime);
  const checkInClosesAt = minutesFromNow(times.start, settings.checkInClosesAfterMinutes);
  const checkOutOpensAt = minutesFromNow(times.end, -settings.checkOutOpensBeforeMinutes);
  const checkOutClosesAt = minutesFromNow(times.end, settings.checkOutClosesAfterMinutes);
  const timing = {
    scheduledStartAt: times.start,
    scheduledEndAt: times.end,
    checkInAt: record?.checkInAt ?? times.start,
    checkOutAt: record?.checkOutAt ?? null,
  };
  const checkInOpensAt = minutesFromNow(times.start, -settings.checkInOpensBeforeMinutes);
  return {
    id: record?.id ?? null,
    employee,
    scheduleId: record?.scheduleId ?? schedule?.id ?? null,
    workDate: isoDate(workDate),
    shiftName,
    scheduledStartAt: times.start.toISOString(),
    scheduledEndAt: times.end.toISOString(),
    plannedMinutes: record?.plannedMinutes ?? Math.floor((times.end.getTime() - times.start.getTime()) / 60_000),
    status: statusOf(record, now, checkInClosesAt),
    checkInAt: record?.checkInAt.toISOString() ?? null,
    checkOutAt: record?.checkOutAt?.toISOString() ?? null,
    actualMinutes: record ? attendanceMinutes(timing, now) : 0,
    lateMinutes: record ? lateMinutes(timing) : 0,
    earlyLeaveMinutes: record ? earlyLeaveMinutes(timing) : 0,
    canCheckIn: !record && !overlapBlocked && now >= checkInOpensAt && now <= checkInClosesAt,
    canCheckOut: Boolean(record && !record.checkOutAt && now >= checkOutOpensAt && now <= checkOutClosesAt),
    overlapBlocked,
    checkInPhotoUrl: photoUrl(record?.checkInImagePath ?? null, urls),
    checkOutPhotoUrl: photoUrl(record?.checkOutImagePath ?? null, urls),
  };
}

function scheduleTimes(schedule: Schedule, workDate: Date) {
  return localShiftTimes(workDate, schedule.shift.startTime, schedule.shift.endTime);
}

function isEarlierSchedule(first: Schedule, second: Schedule, workDate: Date) {
  const firstTimes = scheduleTimes(first, workDate);
  const secondTimes = scheduleTimes(second, workDate);
  return firstTimes.start < secondTimes.start
    || (firstTimes.start.getTime() === secondTimes.start.getTime() && first.id < second.id);
}

async function loadSettings(businessId: string): Promise<Settings> {
  const settings = await prisma.attendanceSettings.findUnique({ where: { businessId } });
  return settings ? {
    checkInOpensBeforeMinutes: settings.checkInOpensBeforeMinutes,
    checkInClosesAfterMinutes: settings.checkInClosesAfterMinutes,
    checkOutOpensBeforeMinutes: settings.checkOutOpensBeforeMinutes,
    checkOutClosesAfterMinutes: settings.checkOutClosesAfterMinutes,
  } : DEFAULT_SETTINGS;
}

async function getEmployee(businessId: string, userId: string) {
  const employee = await prisma.employee.findFirst({
    where: { businessId, userId, status: "ACTIVE" },
    select: { id: true, code: true, fullName: true },
  });
  if (!employee) {
    throw new HttpError(404, "Tài khoản chưa được liên kết với hồ sơ nhân viên đang làm việc. Hãy nhờ chủ doanh nghiệp đồng bộ nhân viên.");
  }
  return employee;
}

async function getScheduleOccurrence(
  businessId: string,
  employeeId: string,
  scheduleId: string,
  workDate: Date,
) {
  const schedule = await prisma.workSchedule.findFirst({
    where: {
      id: scheduleId,
      businessId,
      status: "ACTIVE",
      assignments: { some: { businessId, employeeId } },
    },
    include: { shift: true, assignments: { include: { employee: true } } },
  });
  if (!schedule) throw new HttpError(404, "Không tìm thấy ca được phân cho tài khoản này.");
  const holidays = await prisma.holiday.findMany({
    where: { businessId },
    select: { id: true, date: true },
  });
  const holiday = holidays.find((row) => annualKey(row.date) === annualKey(workDate));
  if (!scheduleOccursOnDate(schedule, workDate, holiday?.id)) {
    throw new HttpError(400, "Ngày này không nằm trong lịch làm việc đã được phân.");
  }
  return schedule;
}

function verifyPhoto(file: Express.Multer.File | undefined): asserts file is Express.Multer.File {
  if (!file) throw new HttpError(400, "Cần chụp ảnh bằng camera để chấm công.");
  if (!STORAGE_LIMITS.allowedMimeTypes.includes(file.mimetype)) {
    throw new HttpError(400, "Ảnh chấm công phải là JPEG, PNG hoặc WebP.");
  }
  if (file.size > STORAGE_LIMITS.maxBytes) {
    throw new HttpError(400, "Ảnh chấm công không được vượt quá 5 MB.");
  }
  const bytes = file.buffer;
  const validSignature = file.mimetype === "image/jpeg"
    ? bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    : file.mimetype === "image/png"
      ? bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      : bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (!validSignature) throw new HttpError(400, "Nội dung ảnh không khớp với định dạng tệp.");
}

function attendancePhotoPath(businessId: string, employeeId: string, workDate: Date, kind: string, file: Express.Multer.File) {
  const extension = file.mimetype === "image/png" ? "png" : file.mimetype === "image/webp" ? "webp" : "jpg";
  return `attendance/${businessId}/${employeeId}/${isoDate(workDate)}/${kind}-${randomUUID()}.${extension}`;
}

function assertWithinWindow(now: Date, start: Date, end: Date, action: string) {
  if (now < start || now > end) {
    throw new HttpError(400, `Chưa đến hoặc đã quá khung giờ ${action} cho ca này.`);
  }
}

export class AttendanceRecordsService {
  async getSettings(businessId: string) {
    return { settings: await loadSettings(businessId) };
  }

  async saveSettings(businessId: string, body: Record<string, unknown>) {
    const minutes = (value: unknown, key: keyof Settings) => {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1440) {
        throw new HttpError(400, `${key} phải là số nguyên từ 0 đến 1.440 phút.`);
      }
      return parsed;
    };
    const data = {
      checkInOpensBeforeMinutes: minutes(body.checkInOpensBeforeMinutes, "checkInOpensBeforeMinutes"),
      checkInClosesAfterMinutes: minutes(body.checkInClosesAfterMinutes, "checkInClosesAfterMinutes"),
      checkOutOpensBeforeMinutes: minutes(body.checkOutOpensBeforeMinutes, "checkOutOpensBeforeMinutes"),
      checkOutClosesAfterMinutes: minutes(body.checkOutClosesAfterMinutes, "checkOutClosesAfterMinutes"),
    };
    const settings = await prisma.attendanceSettings.upsert({
      where: { businessId },
      create: { businessId, ...data },
      update: data,
    });
    return { settings: data, updatedAt: settings.updatedAt.toISOString() };
  }

  async myOccurrences(businessId: string, userId: string, query: Record<string, unknown>) {
    const employee = await getEmployee(businessId, userId);
    const { from, to } = range(query);
    const [settings, schedules, holidays, records] = await Promise.all([
      loadSettings(businessId),
      prisma.workSchedule.findMany({
        where: {
          businessId,
          status: "ACTIVE",
          startDate: { lte: to },
          OR: [{ endDate: null }, { endDate: { gte: from } }],
          assignments: { some: { businessId, employeeId: employee.id } },
        },
        include: { shift: true, assignments: { include: { employee: true } } },
      }),
      prisma.holiday.findMany({ where: { businessId }, select: { id: true, date: true } }),
      prisma.attendanceRecord.findMany({
        where: { businessId, employeeId: employee.id, workDate: { gte: from, lte: to } },
      }),
    ]);
    const recordMap = new Map(records.filter((row) => row.scheduleId).map((row) => [`${row.scheduleId}:${isoDate(row.workDate)}`, row]));
    const holidayByDate = new Map(holidays.map((holiday) => [annualKey(holiday.date), holiday.id]));
    const occurrences: Array<{
      workDate: Date;
      schedule: Schedule | null;
      record: RecordRow | undefined;
    }> = [];
    for (const schedule of schedules) {
      const start = schedule.startDate > from ? schedule.startDate : from;
      const end = schedule.endDate && schedule.endDate < to ? schedule.endDate : to;
      for (let cursor = new Date(start); cursor <= end; cursor = addDays(cursor, 1)) {
        const holidayId = holidayByDate.get(annualKey(cursor));
        if (!scheduleOccursOnDate(schedule, cursor, holidayId)) continue;
        const key = `${schedule.id}:${isoDate(cursor)}`;
        occurrences.push({ workDate: cursor, schedule, record: recordMap.get(key) });
      }
    }
    const occurrenceKeys = new Set(occurrences.map(({ schedule, workDate }) => `${schedule?.id}:${isoDate(workDate)}`));
    for (const record of records) {
      const key = `${record.scheduleId}:${isoDate(record.workDate)}`;
      if (!occurrenceKeys.has(key)) occurrences.push({ workDate: record.workDate, schedule: null, record });
    }
    // Cung mot ngay co nhieu lich trung gio: chi ca bat dau som nhat duoc cham cong.
    const blocked = new Set<(typeof occurrences)[number]>();
    for (let index = 0; index < occurrences.length; index += 1) {
      const first = occurrences[index];
      if (!first.schedule) continue;
      for (let otherIndex = index + 1; otherIndex < occurrences.length; otherIndex += 1) {
        const second = occurrences[otherIndex];
        if (!second.schedule || isoDate(first.workDate) !== isoDate(second.workDate)) continue;
        if (!shiftsOverlap(
          scheduleTimes(first.schedule, first.workDate),
          scheduleTimes(second.schedule, second.workDate),
        )) continue;
        if (first.record && !second.record) {
          blocked.add(second);
        } else if (second.record && !first.record) {
          blocked.add(first);
        } else if (!first.record && !second.record) {
          blocked.add(isEarlierSchedule(first.schedule, second.schedule, first.workDate) ? second : first);
        }
      }
    }
    const urls = await createSignedUrls(records.flatMap((row) => [row.checkInImagePath, row.checkOutImagePath].filter((path): path is string => Boolean(path))));
    const now = new Date();
    return {
      employee,
      period: { from: isoDate(from), to: isoDate(to) },
      occurrences: occurrences
        .sort((a, b) => a.workDate.getTime() - b.workDate.getTime()
          || (a.schedule?.shift.startTime ?? "").localeCompare(b.schedule?.shift.startTime ?? ""))
        .map((item) => presentOccurrence(
          employee,
          item.workDate,
          item.schedule,
          item.record,
          settings,
          now,
          urls,
          blocked.has(item),
        )),
    };
  }

  async checkIn(businessId: string, userId: string, body: Record<string, unknown>, file: Express.Multer.File | undefined) {
    verifyPhoto(file);
    const employee = await getEmployee(businessId, userId);
    const scheduleId = id(body.scheduleId, "Lịch làm việc");
    const workDate = date(body.workDate, "Ngày làm việc")!;
    const [schedule, settings] = await Promise.all([
      getScheduleOccurrence(businessId, employee.id, scheduleId, workDate),
      loadSettings(businessId),
    ]);
    const { start, end } = localShiftTimes(workDate, schedule.shift.startTime, schedule.shift.endTime);
    const holidays = await prisma.holiday.findMany({ where: { businessId }, select: { id: true, date: true } });
    const holidayId = holidays.find((row) => annualKey(row.date) === annualKey(workDate))?.id;
    const otherSchedules = await prisma.workSchedule.findMany({
      where: {
        businessId,
        id: { not: schedule.id },
        status: "ACTIVE",
        startDate: { lte: workDate },
        OR: [{ endDate: null }, { endDate: { gte: workDate } }],
        assignments: { some: { businessId, employeeId: employee.id } },
      },
      include: { shift: true, assignments: { include: { employee: true } } },
    });
    const overlapping = otherSchedules.filter((row) =>
      scheduleOccursOnDate(row, workDate, holidayId)
      && shiftsOverlap(
        { start, end },
        localShiftTimes(workDate, row.shift.startTime, row.shift.endTime),
      ),
    );
    const earlier = overlapping.find((row) => isEarlierSchedule(row, schedule, workDate));
    if (earlier) {
      throw new HttpError(
        409,
        `Ca này trùng khung giờ với ca "${earlier.shift.name}" (${earlier.shift.startTime}–${earlier.shift.endTime}). Chỉ một ca trong nhóm trùng khung giờ được chấm công.`,
      );
    }
    const existingOverlap = overlapping.length
      ? await prisma.attendanceRecord.findFirst({
        where: { businessId, employeeId: employee.id, workDate, scheduleId: { in: overlapping.map((row) => row.id) } },
        select: { id: true },
      })
      : null;
    if (existingOverlap) {
      throw new HttpError(409, "Bạn đã chấm công một ca trùng khung giờ trong ngày.");
    }
    const now = new Date();
    assertWithinWindow(
      now,
      minutesFromNow(start, -settings.checkInOpensBeforeMinutes),
      minutesFromNow(start, settings.checkInClosesAfterMinutes),
      "vào ca",
    );

    const path = attendancePhotoPath(businessId, employee.id, workDate, "check-in", file);
    await uploadObject(path, file.buffer, file.mimetype);
    try {
      const record = await prisma.attendanceRecord.create({
        data: {
          businessId,
          employeeId: employee.id,
          scheduleId: schedule.id,
          workDate,
          shiftName: schedule.shift.name,
          scheduledStartAt: start,
          scheduledEndAt: end,
          plannedMinutes: Math.floor((end.getTime() - start.getTime()) / 60_000),
          checkInAt: now,
          checkInImagePath: path,
        },
      });
      return { record: { id: record.id, checkInAt: record.checkInAt.toISOString() } };
    } catch (error) {
      await deleteObjects([path]);
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new HttpError(409, "Bạn đã chấm công vào ca này rồi.");
      }
      throw error;
    }
  }

  async checkOut(businessId: string, userId: string, recordId: string, file: Express.Multer.File | undefined) {
    verifyPhoto(file);
    const employee = await getEmployee(businessId, userId);
    id(recordId, "Mã chấm công");
    const record = await prisma.attendanceRecord.findFirst({
      where: { id: recordId, businessId, employeeId: employee.id },
    });
    if (!record) throw new HttpError(404, "Không tìm thấy lượt chấm công.");
    if (record.checkOutAt) throw new HttpError(409, "Ca này đã được chấm công ra.");
    const settings = await loadSettings(businessId);
    const now = new Date();
    assertWithinWindow(
      now,
      minutesFromNow(record.scheduledEndAt, -settings.checkOutOpensBeforeMinutes),
      minutesFromNow(record.scheduledEndAt, settings.checkOutClosesAfterMinutes),
      "ra ca",
    );

    const path = attendancePhotoPath(businessId, employee.id, record.workDate, "check-out", file);
    await uploadObject(path, file.buffer, file.mimetype);
    try {
      const result = await prisma.attendanceRecord.updateMany({
        where: { id: record.id, businessId, employeeId: employee.id, checkOutAt: null },
        data: { checkOutAt: now, checkOutImagePath: path },
      });
      if (!result.count) {
        await deleteObjects([path]);
        throw new HttpError(409, "Ca này đã được chấm công ra.");
      }
      return { record: { id: record.id, checkOutAt: now.toISOString() } };
    } catch (error) {
      if (!(error instanceof HttpError)) await deleteObjects([path]);
      throw error;
    }
  }

  async listBusinessOccurrences(businessId: string, query: Record<string, unknown>) {
    const { from, to } = range(query);
    const employeeId = query.employeeId === undefined || query.employeeId === "" ? undefined : id(query.employeeId, "Nhân viên");
    const [settings, schedules, holidays, records] = await Promise.all([
      loadSettings(businessId),
      prisma.workSchedule.findMany({
        where: {
          businessId,
          status: "ACTIVE",
          startDate: { lte: to },
          OR: [{ endDate: null }, { endDate: { gte: from } }],
          assignments: {
            some: { businessId, ...(employeeId ? { employeeId } : {}), employee: { status: "ACTIVE" } },
          },
        },
        include: { shift: true, assignments: { include: { employee: true } } },
      }),
      prisma.holiday.findMany({ where: { businessId }, select: { id: true, date: true } }),
      prisma.attendanceRecord.findMany({
        where: { businessId, workDate: { gte: from, lte: to }, ...(employeeId ? { employeeId } : {}) },
        include: { employee: { select: { id: true, code: true, fullName: true } } },
      }),
    ]);
    const recordMap = new Map<string, ManagerRecordRow>(
      records.filter((row) => row.scheduleId).map((row) => [`${row.employeeId}:${row.scheduleId}:${isoDate(row.workDate)}`, row]),
    );
    const holidayByDate = new Map(holidays.map((holiday) => [annualKey(holiday.date), holiday.id]));
    const rows: Array<{ employee: { id: string; code: string; fullName: string }; workDate: Date; schedule: Schedule | null; record: RecordRow | undefined }> = [];
    const keys = new Set<string>();
    for (const schedule of schedules) {
      const start = schedule.startDate > from ? schedule.startDate : from;
      const end = schedule.endDate && schedule.endDate < to ? schedule.endDate : to;
      for (let cursor = new Date(start); cursor <= end; cursor = addDays(cursor, 1)) {
        const holidayId = holidayByDate.get(annualKey(cursor));
        if (!scheduleOccursOnDate(schedule, cursor, holidayId)) continue;
        for (const assignment of schedule.assignments) {
          if (employeeId && assignment.employeeId !== employeeId) continue;
          if (assignment.employee.status !== "ACTIVE") continue;
          const employee = {
            id: assignment.employee.id,
            code: assignment.employee.code,
            fullName: assignment.employee.fullName,
          };
          const key = `${employee.id}:${schedule.id}:${isoDate(cursor)}`;
          keys.add(key);
          rows.push({ employee, workDate: cursor, schedule, record: recordMap.get(key) });
        }
      }
    }
    for (const record of records) {
      const key = `${record.employeeId}:${record.scheduleId}:${isoDate(record.workDate)}`;
      if (!keys.has(key)) {
        rows.push({
          employee: record.employee,
          workDate: record.workDate,
          schedule: null,
          record,
        });
      }
    }
    const urls = await createSignedUrls(records.flatMap((row) => [row.checkInImagePath, row.checkOutImagePath].filter((path): path is string => Boolean(path))));
    const now = new Date();
    return {
      period: { from: isoDate(from), to: isoDate(to) },
      occurrences: rows
        .sort((a, b) => a.workDate.getTime() - b.workDate.getTime()
          || a.employee.fullName.localeCompare(b.employee.fullName, "vi")
          || (a.schedule?.shift.startTime ?? "").localeCompare(b.schedule?.shift.startTime ?? ""))
        .map(({ employee, workDate, schedule, record }) => presentOccurrence(employee, workDate, schedule, record, settings, now, urls)),
    };
  }
}

export const attendanceRecordsService = new AttendanceRecordsService();

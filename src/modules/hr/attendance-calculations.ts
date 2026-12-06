import { Prisma } from "@prisma/client";

const DAY_MS = 86_400_000;

export type ScheduleRepeatUnit = "DAY" | "WEEK" | "MONTH" | "ONCE";

export interface ScheduleOccurrenceSource {
  startDate: Date;
  endDate: Date | null;
  repeatUnit: string;
  repeatCount: number;
  repeatCycles?: number | null;
  weekdays: number[];
  monthDays: number[];
  workingHolidayIds: unknown;
  status: string;
}

export interface AttendanceTiming {
  scheduledStartAt: Date;
  scheduledEndAt: Date;
  checkInAt: Date;
  checkOutAt: Date | null;
}

function dayKey(value: Date) {
  return value.toISOString().slice(0, 10);
}

function utcDay(value: Date) {
  return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
}

export function scheduleOccursOnDate(
  schedule: ScheduleOccurrenceSource,
  workDate: Date,
  holidayId?: string,
) {
  if (schedule.status !== "ACTIVE") return false;
  const dateOnly = new Date(utcDay(workDate));
  if (dateOnly < schedule.startDate || (schedule.endDate && dateOnly > schedule.endDate)) return false;
  if (!["DAY", "WEEK", "MONTH", "ONCE"].includes(schedule.repeatUnit)) return false;
  if (holidayId && !stringIds(schedule.workingHolidayIds).includes(holidayId)) return false;

  if (schedule.repeatUnit === "ONCE") {
    return utcDay(dateOnly) === utcDay(schedule.startDate);
  }

  if (schedule.repeatUnit === "MONTH") {
    const monthOffset = (dateOnly.getUTCFullYear() - schedule.startDate.getUTCFullYear()) * 12
      + dateOnly.getUTCMonth() - schedule.startDate.getUTCMonth();
    if (monthOffset < 0 || monthOffset % schedule.repeatCount !== 0) return false;
    return schedule.monthDays.includes(dateOnly.getUTCDate());
  }

  // DAY la kieu lap cu (moi N ngay), giu lai de doc du lieu da tao truoc day.
  const dayOffset = Math.round((utcDay(dateOnly) - utcDay(schedule.startDate)) / DAY_MS);
  if (schedule.repeatUnit === "WEEK") {
    if (Math.floor(dayOffset / 7) % schedule.repeatCount !== 0) return false;
    return schedule.weekdays.includes(dateOnly.getUTCDay());
  }
  if (dayOffset % schedule.repeatCount !== 0) return false;
  return schedule.monthDays.includes(dateOnly.getUTCDate());
}

export function scheduleEndDate(
  startDate: Date,
  repeatUnit: ScheduleRepeatUnit,
  repeatCount: number,
  repeatCycles: number,
) {
  if (repeatUnit === "ONCE") return new Date(utcDay(startDate));
  if (repeatUnit === "MONTH") {
    return new Date(Date.UTC(
      startDate.getUTCFullYear(),
      startDate.getUTCMonth() + (repeatCycles - 1) * repeatCount + 1,
      0,
    ));
  }
  const endOffsetDays = repeatUnit === "WEEK"
    ? ((repeatCycles - 1) * repeatCount + 1) * 7 - 1
    : (repeatCycles - 1) * repeatCount;
  return new Date(Date.UTC(
    startDate.getUTCFullYear(),
    startDate.getUTCMonth(),
    startDate.getUTCDate() + endOffsetDays,
  ));
}

/** Khoa ngay/thang de so sanh ngay le lap lai hang nam, khong phu thuoc nam luu. */
export function annualKey(value: Date) {
  return `${String(value.getUTCMonth() + 1).padStart(2, "0")}-${String(value.getUTCDate()).padStart(2, "0")}`;
}

export function shiftsOverlap(
  first: { start: Date; end: Date },
  second: { start: Date; end: Date },
) {
  return first.start < second.end && second.start < first.end;
}

export function localShiftTimes(workDate: Date, startTime: string, endTime: string) {
  const key = dayKey(workDate);
  const start = new Date(`${key}T${startTime}:00+07:00`);
  const end = new Date(`${key}T${endTime}:00+07:00`);
  if (end <= start) end.setUTCDate(end.getUTCDate() + 1);
  return { start, end };
}

export function shiftHours(startTime: string, endTime: string) {
  const [startHour, startMinute] = startTime.split(":").map(Number);
  const [endHour, endMinute] = endTime.split(":").map(Number);
  let durationMinutes = endHour * 60 + endMinute - (startHour * 60 + startMinute);
  if (durationMinutes <= 0) durationMinutes += 24 * 60;
  return new Prisma.Decimal(durationMinutes).dividedBy(60).toDecimalPlaces(2);
}

export function attendanceMinutes(timing: AttendanceTiming, now = new Date()) {
  const end = timing.checkOutAt ?? now;
  return Math.max(0, Math.floor((end.getTime() - timing.checkInAt.getTime()) / 60_000));
}

export function lateMinutes(timing: AttendanceTiming) {
  return Math.max(0, Math.ceil((timing.checkInAt.getTime() - timing.scheduledStartAt.getTime()) / 60_000));
}

export function earlyLeaveMinutes(timing: AttendanceTiming) {
  if (!timing.checkOutAt) return 0;
  return Math.max(0, Math.ceil((timing.scheduledEndAt.getTime() - timing.checkOutAt.getTime()) / 60_000));
}

export function summarizeAttendance(records: AttendanceTiming[]) {
  const completed = records.filter((record) => record.checkOutAt !== null);
  return {
    workedDays: completed.length,
    workedMinutes: completed.reduce((total, record) => total + attendanceMinutes(record), 0),
    lateMinutes: completed.reduce((total, record) => total + lateMinutes(record), 0),
    earlyLeaveMinutes: completed.reduce((total, record) => total + earlyLeaveMinutes(record), 0),
  };
}

function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  annualKey,
  attendanceMinutes,
  earlyLeaveMinutes,
  lateMinutes,
  localShiftTimes,
  scheduleEndDate,
  scheduleOccursOnDate,
  shiftHours,
  shiftsOverlap,
  summarizeAttendance,
} from "../modules/hr/attendance-calculations";

const mondaySchedule = {
  startDate: new Date("2026-11-30T00:00:00.000Z"),
  endDate: null,
  repeatUnit: "WEEK",
  repeatCount: 1,
  weekdays: [1, 2, 4, 5, 6, 0],
  monthDays: [],
  workingHolidayIds: ["holiday-worked"],
  status: "ACTIVE",
};

describe("attendance calculations", () => {
  it("uses the assigned schedule's weekdays and explicit holiday work setting", () => {
    assert.equal(scheduleOccursOnDate(mondaySchedule, new Date("2026-12-01T00:00:00.000Z")), true);
    assert.equal(scheduleOccursOnDate(mondaySchedule, new Date("2026-12-02T00:00:00.000Z")), false);
    assert.equal(scheduleOccursOnDate(mondaySchedule, new Date("2026-12-01T00:00:00.000Z"), "holiday-off"), false);
    assert.equal(scheduleOccursOnDate(mondaySchedule, new Date("2026-12-01T00:00:00.000Z"), "holiday-worked"), true);
  });

  it("calculates schedule end dates from interval and cycle count", () => {
    assert.equal(
      scheduleEndDate(new Date("2026-11-30T00:00:00.000Z"), "WEEK", 2, 3).toISOString(),
      "2027-01-03T00:00:00.000Z",
    );
    assert.equal(
      scheduleEndDate(new Date("2026-11-30T00:00:00.000Z"), "DAY", 3, 4).toISOString(),
      "2026-12-09T00:00:00.000Z",
    );
    assert.equal(
      scheduleEndDate(new Date("2026-11-30T00:00:00.000Z"), "MONTH", 1, 3).toISOString(),
      "2027-01-31T00:00:00.000Z",
    );
    assert.equal(
      scheduleEndDate(new Date("2026-11-30T00:00:00.000Z"), "ONCE", 1, 1).toISOString(),
      "2026-11-30T00:00:00.000Z",
    );
  });

  it("repeats monthly on selected days and only once for ONCE schedules", () => {
    const monthlySchedule = {
      ...mondaySchedule,
      repeatUnit: "MONTH",
      weekdays: [],
      monthDays: [1, 15],
      workingHolidayIds: [],
    };
    assert.equal(scheduleOccursOnDate(monthlySchedule, new Date("2026-12-01T00:00:00.000Z")), true);
    assert.equal(scheduleOccursOnDate(monthlySchedule, new Date("2026-12-15T00:00:00.000Z")), true);
    assert.equal(scheduleOccursOnDate(monthlySchedule, new Date("2026-12-02T00:00:00.000Z")), false);
    assert.equal(scheduleOccursOnDate(monthlySchedule, new Date("2027-01-15T00:00:00.000Z")), true);

    const onceSchedule = {
      ...mondaySchedule,
      startDate: new Date("2026-12-01T00:00:00.000Z"),
      endDate: new Date("2026-12-01T00:00:00.000Z"),
      repeatUnit: "ONCE",
      weekdays: [],
      monthDays: [],
      workingHolidayIds: [],
    };
    assert.equal(scheduleOccursOnDate(onceSchedule, new Date("2026-12-01T00:00:00.000Z")), true);
    assert.equal(scheduleOccursOnDate(onceSchedule, new Date("2026-12-08T00:00:00.000Z")), false);
  });

  it("does not schedule occurrences beyond the calculated end date", () => {
    const boundedSchedule = {
      ...mondaySchedule,
      endDate: new Date("2026-12-01T00:00:00.000Z"),
    };
    assert.equal(scheduleOccursOnDate(boundedSchedule, new Date("2026-12-01T00:00:00.000Z")), true);
    assert.equal(scheduleOccursOnDate(boundedSchedule, new Date("2026-12-08T00:00:00.000Z")), false);
  });

  it("builds Vietnam-local shift timestamps and handles shifts crossing midnight", () => {
    const times = localShiftTimes(new Date("2026-12-01T00:00:00.000Z"), "22:00", "06:00");
    assert.equal(times.start.toISOString(), "2026-12-01T15:00:00.000Z");
    assert.equal(times.end.toISOString(), "2026-12-01T23:00:00.000Z");
    assert.equal(shiftHours("22:00", "06:00").toFixed(2), "8.00");
    assert.equal(shiftHours("08:30", "17:00").toFixed(2), "8.50");
  });

  it("measures completed work, lateness, and early departure in minutes", () => {
    const timing = {
      scheduledStartAt: new Date("2026-12-01T01:00:00.000Z"),
      scheduledEndAt: new Date("2026-12-01T09:00:00.000Z"),
      checkInAt: new Date("2026-12-01T01:07:00.000Z"),
      checkOutAt: new Date("2026-12-01T08:42:00.000Z"),
    };
    assert.equal(attendanceMinutes(timing), 455);
    assert.equal(lateMinutes(timing), 7);
    assert.equal(earlyLeaveMinutes(timing), 18);
  });

  it("uses only checked-out shifts in payroll totals", () => {
    const completed = {
      scheduledStartAt: new Date("2026-12-01T01:00:00.000Z"),
      scheduledEndAt: new Date("2026-12-01T09:00:00.000Z"),
      checkInAt: new Date("2026-12-01T01:07:00.000Z"),
      checkOutAt: new Date("2026-12-01T08:42:00.000Z"),
    };
    const open = {
      ...completed,
      checkInAt: new Date("2026-12-02T01:00:00.000Z"),
      checkOutAt: null,
    };

    assert.deepEqual(summarizeAttendance([completed, open]), {
      workedDays: 1,
      workedMinutes: 455,
      lateMinutes: 7,
      earlyLeaveMinutes: 18,
    });
  });

  it("matches annual holidays and detects overlapping shift windows", () => {
    assert.equal(
      annualKey(new Date("2026-05-01T00:00:00.000Z")),
      annualKey(new Date("2000-05-01T00:00:00.000Z")),
    );
    assert.equal(
      shiftsOverlap(
        { start: new Date("2026-12-01T01:00:00.000Z"), end: new Date("2026-12-01T05:00:00.000Z") },
        { start: new Date("2026-12-01T04:00:00.000Z"), end: new Date("2026-12-01T08:00:00.000Z") },
      ),
      true,
    );
    assert.equal(
      shiftsOverlap(
        { start: new Date("2026-12-01T01:00:00.000Z"), end: new Date("2026-12-01T05:00:00.000Z") },
        { start: new Date("2026-12-01T05:00:00.000Z"), end: new Date("2026-12-01T08:00:00.000Z") },
      ),
      false,
    );
  });
});

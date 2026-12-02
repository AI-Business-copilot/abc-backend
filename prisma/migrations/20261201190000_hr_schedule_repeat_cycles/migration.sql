ALTER TABLE "hr_work_schedules"
ADD COLUMN "repeat_cycles" INTEGER;

ALTER TABLE "hr_work_schedules"
ADD CONSTRAINT "hr_work_schedules_repeat_cycles_check"
CHECK ("repeat_cycles" IS NULL OR "repeat_cycles" BETWEEN 1 AND 5200);

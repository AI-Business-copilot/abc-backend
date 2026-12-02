CREATE TABLE "hr_attendance_settings" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "check_in_opens_before_minutes" INTEGER NOT NULL DEFAULT 120,
  "check_in_closes_after_minutes" INTEGER NOT NULL DEFAULT 180,
  "check_out_opens_before_minutes" INTEGER NOT NULL DEFAULT 240,
  "check_out_closes_after_minutes" INTEGER NOT NULL DEFAULT 480,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_attendance_settings_business" UNIQUE ("business_id"),
  CONSTRAINT "ck_hr_attendance_settings_windows" CHECK (
    "check_in_opens_before_minutes" BETWEEN 0 AND 1440
    AND "check_in_closes_after_minutes" BETWEEN 0 AND 1440
    AND "check_out_opens_before_minutes" BETWEEN 0 AND 1440
    AND "check_out_closes_after_minutes" BETWEEN 0 AND 1440
  )
);
ALTER TABLE "hr_attendance_settings"
  ADD CONSTRAINT "fk_hr_attendance_settings_business"
  FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;

CREATE TABLE "hr_attendance_records" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "employee_id" UUID NOT NULL,
  "schedule_id" UUID,
  "work_date" DATE NOT NULL,
  "shift_name" VARCHAR(100) NOT NULL,
  "scheduled_start_at" TIMESTAMPTZ(6) NOT NULL,
  "scheduled_end_at" TIMESTAMPTZ(6) NOT NULL,
  "planned_minutes" INTEGER NOT NULL,
  "check_in_at" TIMESTAMPTZ(6) NOT NULL,
  "check_in_image_path" VARCHAR(1024) NOT NULL,
  "check_out_at" TIMESTAMPTZ(6),
  "check_out_image_path" VARCHAR(1024),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_attendance_records_occurrence"
    UNIQUE ("business_id", "employee_id", "schedule_id", "work_date"),
  CONSTRAINT "ck_hr_attendance_records_shift_duration" CHECK (
    "planned_minutes" > 0 AND "scheduled_end_at" > "scheduled_start_at"
  ),
  CONSTRAINT "ck_hr_attendance_records_checkout" CHECK (
    ("check_out_at" IS NULL AND "check_out_image_path" IS NULL)
    OR ("check_out_at" IS NOT NULL AND "check_out_image_path" IS NOT NULL AND "check_out_at" >= "check_in_at")
  )
);
CREATE INDEX "idx_hr_attendance_records_tenant_date"
  ON "hr_attendance_records" ("business_id", "work_date");
CREATE INDEX "idx_hr_attendance_records_tenant_employee_date"
  ON "hr_attendance_records" ("business_id", "employee_id", "work_date");
ALTER TABLE "hr_attendance_records"
  ADD CONSTRAINT "fk_hr_attendance_records_business"
  FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;
ALTER TABLE "hr_attendance_records"
  ADD CONSTRAINT "fk_hr_attendance_records_employee"
  FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE CASCADE;
ALTER TABLE "hr_attendance_records"
  ADD CONSTRAINT "fk_hr_attendance_records_schedule"
  FOREIGN KEY ("schedule_id") REFERENCES "hr_work_schedules"("id") ON DELETE SET NULL;

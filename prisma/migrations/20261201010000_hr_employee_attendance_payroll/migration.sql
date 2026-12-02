-- Quan ly nhan su, cham cong va tinh luong tren web.
-- Tien te luu DECIMAL(14,2); API luon tra chuoi thap phan.

CREATE TABLE IF NOT EXISTS "hr_employees" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "user_id" UUID,
  "code" VARCHAR(30) NOT NULL,
  "full_name" VARCHAR(150) NOT NULL,
  "phone" VARCHAR(20),
  "email" VARCHAR(320),
  "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_employees_tenant_code" UNIQUE ("business_id", "code"),
  CONSTRAINT "uq_hr_employees_tenant_email" UNIQUE ("business_id", "email"),
  CONSTRAINT "ck_hr_employees_status" CHECK ("status" IN ('ACTIVE', 'INACTIVE'))
);
CREATE INDEX IF NOT EXISTS "idx_hr_employees_tenant_status" ON "hr_employees" ("business_id", "status");
ALTER TABLE "hr_employees" ADD CONSTRAINT "fk_hr_employees_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;
ALTER TABLE "hr_employees" ADD CONSTRAINT "fk_hr_employees_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS "hr_shifts" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "name" VARCHAR(100) NOT NULL,
  "start_time" VARCHAR(5) NOT NULL,
  "end_time" VARCHAR(5) NOT NULL,
  "total_hours" DECIMAL(5,2) NOT NULL,
  "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_shifts_tenant_name" UNIQUE ("business_id", "name"),
  CONSTRAINT "ck_hr_shifts_total_hours" CHECK ("total_hours" > 0)
);
CREATE INDEX IF NOT EXISTS "idx_hr_shifts_tenant_active" ON "hr_shifts" ("business_id", "is_active");
ALTER TABLE "hr_shifts" ADD CONSTRAINT "fk_hr_shifts_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS "hr_holidays" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "name" VARCHAR(150) NOT NULL,
  "date" DATE NOT NULL,
  "is_paid" BOOLEAN NOT NULL DEFAULT FALSE,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_holidays_tenant_date" UNIQUE ("business_id", "date")
);
CREATE INDEX IF NOT EXISTS "idx_hr_holidays_tenant_date" ON "hr_holidays" ("business_id", "date");
ALTER TABLE "hr_holidays" ADD CONSTRAINT "fk_hr_holidays_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS "hr_work_schedules" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "name" VARCHAR(150) NOT NULL,
  "start_date" DATE NOT NULL,
  "end_date" DATE,
  "repeat_unit" VARCHAR(10) NOT NULL,
  "repeat_count" INTEGER NOT NULL DEFAULT 1,
  "weekdays" INTEGER[] NOT NULL DEFAULT '{}',
  "month_days" INTEGER[] NOT NULL DEFAULT '{}',
  "working_holiday_ids" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "shift_id" UUID NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "ck_hr_work_schedules_repeat_unit" CHECK ("repeat_unit" IN ('DAY', 'WEEK')),
  CONSTRAINT "ck_hr_work_schedules_repeat_count" CHECK ("repeat_count" BETWEEN 1 AND 31),
  CONSTRAINT "ck_hr_work_schedules_range" CHECK ("end_date" IS NULL OR "end_date" >= "start_date"),
  CONSTRAINT "ck_hr_work_schedules_status" CHECK ("status" IN ('ACTIVE', 'INACTIVE'))
);
CREATE INDEX IF NOT EXISTS "idx_hr_work_schedules_tenant_start" ON "hr_work_schedules" ("business_id", "start_date");
ALTER TABLE "hr_work_schedules" ADD CONSTRAINT "fk_hr_work_schedules_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;
ALTER TABLE "hr_work_schedules" ADD CONSTRAINT "fk_hr_work_schedules_shift" FOREIGN KEY ("shift_id") REFERENCES "hr_shifts"("id") ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS "hr_schedule_assignments" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "schedule_id" UUID NOT NULL,
  "employee_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_schedule_assignments_pair" UNIQUE ("schedule_id", "employee_id")
);
CREATE INDEX IF NOT EXISTS "idx_hr_schedule_assignments_tenant_employee" ON "hr_schedule_assignments" ("business_id", "employee_id");
ALTER TABLE "hr_schedule_assignments" ADD CONSTRAINT "fk_hr_schedule_assignments_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;
ALTER TABLE "hr_schedule_assignments" ADD CONSTRAINT "fk_hr_schedule_assignments_schedule" FOREIGN KEY ("schedule_id") REFERENCES "hr_work_schedules"("id") ON DELETE CASCADE;
ALTER TABLE "hr_schedule_assignments" ADD CONSTRAINT "fk_hr_schedule_assignments_employee" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS "hr_payroll_settings" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "start_day_of_month" INTEGER NOT NULL DEFAULT 1,
  "has_commission" BOOLEAN NOT NULL DEFAULT FALSE,
  "paid_holiday_ids" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "period_type" VARCHAR(20) NOT NULL DEFAULT 'MONTH',
  "from_date" DATE,
  "to_date" DATE,
  "apply_to_all" BOOLEAN NOT NULL DEFAULT TRUE,
  "employee_ids" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_payroll_settings_business" UNIQUE ("business_id"),
  CONSTRAINT "ck_hr_payroll_settings_start_day" CHECK ("start_day_of_month" BETWEEN 1 AND 28),
  CONSTRAINT "ck_hr_payroll_settings_period_type" CHECK ("period_type" IN ('MONTH', 'CUSTOM'))
);
ALTER TABLE "hr_payroll_settings" ADD CONSTRAINT "fk_hr_payroll_settings_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS "hr_salary_templates" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "name" VARCHAR(150) NOT NULL,
  "period_type" VARCHAR(20) NOT NULL DEFAULT 'MONTH',
  "period_start_day" INTEGER,
  "period_end_day" INTEGER,
  "custom_from" DATE,
  "custom_to" DATE,
  "commission_enabled" BOOLEAN NOT NULL DEFAULT FALSE,
  "commission_type" VARCHAR(30),
  "revenue_mode" VARCHAR(30),
  "min_revenue" DECIMAL(14,2),
  "commission_tiers" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "note" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_salary_templates_tenant_name" UNIQUE ("business_id", "name"),
  CONSTRAINT "ck_hr_salary_templates_period_type" CHECK ("period_type" IN ('MONTH', 'CUSTOM')),
  CONSTRAINT "ck_hr_salary_templates_commission_type" CHECK ("commission_type" IS NULL OR "commission_type" IN ('PERSONAL_REVENUE', 'GROSS_PROFIT', 'STORE_REVENUE')),
  CONSTRAINT "ck_hr_salary_templates_revenue_mode" CHECK ("revenue_mode" IS NULL OR "revenue_mode" IN ('TOTAL', 'TIER', 'ABOVE_MIN'))
);
ALTER TABLE "hr_salary_templates" ADD CONSTRAINT "fk_hr_salary_templates_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS "hr_employee_salaries" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "employee_id" UUID NOT NULL,
  "template_id" UUID,
  "payment_type" VARCHAR(20) NOT NULL,
  "rate" DECIMAL(14,2) NOT NULL,
  "allowance_ids" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "deduction_ids" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "effective_from" DATE NOT NULL,
  "note" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_employee_salaries_tenant_employee" UNIQUE ("business_id", "employee_id"),
  CONSTRAINT "uq_hr_employee_salaries_employee" UNIQUE ("employee_id"),
  CONSTRAINT "ck_hr_employee_salaries_payment_type" CHECK ("payment_type" IN ('FIXED', 'HOURLY', 'DAILY', 'SHIFT')),
  CONSTRAINT "ck_hr_employee_salaries_rate" CHECK ("rate" >= 0)
);
ALTER TABLE "hr_employee_salaries" ADD CONSTRAINT "fk_hr_employee_salaries_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;
ALTER TABLE "hr_employee_salaries" ADD CONSTRAINT "fk_hr_employee_salaries_employee" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE CASCADE;
ALTER TABLE "hr_employee_salaries" ADD CONSTRAINT "fk_hr_employee_salaries_template" FOREIGN KEY ("template_id") REFERENCES "hr_salary_templates"("id") ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS "hr_allowances" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "name" VARCHAR(150) NOT NULL,
  "amount_type" VARCHAR(10) NOT NULL DEFAULT 'AMOUNT',
  "amount" DECIMAL(14,2) NOT NULL,
  "apply_mode" VARCHAR(10) NOT NULL DEFAULT 'FIXED',
  "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_allowances_tenant_name" UNIQUE ("business_id", "name"),
  CONSTRAINT "ck_hr_allowances_amount_type" CHECK ("amount_type" IN ('AMOUNT', 'PERCENT')),
  CONSTRAINT "ck_hr_allowances_apply_mode" CHECK ("apply_mode" IN ('FIXED', 'PER_DAY'))
);
ALTER TABLE "hr_allowances" ADD CONSTRAINT "fk_hr_allowances_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS "hr_deductions" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "name" VARCHAR(150) NOT NULL,
  "amount_type" VARCHAR(10) NOT NULL DEFAULT 'AMOUNT',
  "amount" DECIMAL(14,2) NOT NULL,
  "reason_type" VARCHAR(10) NOT NULL DEFAULT 'FIXED',
  "condition_type" VARCHAR(15) NOT NULL DEFAULT 'ONCE',
  "interval_minutes" INTEGER,
  "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_hr_deductions_tenant_name" UNIQUE ("business_id", "name"),
  CONSTRAINT "ck_hr_deductions_amount_type" CHECK ("amount_type" IN ('AMOUNT', 'PERCENT')),
  CONSTRAINT "ck_hr_deductions_reason_type" CHECK ("reason_type" IN ('LATE', 'EARLY', 'FIXED')),
  CONSTRAINT "ck_hr_deductions_condition_type" CHECK ("condition_type" IN ('ONCE', 'PER_MINUTES')),
  CONSTRAINT "ck_hr_deductions_interval" CHECK ("condition_type" = 'ONCE' OR ("interval_minutes" IS NOT NULL AND "interval_minutes" > 0))
);
ALTER TABLE "hr_deductions" ADD CONSTRAINT "fk_hr_deductions_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS "hr_payroll_payments" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "employee_id" UUID NOT NULL,
  "amount" DECIMAL(14,2) NOT NULL,
  "paid_at" DATE NOT NULL,
  "note" TEXT,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "ck_hr_payroll_payments_amount" CHECK ("amount" > 0)
);
CREATE INDEX IF NOT EXISTS "idx_hr_payroll_payments_tenant_employee" ON "hr_payroll_payments" ("business_id", "employee_id", "paid_at");
ALTER TABLE "hr_payroll_payments" ADD CONSTRAINT "fk_hr_payroll_payments_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;
ALTER TABLE "hr_payroll_payments" ADD CONSTRAINT "fk_hr_payroll_payments_employee" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE CASCADE;
ALTER TABLE "hr_payroll_payments" ADD CONSTRAINT "fk_hr_payroll_payments_creator" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS "hr_employee_debts" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "employee_id" UUID NOT NULL,
  "amount" DECIMAL(14,2) NOT NULL,
  "direction" VARCHAR(10) NOT NULL,
  "category" VARCHAR(50) NOT NULL,
  "note" TEXT,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "ck_hr_employee_debts_amount" CHECK ("amount" > 0),
  CONSTRAINT "ck_hr_employee_debts_direction" CHECK ("direction" IN ('INCREASE', 'DECREASE'))
);
CREATE INDEX IF NOT EXISTS "idx_hr_employee_debts_tenant_employee" ON "hr_employee_debts" ("business_id", "employee_id", "created_at");
ALTER TABLE "hr_employee_debts" ADD CONSTRAINT "fk_hr_employee_debts_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;
ALTER TABLE "hr_employee_debts" ADD CONSTRAINT "fk_hr_employee_debts_employee" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE CASCADE;
ALTER TABLE "hr_employee_debts" ADD CONSTRAINT "fk_hr_employee_debts_creator" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS "hr_deduction_events" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "employee_id" UUID NOT NULL,
  "deduction_id" UUID,
  "reason_type" VARCHAR(10) NOT NULL,
  "amount" DECIMAL(14,2) NOT NULL,
  "minutes" INTEGER,
  "happened_at" DATE NOT NULL,
  "note" TEXT,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  CONSTRAINT "ck_hr_deduction_events_amount" CHECK ("amount" >= 0)
);
CREATE INDEX IF NOT EXISTS "idx_hr_deduction_events_tenant_employee" ON "hr_deduction_events" ("business_id", "employee_id", "happened_at");
ALTER TABLE "hr_deduction_events" ADD CONSTRAINT "fk_hr_deduction_events_business" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE;
ALTER TABLE "hr_deduction_events" ADD CONSTRAINT "fk_hr_deduction_events_employee" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE CASCADE;
ALTER TABLE "hr_deduction_events" ADD CONSTRAINT "fk_hr_deduction_events_creator" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT;

INSERT INTO "permissions" ("code", "scope", "description") VALUES
  ('attendance.manage', 'BUSINESS', 'Manage shifts, schedules, holidays and employee assignments.'),
  ('payroll.manage', 'BUSINESS', 'Manage payroll settings, salary templates and employee salaries.'),
  ('payroll.read', 'BUSINESS', 'View payroll setup and employee salary information.')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."code" IN ('attendance.manage', 'payroll.manage', 'payroll.read')
WHERE r."code" = 'OWNER'
ON CONFLICT DO NOTHING;

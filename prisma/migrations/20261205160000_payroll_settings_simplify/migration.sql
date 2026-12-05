-- Bỏ kỳ lương tùy chỉnh và phạm vi ngày lễ theo nhân viên.
-- Chỉ giữ ngày bắt đầu kỳ theo tháng + công tắc hoa hồng toàn hệ thống.
ALTER TABLE "hr_payroll_settings"
  DROP COLUMN IF EXISTS "period_type",
  DROP COLUMN IF EXISTS "from_date",
  DROP COLUMN IF EXISTS "to_date",
  DROP COLUMN IF EXISTS "paid_holiday_ids",
  DROP COLUMN IF EXISTS "apply_to_all",
  DROP COLUMN IF EXISTS "employee_ids";

-- Mẫu lương luôn dùng kỳ chung theo tháng; bỏ kỳ riêng của từng mẫu.
ALTER TABLE "hr_salary_templates"
  DROP COLUMN IF EXISTS "period_type",
  DROP COLUMN IF EXISTS "period_start_day",
  DROP COLUMN IF EXISTS "period_end_day",
  DROP COLUMN IF EXISTS "custom_from",
  DROP COLUMN IF EXISTS "custom_to";

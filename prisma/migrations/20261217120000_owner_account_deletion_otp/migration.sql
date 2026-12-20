BEGIN;

-- Business documents retain an anonymized actor; the actual Auth identity can
-- be permanently deleted without deleting invoices, payroll or the business.
ALTER TABLE "users" ADD COLUMN "deleted_at" TIMESTAMPTZ(6);
ALTER TABLE "users" ALTER COLUMN "auth_user_id" DROP NOT NULL;
ALTER TABLE "users" DROP CONSTRAINT "users_auth_user_id_fkey";
ALTER TABLE "users" ADD CONSTRAINT "users_auth_user_id_fkey"
  FOREIGN KEY ("auth_user_id") REFERENCES "auth"."users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

CREATE TABLE "account_deletion_requests" (
  "user_id" UUID PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
  "id" UUID NOT NULL UNIQUE,
  -- No Auth FK: this identifier blocks stale sessions even after Auth deletion.
  "auth_user_id" UUID NOT NULL UNIQUE,
  "email" VARCHAR(320),
  "otp_hash" VARCHAR(64),
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "sent_at" TIMESTAMPTZ(6) NOT NULL,
  "window_start" TIMESTAMPTZ(6) NOT NULL,
  "sends_in_window" INTEGER NOT NULL DEFAULT 1 CHECK ("sends_in_window" BETWEEN 1 AND 10),
  "attempts" INTEGER NOT NULL DEFAULT 0 CHECK ("attempts" BETWEEN 0 AND 5),
  "state" VARCHAR(20) NOT NULL CHECK ("state" IN ('SENDING', 'PENDING', 'FAILED', 'REQUESTED', 'COMPLETED')),
  "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  "completed_at" TIMESTAMPTZ(6)
);
CREATE INDEX "idx_account_deletion_retry" ON "account_deletion_requests" ("next_attempt_at") WHERE "state" = 'REQUESTED';
ALTER TABLE "account_deletion_requests" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "account_deletion_requests" FROM anon, authenticated;

COMMIT;

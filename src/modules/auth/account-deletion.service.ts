import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

import type { AuthenticatedIdentity } from "../../shared/auth/supabase-auth.middleware";
import { isConfiguredSystemAdminEmail } from "../../shared/auth/system-admin-bootstrap.service";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";

type DeletionRequest = {
  user_id: string;
  auth_user_id: string;
};

function authConfig() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new HttpError(503, "Chưa cấu hình dịch vụ xóa tài khoản.");
  let endpoint: URL;
  try {
    endpoint = new URL("/auth/v1/admin/users/", url);
  } catch {
    throw new HttpError(503, "Cấu hình dịch vụ xác thực không hợp lệ.");
  }
  return { endpoint, key };
}

async function requireOwner(tx: Prisma.TransactionClient, identity: AuthenticatedIdentity) {
  // Lock the account and check its current roles in the deletion transaction.
  // A UI flag is never authorization.
  await tx.$queryRaw`SELECT id FROM users WHERE auth_user_id = ${identity.id}::uuid FOR UPDATE`;
  const user = await tx.user.findUnique({
    where: { authUserId: identity.id },
    include: {
      platformRoles: true,
      memberships: {
        where: { status: "ACTIVE" },
        include: { role: true, business: { select: { status: true } } },
      },
    },
  });
  if (
    !identity.emailVerified || !user || user.status !== "ACTIVE" || user.deletedAt ||
    user.email !== identity.email || isConfiguredSystemAdminEmail(identity.email) ||
    user.platformRoles.length !== 0 || user.memberships.length !== 1 ||
    user.memberships[0].role.code !== "OWNER" || user.memberships[0].business.status !== "ACTIVE"
  ) {
    throw new HttpError(403, "Chỉ chủ cửa hàng đang hoạt động, có email đã xác minh mới được xóa tài khoản. Nhân viên và quản trị viên không có quyền này.");
  }
  return user;
}

export async function confirmAccountDeletion(identity: AuthenticatedIdentity) {
  const userId = await prisma.$transaction(async (tx) => {
    const user = await requireOwner(tx, identity);
    // Validate Auth configuration before revoking access. Email delivery is not required.
    authConfig();
    const deletedAt = new Date();
    const requestId = randomUUID();
    // Keep an anonymized actor for existing invoices/audit foreign keys.
    await tx.user.update({
      where: { id: user.id },
      data: { status: "SUSPENDED", deletedAt, email: `deleted-${user.id}@deleted.invalid`, fullName: "T?i kho?n ?? x?a" },
    });
    await tx.businessMembership.updateMany({ where: { userId: user.id }, data: { status: "INACTIVE" } });
    await tx.businessInvitation.updateMany({ where: { invitedBy: user.id, status: "PENDING" }, data: { status: "REVOKED" } });
    await tx.notificationRead.deleteMany({ where: { userId: user.id } });
    // Reuse the durable deletion queue, including accounts with an old OTP request.
    // Legacy OTP timestamps remain populated to support the existing table schema.
    await tx.$executeRaw`
      INSERT INTO account_deletion_requests
        (user_id, id, auth_user_id, email, otp_hash, expires_at, sent_at, window_start, sends_in_window, attempts, state, next_attempt_at)
      VALUES (${user.id}::uuid, ${requestId}::uuid, ${identity.id}::uuid, NULL, NULL,
        ${deletedAt}, ${deletedAt}, ${deletedAt}, 1, 0, 'REQUESTED', ${deletedAt})
      ON CONFLICT (user_id) DO UPDATE SET
        id = EXCLUDED.id, auth_user_id = EXCLUDED.auth_user_id, email = NULL, otp_hash = NULL,
        expires_at = EXCLUDED.expires_at, sent_at = EXCLUDED.sent_at, window_start = EXCLUDED.window_start,
        sends_in_window = 1, attempts = 0, state = 'REQUESTED',
        next_attempt_at = EXCLUDED.next_attempt_at, completed_at = NULL
    `;
    return user.id;
  }, { isolationLevel: "Serializable" });
  // Access is revoked immediately. Only report "deleted" once Auth confirms it.
  const complete = await processAccountDeletion(userId);
  return { status: complete ? "deleted" as const : "pending" as const };
}

export async function processAccountDeletion(userId: string): Promise<boolean> {
  try {
    return await prisma.$transaction(async (tx) => {
      const [request] = await tx.$queryRaw<DeletionRequest[]>`
        SELECT * FROM account_deletion_requests
        WHERE user_id = ${userId}::uuid AND state = 'REQUESTED'
        FOR UPDATE SKIP LOCKED
      `;
      if (!request) {
        const [existing] = await tx.$queryRaw<Array<{ state: string }>>`
          SELECT state FROM account_deletion_requests WHERE user_id = ${userId}::uuid
        `;
        return existing?.state === "COMPLETED";
      }
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user?.deletedAt || user.status !== "SUSPENDED" || (user.authUserId && user.authUserId !== request.auth_user_id)) {
        throw new Error("Invalid deletion job state.");
      }
      const config = authConfig();
      const response = await fetch(new URL(request.auth_user_id, config.endpoint), {
        method: "DELETE",
        headers: { apikey: config.key, Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ should_soft_delete: false }),
        signal: AbortSignal.timeout(15_000),
      });
      // Verify an explicit missing-user code, rather than treating arbitrary 404s
      // (such as a wrong gateway URL) as proof of deletion.
      if (!response.ok) {
        const error = await response.json().catch(() => ({})) as { code?: string; error_code?: string };
        if (response.status !== 404 || (error.code !== "user_not_found" && error.error_code !== "user_not_found")) {
          throw new Error(`Auth deletion failed with HTTP ${response.status}.`);
        }
      }
      // The migration changes auth_user_id to ON DELETE SET NULL. Also clear it
      // explicitly for deployments whose Auth account was already removed.
      await tx.user.update({ where: { id: userId }, data: { authUserId: null } });
      await tx.$executeRaw`
        UPDATE account_deletion_requests SET state = 'COMPLETED', completed_at = NOW()
        WHERE user_id = ${userId}::uuid
      `;
      return true;
    }, { timeout: 25_000 });
  } catch {
    console.error("Account deletion is pending; a background retry is required.", { userId });
    await prisma.$executeRaw`
      UPDATE account_deletion_requests SET next_attempt_at = NOW() + INTERVAL '1 minute'
      WHERE user_id = ${userId}::uuid AND state = 'REQUESTED'
    `.catch(() => undefined);
    return false;
  }
}

export async function retryAccountDeletions(): Promise<void> {
  try {
    const requests = await prisma.$queryRaw<Array<{ user_id: string }>>`
      SELECT user_id FROM account_deletion_requests
      WHERE state = 'REQUESTED' AND next_attempt_at <= NOW() ORDER BY next_attempt_at LIMIT 10
    `;
    for (const request of requests) await processAccountDeletion(request.user_id);
    await prisma.$executeRaw`
      UPDATE account_deletion_requests SET otp_hash = NULL, email = NULL, state = 'FAILED'
      WHERE state IN ('SENDING', 'PENDING', 'FAILED') AND expires_at < NOW()
        AND (otp_hash IS NOT NULL OR email IS NOT NULL)
    `;
  } catch {
    console.error("Cannot process account deletions. Check the account-deletion migration and database connection.");
  }
}

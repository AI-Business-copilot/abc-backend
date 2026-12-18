import type { AuthenticatedIdentity } from "./supabase-auth.middleware";
import { prisma } from "../infrastructure/database/prisma.client";
import { HttpError } from "../http/http-error";
import type { User } from "@prisma/client";

export function userProfileData(identity: AuthenticatedIdentity) {
  if (!identity.email) {
    throw new HttpError(400, "A verified email address is required.");
  }

  const metadataName =
    identity.metadata.full_name ??
    identity.metadata.name ??
    identity.metadata.fullName;
  const fullName =
    typeof metadataName === "string" && metadataName.trim()
      ? metadataName.trim().slice(0, 150)
      : identity.email.slice(0, 150);

  return { email: identity.email, fullName };
}

export async function ensureUserProfile(identity: AuthenticatedIdentity, existing?: User | null) {
  const data = userProfileData(identity);
  const current = existing === undefined
    ? await prisma.user.findUnique({ where: { authUserId: identity.id } })
    : existing;
  if (current && (current.status !== "ACTIVE" || current.deletedAt)) {
    throw new HttpError(403, "This account has been suspended.");
  }
  if (!current) {
    // Auth identity responses may be cached briefly. A completed deletion must
    // never create a new profile from an old token after auth_user_id is cleared.
    const [deleted] = await prisma.$queryRaw<Array<{ user_id: string }>>`
      SELECT user_id FROM account_deletion_requests
      WHERE auth_user_id = ${identity.id}::uuid AND state IN ('REQUESTED', 'COMPLETED') LIMIT 1
    `;
    if (deleted) throw new HttpError(401, "Tài khoản này đã được yêu cầu xóa vĩnh viễn.");
  }
  // Most requests do not change the profile. Avoid an UPDATE and row lock on every read.
  if (current && current.email === data.email && current.fullName === data.fullName) {
    return current;
  }

  const user = await prisma.user.upsert({
    where: { authUserId: identity.id },
    create: {
      authUserId: identity.id,
      ...data,
    },
    update: {
      ...data,
    },
  });

  if (user.status !== "ACTIVE" || user.deletedAt) {
    throw new HttpError(403, "This account has been suspended.");
  }

  return user;
}

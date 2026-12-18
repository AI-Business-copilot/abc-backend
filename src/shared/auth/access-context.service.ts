import { prisma } from "../infrastructure/database/prisma.client";
import { HttpError } from "../http/http-error";
import type { Prisma } from "@prisma/client";
import type { AuthenticatedIdentity } from "./supabase-auth.middleware";
import { ensureUserProfile, userProfileData } from "./user-profile.service";

function loadAccessUser(where: Prisma.UserWhereUniqueInput) {
  return prisma.user.findUnique({
    where,
    relationLoadStrategy: "join",
    include: {
      memberships: {
        where: { status: { in: ["ACTIVE", "SUSPENDED"] } },
        include: {
          business: {
            select: {
              id: true,
              name: true,
              phone: true,
              address: true,
              industryType: true,
              taxCode: true,
              createdAt: true,
              status: true,
            },
          },
          role: {
            include: {
              permissions: { include: { permission: true } },
            },
          },
        },
      },
      platformRoles: {
        include: {
          role: {
            include: {
              permissions: { include: { permission: true } },
            },
          },
        },
      },
    },
  });
}

function accessContext(user: Awaited<ReturnType<typeof loadAccessUser>>) {
  if (!user || user.status !== "ACTIVE" || user.deletedAt) {
    throw new HttpError(403, "This account is not active.");
  }

  const membership = user.memberships[0] ?? null;
  const activeBusinessMembership =
    membership?.status === "ACTIVE" && membership.business.status === "ACTIVE"
      ? membership
      : null;
  const roles = [
    ...(activeBusinessMembership ? [activeBusinessMembership.role] : []),
    ...user.platformRoles.map(({ role }) => role),
  ];

  const permissionCodes = [
    ...new Set(
      roles.flatMap((role) =>
        role.permissions.map(({ permission }) => {
          return permission.code;
        }),
      ),
    ),
  ];
  return {
    user,
    membership,
    platformRoles: user.platformRoles.map(({ role }) => ({
      code: role.code,
      displayName: role.displayName,
    })),
    permissionCodes,
  };
}

export async function getAccessContext(userId: string) {
  return accessContext(await loadAccessUser({ id: userId }));
}

// Read current account, business status and permissions together, without caching authorization.
export async function getIdentityAccessContext(identity: AuthenticatedIdentity) {
  const data = userProfileData(identity);
  const user = await loadAccessUser({ authUserId: identity.id });
  if (!user || user.email !== data.email || user.fullName !== data.fullName) {
    const updated = await ensureUserProfile(identity, user);
    return getAccessContext(updated.id);
  }
  return accessContext(user);
}

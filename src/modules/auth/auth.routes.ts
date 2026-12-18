import { Router } from "express";

import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { getAccessContext } from "../../shared/auth/access-context.service";
import {
  bootstrapConfiguredSystemAdmin,
  isConfiguredSystemAdminEmail,
} from "../../shared/auth/system-admin-bootstrap.service";
import { ensureUserProfile } from "../../shared/auth/user-profile.service";
import { HttpError } from "../../shared/http/http-error";
import { confirmAccountDeletion } from "./account-deletion.service";

const router = Router();

router.get("/me", requireSupabaseIdentity, async (req, res) => {
  if (!req.identity) {
    throw new HttpError(401, "Authentication is required.");
  }

  const user = await ensureUserProfile(req.identity);
  await bootstrapConfiguredSystemAdmin(user, req.identity.emailVerified);
  const access = await getAccessContext(user.id);

  res.json({
    user: {
      id: access.user.id,
      email: access.user.email,
      fullName: access.user.fullName,
      emailVerified: req.identity.emailVerified,
    },
    business: access.membership
      ? {
        id: access.membership.business.id,
        name: access.membership.business.name,
        phone: access.membership.business.phone,
        address: access.membership.business.address,
        industryType: access.membership.business.industryType,
        taxCode: access.membership.business.taxCode,
        createdAt: access.membership.business.createdAt,
        role: access.membership.role.code,
        roleName: access.membership.role.displayName,
        status: access.membership.business.status,
        membershipStatus: access.membership.status,
      }
      : null,
    platformRoles: access.platformRoles,
    permissions: access.permissionCodes,
    canDeleteAccount:
      req.identity.emailVerified &&
      !isConfiguredSystemAdminEmail(access.user.email) &&
      access.platformRoles.length === 0 &&
      access.membership?.role.code === "OWNER" &&
      access.membership.status === "ACTIVE" &&
      access.membership.business.status === "ACTIVE",
    canManageSystemAdmins:
      req.identity.emailVerified &&
      isConfiguredSystemAdminEmail(user.email) &&
      access.permissionCodes.includes("platform.roles.manage"),
    onboardingRequired:
      !access.membership && access.platformRoles.length === 0,
  });
});

router.delete("/me", requireSupabaseIdentity, async (req, res) => {
  if (!req.identity) {
    throw new HttpError(401, "Authentication is required.");
  }
  const result = await confirmAccountDeletion(req.identity);
  res.setHeader("Cache-Control", "no-store");
  res.status(result.status === "deleted" ? 200 : 202).json(result);
});

export default router;

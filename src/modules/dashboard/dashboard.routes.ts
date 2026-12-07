import { Router } from "express";

import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { requirePermission } from "../../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { dashboardController } from "./dashboard.controller";

const router = Router();

router.use(requireSupabaseIdentity, requireBusinessScope);

router.get("/owner", requirePermission("analytics.read"), requirePermission("finance.read"), (req, res, next) => {
  dashboardController.getOwnerDashboard(req, res).catch(next);
});

router.get("/staff", (req, res, next) => {
  dashboardController.getStaffDashboard(req, res).catch(next);
});

export default router;

import { Router } from "express";
import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { requirePermission } from "../../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { vendorReturnsController } from "./vendor-returns.controller";

const router = Router();

router.use(requireSupabaseIdentity);
router.use(requireBusinessScope);

router.get("/", requirePermission("inventory.read"), vendorReturnsController.listReturns.bind(vendorReturnsController));
router.get(
  "/suppliers",
  requirePermission("inventory.read"),
  vendorReturnsController.getSuppliers.bind(vendorReturnsController),
);
router.get(
  "/lot-source",
  requirePermission("inventory.read"),
  vendorReturnsController.lotSource.bind(vendorReturnsController),
);
router.get("/:id", requirePermission("inventory.read"), vendorReturnsController.getReturn.bind(vendorReturnsController));
router.post(
  "/",
  requirePermission("vendor_returns.create"),
  vendorReturnsController.createReturn.bind(vendorReturnsController),
);

export default router;

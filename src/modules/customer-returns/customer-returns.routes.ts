import { Router } from "express";
import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { requirePermission } from "../../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { customerReturnsController } from "./customer-returns.controller";

const router = Router();

router.use(requireSupabaseIdentity);
router.use(requireBusinessScope);

router.get("/", requirePermission("orders.read"), customerReturnsController.listReturns.bind(customerReturnsController));
router.get(
  "/search-orders",
  requirePermission("orders.read"),
  customerReturnsController.searchOrders.bind(customerReturnsController),
);
router.get(
  "/lookup/:orderCode",
  requirePermission("orders.read"),
  customerReturnsController.lookupOrder.bind(customerReturnsController),
);
router.get("/:id", requirePermission("orders.read"), customerReturnsController.getReturn.bind(customerReturnsController));
router.post("/", requirePermission("orders.create"), customerReturnsController.createReturn.bind(customerReturnsController));

export default router;

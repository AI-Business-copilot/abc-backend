import { Router } from "express";

import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { requirePermission } from "../../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { cashbookController } from "./cashbook.controller";

const router = Router();

router.use(requireSupabaseIdentity, requireBusinessScope);

router.get("/vouchers", requirePermission("cash.shift.read"), cashbookController.vouchers.bind(cashbookController));
router.post("/vouchers", requirePermission("cash.shift.manage"), cashbookController.createVoucher.bind(cashbookController));
router.get("/voucher-meta", requirePermission("cash.shift.read"), cashbookController.meta.bind(cashbookController));
router.post("/voucher-categories", requirePermission("cash.shift.manage"), cashbookController.addCategory.bind(cashbookController));
router.post("/voucher-recipients", requirePermission("cash.shift.manage"), cashbookController.addRecipient.bind(cashbookController));

export default router;

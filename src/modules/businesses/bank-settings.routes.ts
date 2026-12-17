import { Router } from "express";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { bankSettingsService } from "./bank-settings.service";

const router = Router();
router.use(requireSupabaseIdentity, requireBusinessScope);
router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
router.get("/", async (req, res) => { res.json(await bankSettingsService.get(String(res.locals.businessId), req.identity!.id)); });
router.put("/", async (req, res) => { res.json(await bankSettingsService.save(String(res.locals.businessId), req.identity!.id, req.body)); });
export default router;

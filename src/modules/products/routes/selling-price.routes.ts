import { Router } from "express";
import { requirePermission } from "../../../shared/auth/require-permission.middleware";
import { sellingPriceService } from "../selling-price.service";
import { sellingPriceDefaultsService } from "../selling-price-defaults.service";

const router = Router();
router.use("/selling-price-defaults", requirePermission("finance.read"));
router.get("/selling-price-defaults", requirePermission("products.read"), async (req, res, next) => {
  try { res.json(await sellingPriceDefaultsService.detail(String(res.locals.businessId), req.identity!.id)); } catch (error) { next(error); }
});
router.post("/selling-price-defaults/preview", requirePermission("products.manage"), async (req, res, next) => {
  try { res.json(await sellingPriceDefaultsService.preview(String(res.locals.businessId), req.identity!.id, req.body)); } catch (error) { next(error); }
});
router.put("/selling-price-defaults", requirePermission("products.manage"), async (req, res, next) => {
  try { res.json(await sellingPriceDefaultsService.save(String(res.locals.businessId), req.identity!.id, req.body)); } catch (error) { next(error); }
});
router.use("/variants/:id/selling-price-policy", requirePermission("finance.read"));
router.get("/variants/:id/selling-price-policy", requirePermission("products.read"), async (req, res, next) => {
  try {
    const offset = Math.max(0, Math.min(100000, Math.trunc(Number(req.query.offset) || 0)));
    res.json(await sellingPriceService.detail(String(res.locals.businessId), req.identity!.id, String(req.params.id), offset));
  } catch (error) { next(error); }
});
router.post("/variants/:id/selling-price-policy/preview", requirePermission("products.manage"), async (req, res, next) => {
  try { res.json(sellingPriceService.preview(req.body)); } catch (error) { next(error); }
});
router.post("/variants/:id/selling-price-policy/inherit", requirePermission("products.manage"), async (req, res, next) => {
  try { res.json(await sellingPriceService.inherit(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body)); } catch (error) { next(error); }
});
router.put("/variants/:id/selling-price-policy", requirePermission("products.manage"), async (req, res, next) => {
  try { res.json(await sellingPriceService.save(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body)); } catch (error) { next(error); }
});
router.post("/variants/:id/selling-price-policy/events/:eventId", requirePermission("products.manage"), async (req, res, next) => {
  try { res.json(await sellingPriceService.review(String(res.locals.businessId), req.identity!.id, String(req.params.id), String(req.params.eventId), req.body)); } catch (error) { next(error); }
});
export default router;

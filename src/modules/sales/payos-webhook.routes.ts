import { Router } from "express";
import { salesService } from "./sales.service";

const router = Router();
// Authentication is the merchant-specific HMAC signature, verified before any payment mutation.
router.post("/:businessId/:connectionId", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(await salesService.payosWebhook(String(req.params.businessId), String(req.params.connectionId), req.body));
});
export default router;

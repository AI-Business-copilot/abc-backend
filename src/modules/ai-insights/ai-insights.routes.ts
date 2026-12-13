import { Router } from "express";

import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { requirePermission } from "../../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { HttpError } from "../../shared/http/http-error";
import { canReadFinance } from "../../shared/finance/finance-access";
import { aiInsightsService } from "./ai-insights.service";
import { alertHides } from "./alert-hides";
import { createPlan, deletePlan, saveInsightSettings, settingsScreen, updatePlan } from "./settings-store";
import { replenishmentService } from "../ai-forecast/replenishment.service";
import { forecastHistory } from "../ai-forecast/forecast-history.service";
import { latestForecastFactors } from "../ai-forecast/forecast-factors.service";
import { latestMethodComparison } from "../ai-forecast/forecast-methods";
import { inventoryOutlook } from "./inventory-outlook.service";
import { deleteSkuThreshold, listSkuThresholds, saveSkuThreshold, searchSkuVariants, skuThresholdOf } from "./sku-expiry-thresholds";

const router = Router();
router.use(requireSupabaseIdentity, requireBusinessScope);

const businessId = (locals: Record<string, unknown>) => String(locals.businessId);

router.get("/summary", requirePermission("analytics.read"), async (_req, res) => {
  res.json(await aiInsightsService.summary(businessId(res.locals), canReadFinance(res.locals)));
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get("/inventory-outlook", requirePermission("analytics.read"), async (req, res) => {
  const variantId = req.query.variantId;
  if (variantId !== undefined && (typeof variantId !== "string" || !UUID.test(variantId))) {
    throw new HttpError(400, "variantId is invalid.");
  }
  res.json(await inventoryOutlook(businessId(res.locals), req.query, variantId ? { variantIds: [variantId] } : undefined));
});

router.get("/settings", requirePermission("analytics.read"), async (_req, res) => {
  res.json(await settingsScreen(businessId(res.locals)));
});

/** The screen sends `{ settings, expectedUpdatedAt }`; a bare settings object is still accepted. */
router.put("/settings", requirePermission("ai_insights.manage"), async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const wrapped = body.settings !== undefined;
  const result = await saveInsightSettings(
    businessId(res.locals), String(res.locals.userId), wrapped ? body.settings : body,
    wrapped && "expectedUpdatedAt" in body ? { expectedUpdatedAt: body.expectedUpdatedAt as string | null } : {},
  );
  res.json(result);
});

const planId = (value: unknown) => {
  if (typeof value !== "string" || !UUID.test(value)) throw new HttpError(400, "Mã phương án không hợp lệ.");
  return value;
};

router.post("/settings/plans", requirePermission("ai_insights.manage"), async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  res.status(201).json(await createPlan(businessId(res.locals), String(res.locals.userId), { name: body.name, settings: body.settings }));
});

router.put("/settings/plans/:id", requirePermission("ai_insights.manage"), async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  res.json(await updatePlan(businessId(res.locals), planId(req.params.id), { name: body.name, settings: body.settings }));
});

router.delete("/settings/plans/:id", requirePermission("ai_insights.manage"), async (req, res) => {
  await deletePlan(businessId(res.locals), planId(req.params.id));
  res.status(204).end();
});

router.post("/run", requirePermission("ai_insights.manage"), async (_req, res) => {
  res.json(await aiInsightsService.run(businessId(res.locals), "MANUAL", String(res.locals.userId)));
});

// Expiry thresholds a SKU sets for itself; they are applied from the next analysis.
const variantParam = (value: unknown) => {
  if (typeof value !== "string" || !UUID.test(value)) throw new HttpError(400, "Mã sản phẩm không hợp lệ.");
  return value;
};

router.get("/expiry-thresholds", requirePermission("analytics.read"), async (_req, res) => {
  res.json(await listSkuThresholds(businessId(res.locals)));
});

router.get("/expiry-thresholds/variants", requirePermission("analytics.read"), async (req, res) => {
  res.json({ items: await searchSkuVariants(businessId(res.locals), typeof req.query.search === "string" ? req.query.search : "") });
});

router.get("/expiry-thresholds/:variantId", requirePermission("analytics.read"), async (req, res) => {
  res.json(await skuThresholdOf(businessId(res.locals), variantParam(req.params.variantId)));
});

router.put("/expiry-thresholds/:variantId", requirePermission("ai_insights.manage"), async (req, res) => {
  res.json(await saveSkuThreshold(businessId(res.locals), String(res.locals.userId), variantParam(req.params.variantId), req.body));
});

router.delete("/expiry-thresholds/:variantId", requirePermission("ai_insights.manage"), async (req, res) => {
  await deleteSkuThreshold(businessId(res.locals), variantParam(req.params.variantId));
  res.status(204).end();
});

router.get("/replenishment", requirePermission("analytics.read"), async (req, res) => {
  res.json(await replenishmentService.list(businessId(res.locals), req.query));
});

router.post("/replenishment/orders/preview", requirePermission("ai_insights.manage"), requirePermission("inventory.receive"), async (req, res) => {
  res.json(await replenishmentService.previewOrders(businessId(res.locals), req.body ?? {}));
});

router.get("/replenishment/:id/suppliers", requirePermission("analytics.read"), async (req, res) => {
  res.json(await replenishmentService.suppliers(businessId(res.locals), String(req.params.id)));
});

router.post("/replenishment/orders", requirePermission("ai_insights.manage"), requirePermission("inventory.receive"), async (req, res) => {
  res
    .status(201)
    .json(
      await replenishmentService.createOrders(
        businessId(res.locals),
        req.identity!.id,
        String(res.locals.userId),
        req.body ?? {},
      ),
    );
});


router.get("/forecast-factors", requirePermission("analytics.read"), async (_req, res) => {
  res.json(await latestForecastFactors(businessId(res.locals)));
});

router.get("/forecast-methods", requirePermission("analytics.read"), async (_req, res) => {
  res.json(await latestMethodComparison(businessId(res.locals)));
});

router.get("/forecasts/:variantId", requirePermission("analytics.read"), async (req, res) => {
  res.json(await replenishmentService.forecastDetail(businessId(res.locals), String(req.params.variantId)));
});

router.get("/forecasts/:variantId/history", requirePermission("analytics.read"), async (req, res) => {
  res.json(await forecastHistory(businessId(res.locals), String(req.params.variantId)));
});

router.get("/forecasts/:variantId/stock-projection", requirePermission("analytics.read"), async (req, res) => {
  res.json(await replenishmentService.stockProjection(businessId(res.locals), String(req.params.variantId)));
});

router.get("/", requirePermission("analytics.read"), async (req, res) => {
  res.json(await aiInsightsService.list(businessId(res.locals), req.query, canReadFinance(res.locals)));
});

router.get("/:id/sales-history", requirePermission("analytics.read"), async (req, res) => {
  res.json(await aiInsightsService.salesHistory(businessId(res.locals), String(req.params.id)));
});

router.get("/:id/stock-projection", requirePermission("analytics.read"), async (req, res) => {
  res.json(await aiInsightsService.stockProjection(businessId(res.locals), String(req.params.id)));
});

router.get("/:id", requirePermission("analytics.read"), async (req, res) => {
  res.json(await aiInsightsService.get(businessId(res.locals), String(req.params.id), canReadFinance(res.locals)));
});

// The owner hides an alert for a number of days (at most 28); it keeps updating and only moves to the end of the list.
router.post("/hides", requirePermission("ai_insights.manage"), async (req, res) => {
  res.status(201).json(await alertHides.hide(businessId(res.locals), String(res.locals.userId), req.body ?? {}));
});

router.delete("/hides/:id", requirePermission("ai_insights.manage"), async (req, res) => {
  await alertHides.unhide(businessId(res.locals), String(req.params.id));
  res.status(204).end();
});

export default router;

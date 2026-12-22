import { Router } from "express";

import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { requirePermission } from "../../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { businessDataService } from "./business-data.service";
import { getBusinessMovement } from "./business-movement.service";
import { getProductPerformance } from "./product-performance.service";
import { getSalesResults, getSalesTrend } from "./sales-results.service";
import { getListPriceResponse, getLotSimulation, getPriceResponse, getSimulationBasis, searchSimulationCategories, searchSimulationVariants, simulateProfit } from "./profit-simulation.service";

const router = Router();
router.use(requireSupabaseIdentity, requireBusinessScope);

router.post(
  "/pos/aggregate",
  requirePermission("business_data.manage"),
  async (req, res) => {
    res.json(
      await businessDataService.rebuildPosMetrics(
        String(res.locals.businessId),
        req.body?.from,
        req.body?.to,
      ),
    );
  },
);

router.get(
  "/profit-simulation/categories",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await searchSimulationCategories(String(res.locals.businessId), req.query));
  },
);

router.get(
  "/profit-simulation/variants",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await searchSimulationVariants(String(res.locals.businessId), req.query));
  },
);

router.get(
  "/profit-simulation/basis",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await getSimulationBasis(String(res.locals.businessId), req.query));
  },
);

router.get(
  "/profit-simulation/price-response",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await getPriceResponse(String(res.locals.businessId), req.query));
  },
);

router.get(
  "/profit-simulation/list-price-response",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await getListPriceResponse(String(res.locals.businessId), req.query));
  },
);

router.get(
  "/profit-simulation/lot",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await getLotSimulation(String(res.locals.businessId), req.query));
  },
);

router.post(
  "/profit-simulation/calculate",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await simulateProfit(String(res.locals.businessId), req.body));
  },
);

router.get(
  "/business-movement",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await getBusinessMovement(String(res.locals.businessId), req.query));
  },
);

router.get(
  "/sales-results",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await getSalesResults(String(res.locals.businessId), req.query));
  },
);

router.get(
  "/sales-trend",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await getSalesTrend(String(res.locals.businessId), req.query));
  },
);

router.get(
  "/product-performance",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(await getProductPerformance(String(res.locals.businessId), req.query));
  },
);

router.get(
  "/ai-ready",
  requirePermission("analytics.read"),
  requirePermission("finance.read"),
  async (req, res) => {
    res.json(
      await businessDataService.getAiReadyData(
        String(res.locals.businessId),
        req.query.from,
        req.query.to,
      ),
    );
  },
);

export default router;

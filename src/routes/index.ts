import { Router } from "express";

import authRoutes from "../modules/auth/auth.routes";
import adminRoutes from "../modules/admin/admin.routes";
import businessRoutes from "../modules/businesses/business.routes";
import bankSettingsRoutes from "../modules/businesses/bank-settings.routes";
import categoriesRoutes from "../modules/categories/categories.routes";
import cashShiftsRoutes from "../modules/cash-shifts/cash-shifts.routes";
import cashbookRoutes from "../modules/cashbook/cashbook.routes";
import customerReturnsRoutes from "../modules/customer-returns/customer-returns.routes";
import businessDataRoutes from "../modules/business-data/business-data.routes";
import aiInsightRoutes from "../modules/ai-insights/ai-insights.routes";
import assistantRoutes from "../modules/assistant/assistant.routes";
import inventoryRoutes from "../modules/inventory/inventory.routes";
import productsRoutes from "../modules/products/routes/products.routes";
import purchasesRoutes from "../modules/purchases/purchases.routes";
import promotionsRoutes from "../modules/promotions/promotions.routes";
import salesRoutes from "../modules/sales/sales.routes";
import payosWebhookRoutes from "../modules/sales/payos-webhook.routes";
import vendorReturnsRoutes from "../modules/vendor-returns/vendor-returns.routes";
import uploadRouter from "./upload.routes";
import notificationRoutes from "../modules/notifications/notifications.routes";
import dashboardRoutes from "../modules/dashboard/dashboard.routes";
import hrRoutes from "../modules/hr/hr.routes";

const router = Router();

router.use("/auth", authRoutes);
router.use("/dashboard", dashboardRoutes);
router.use("/hr", hrRoutes);
router.use("/notifications", notificationRoutes);
router.use("/admin", adminRoutes);
router.use("/businesses/payment-settings", bankSettingsRoutes);
router.use("/businesses", businessRoutes);
router.use("/business-data", businessDataRoutes);
router.use("/ai-insights", aiInsightRoutes);
router.use("/assistant", assistantRoutes);
router.use("/categories", categoriesRoutes);
router.use("/cash-shifts", cashShiftsRoutes);
router.use("/cashbook", cashbookRoutes);
router.use("/customer-returns", customerReturnsRoutes);
router.use("/inventory", inventoryRoutes);
router.use("/products", productsRoutes);
router.use("/purchases", purchasesRoutes);
router.use("/promotions", promotionsRoutes);
router.use("/sales", salesRoutes);
router.use("/payments/payos/webhook", payosWebhookRoutes);
router.use("/vendor-returns", vendorReturnsRoutes);
router.use("/upload", uploadRouter);

router.get("/health", (req, res) => {
  res.json({
    status: "OK",
    version: "hmmm... it works?"
  });
});

export default router;

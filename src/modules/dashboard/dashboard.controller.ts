import type { Request, Response } from "express";

import { dashboardService } from "./dashboard.service";

export class DashboardController {
  async getOwnerDashboard(req: Request, res: Response) {
    const businessId = String(res.locals.businessId);
    const period = typeof req.query.period === "string" ? req.query.period : "30d";
    const data = await dashboardService.getOwnerMetrics(businessId, period);
    res.json(data);
  }

  async getStaffDashboard(req: Request, res: Response) {
    const businessId = String(res.locals.businessId);
    const userId = String(res.locals.userId ?? req.identity?.id);
    const data = await dashboardService.getStaffMetrics(businessId, userId);
    res.json(data);
  }
}

export const dashboardController = new DashboardController();

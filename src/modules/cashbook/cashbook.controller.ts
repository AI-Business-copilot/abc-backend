import type { Request, Response } from "express";

import { cashbookService } from "./cashbook.service";

export class CashbookController {
  async vouchers(req: Request, res: Response) {
    return res.json(await cashbookService.listVouchers(
      String(res.locals.businessId),
      req.query as Record<string, unknown>,
    ));
  }

  async createVoucher(req: Request, res: Response) {
    return res.status(201).json(await cashbookService.createVoucher(
      String(res.locals.businessId),
      String(res.locals.userId ?? req.identity?.id ?? ""),
      req.body ?? {},
    ));
  }

  async meta(_req: Request, res: Response) {
    return res.json(await cashbookService.listMeta(String(res.locals.businessId)));
  }

  async addCategory(req: Request, res: Response) {
    return res.status(201).json(await cashbookService.addCategory(
      String(res.locals.businessId),
      req.body ?? {},
    ));
  }

  async addRecipient(req: Request, res: Response) {
    return res.status(201).json(await cashbookService.addRecipient(
      String(res.locals.businessId),
      req.body ?? {},
    ));
  }
}

export const cashbookController = new CashbookController();

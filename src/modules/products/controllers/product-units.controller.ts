import { Request, Response } from "express";

import { canReadFinance } from "../../../shared/finance/finance-access";
import { ProductUnitsService } from "../services/product-units.service";

const service = new ProductUnitsService();

const fail = (res: Response, err: any) => {
  console.error(err);
  return res.status(err.status || err.statusCode || 500).json({ message: err.message || "Lỗi hệ thống" });
};

export class ProductUnitsController {
  async list(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await service.list(businessId, String(req.params.templateId));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async create(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await service.create(businessId, String(req.params.templateId), req.body ?? {});
      return res.status(201).json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async update(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await service.update(businessId, String(req.params.unitId), req.body ?? {});
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async remove(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await service.remove(businessId, String(req.params.unitId));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async setVariants(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await service.setVariants(
        businessId,
        String(req.params.templateId),
        String(req.params.unitId),
        req.body?.variantIds,
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async updateVariantUnit(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await service.updateVariantUnit(
        businessId,
        String(req.params.variantUnitId),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async resolveBarcode(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await service.resolveBarcode(businessId, req.params.code, canReadFinance(res.locals));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }
}

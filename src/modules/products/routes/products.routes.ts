// src/modules/products/routes/products.routes.ts
import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";

import { requireBusinessScope } from "../../../shared/auth/business-scope.middleware";
import { requirePermission } from "../../../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../../../shared/auth/supabase-auth.middleware";
import { HttpError } from "../../../shared/http/http-error";
import { AttributesController } from "../controllers/attributes.controller";
import { ProductExcelController } from "../controllers/product-excel.controller";
import { ProductListController } from "../controllers/product-list.controller";
import { ProductTemplatesController } from "../controllers/product-templates.controller";
import { ProductUnitsController } from "../controllers/product-units.controller";
import { ProductVariantsController } from "../controllers/product-variants.controller";
import sellingPriceRoutes from "./selling-price.routes";

const router = Router();
const templatesCtrl = new ProductTemplatesController();
const attrsCtrl = new AttributesController();
const variantsCtrl = new ProductVariantsController();
const unitsCtrl = new ProductUnitsController();
const listCtrl = new ProductListController();
const excelCtrl = new ProductExcelController();

// File Excel san pham: nho, chi mot file, chi vai truong anh xa.
const uploadWorkbook = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 4, fieldSize: 8192 },
}).single("file");
const workbook = (req: Request, res: Response, next: NextFunction) => {
  uploadWorkbook(req, res, (error: unknown) => {
    if (error) {
      return next(error instanceof multer.MulterError ? new HttpError(400, "Chọn một file tối đa 5 MB.") : error);
    }
    if (!req.file || !/\.(xlsx|csv)$/i.test(req.file.originalname)) {
      return next(new HttpError(400, "Chọn file Excel .xlsx hoặc CSV UTF-8."));
    }
    next();
  });
};

// Mọi endpoint sản phẩm đều phải đăng nhập và chỉ thao tác trên cửa hàng của chính mình.
router.use(requireSupabaseIdentity);
router.use(requireBusinessScope);
router.use(sellingPriceRoutes);

router.get("/list", requirePermission("products.read"), listCtrl.list.bind(listCtrl));

// P2: xuat/nhap Excel san pham, bien the va don vi quy doi.
router.get("/excel/export", requirePermission("products.read"), requirePermission("finance.read"), excelCtrl.export.bind(excelCtrl));
router.post("/excel/import/preview", requirePermission("products.manage"), workbook, excelCtrl.preview.bind(excelCtrl));
router.post("/excel/import/confirm", requirePermission("products.manage"), workbook, excelCtrl.confirm.bind(excelCtrl));
// P3: xuat/nhap danh sách kệ/gán vị trí
router.get("/excel/shelf/export", requirePermission("products.read"), excelCtrl.exportShelf.bind(excelCtrl));
router.post("/excel/shelf/import/preview", requirePermission("products.manage"), workbook, excelCtrl.importShelf.bind(excelCtrl));
router.post("/excel/shelf/import/confirm", requirePermission("products.manage"), workbook, excelCtrl.importShelf.bind(excelCtrl));

router.get("/templates", requirePermission("products.read"), templatesCtrl.list.bind(templatesCtrl));
router.post("/templates", requirePermission("products.manage"), templatesCtrl.create.bind(templatesCtrl));
router.get("/templates/:id", requirePermission("products.read"), templatesCtrl.getById.bind(templatesCtrl));
router.patch("/templates/:id", requirePermission("products.manage"), templatesCtrl.update.bind(templatesCtrl));
router.delete("/templates/:id", requirePermission("products.manage"), templatesCtrl.delete.bind(templatesCtrl));

router.get("/attributes", requirePermission("products.read"), attrsCtrl.list.bind(attrsCtrl));
router.post("/attributes", requirePermission("products.manage"), attrsCtrl.create.bind(attrsCtrl));
router.post("/attributes/values", requirePermission("products.manage"), attrsCtrl.addValue.bind(attrsCtrl));
router.patch("/attributes/values/:id", requirePermission("products.manage"), attrsCtrl.updateValue.bind(attrsCtrl));
router.delete("/attributes/values/:id", requirePermission("products.manage"), attrsCtrl.removeValue.bind(attrsCtrl));
router.get("/attributes/:id", requirePermission("products.read"), attrsCtrl.getById.bind(attrsCtrl));
router.patch("/attributes/:id", requirePermission("products.manage"), attrsCtrl.update.bind(attrsCtrl));
router.delete("/attributes/:id", requirePermission("products.manage"), attrsCtrl.remove.bind(attrsCtrl));

router.post(
  "/templates/:templateId/variants/generate",
  requirePermission("products.manage"),
  variantsCtrl.generate.bind(variantsCtrl),
);
router.patch(
  "/templates/:templateId/variants/bulk",
  requirePermission("products.manage"),
  variantsCtrl.bulkUpdate.bind(variantsCtrl),
);

// P1: don vi quy doi va barcode theo don vi. Ma vach quet duoc o bat ky dau: tem lo,
// tem don vi (thung/hop) hay tem bien the.
router.get("/barcode/:code", requirePermission("products.read"), unitsCtrl.resolveBarcode.bind(unitsCtrl));
router.get("/templates/:templateId/units", requirePermission("products.read"), unitsCtrl.list.bind(unitsCtrl));
router.post("/templates/:templateId/units", requirePermission("products.manage"), unitsCtrl.create.bind(unitsCtrl));
router.put(
  "/templates/:templateId/units/:unitId/variants",
  requirePermission("products.manage"),
  unitsCtrl.setVariants.bind(unitsCtrl),
);
router.patch("/units/:unitId", requirePermission("products.manage"), unitsCtrl.update.bind(unitsCtrl));
router.delete("/units/:unitId", requirePermission("products.manage"), unitsCtrl.remove.bind(unitsCtrl));
router.patch(
  "/variant-units/:variantUnitId",
  requirePermission("products.manage"),
  unitsCtrl.updateVariantUnit.bind(unitsCtrl),
);

export default router;

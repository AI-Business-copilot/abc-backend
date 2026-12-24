import { Router, type Request, type Response } from "express";

import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { requirePermission } from "../../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { purchasesService } from "./purchases.service";
import { purchasesReorderService } from "./purchases-reorder.service";
import { purchasesWriteService } from "./purchases-write.service";
import { purchasesReceivingService } from "./purchases-receiving.service";
import { purchasesLifecycleService } from "./purchases-lifecycle.service";
import { purchasesCorrectionService } from "./purchases-correction.service";
import { purchasesPaymentsService } from "./purchases-payments.service";
import { purchasesDraftsService } from "./purchases-drafts.service";
import { supplierProductsService } from "./supplier-products.service";
import supplierImportRoutes from "./supplier-import.routes";
import { lookupSupplierTax } from "./supplier-tax.service";
import { requirePurchasePolicySchema } from "./purchase-policy-schema";
import { listReceiptPhotos, uploadReceiptPhotos } from "./receipt-photos";
import { requireSupplierLedger } from "./supplier-debt";
import { supplierStatementService } from "./supplier-statement.service";
import { uploadPaymentEvidence, savePaymentEvidence, cleanPaymentEvidence, paymentEvidenceUrls } from "./payment-evidence";
import { ownerActor } from "./purchases-transaction";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { object } from "./purchases.input";
import { HttpError } from "../../shared/http/http-error";

const router = Router();
router.use(requireSupabaseIdentity, requireBusinessScope, requirePermission("inventory.read"));
// These responses contain purchase costs, payments and supplier debt.
router.use(requirePermission("finance.read"));
router.use(async (req, _res, next) => {
  try {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) { await requirePurchasePolicySchema(); await requireSupplierLedger(); }
    next();
  } catch (error) { next(error); }
});
router.use(supplierImportRoutes);
router.get("/suppliers/tax-lookup", requirePermission("inventory.receive"), async (req, res) => {
  res.json(await lookupSupplierTax(req.query.taxCode));
});

router.get("/orders", async (req: Request, res: Response) => {
  res.json(await purchasesService.listOrders(String(res.locals.businessId), req.query));
});
router.get("/orders/reorder-candidates", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesReorderService.candidates(String(res.locals.businessId), req.query));
});
router.get("/orders/:id/reorder-preview", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesReorderService.preview(String(res.locals.businessId), String(req.params.id)));
});
router.get("/orders/:id", async (req: Request, res: Response) => {
  res.json(await purchasesService.getOrder(String(res.locals.businessId), String(req.params.id)));
});
router.get("/receipts", async (req: Request, res: Response) => {
  res.json(await purchasesService.listReceipts(String(res.locals.businessId), req.query));
});
router.get("/receipts/:id", async (req: Request, res: Response) => {
  res.json(await purchasesService.getReceipt(String(res.locals.businessId), String(req.params.id)));
});
router.get("/receipts/:id/photos", async (req, res) => {
  res.json(await listReceiptPhotos(String(res.locals.businessId), String(req.params.id)));
});
router.get("/suppliers", async (req: Request, res: Response) => {
  res.json(await purchasesService.listSuppliers(String(res.locals.businessId), req.query));
});

router.post("/suppliers", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.status(201).json(await purchasesWriteService.createSupplier(String(res.locals.businessId), req.body, req.identity!.id));
});
router.patch("/suppliers/:id", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesWriteService.updateSupplier(String(res.locals.businessId), String(req.params.id), req.body, req.identity!.id));
});
router.get("/suppliers/:id/products", async (req: Request, res: Response) => {
  res.json(await supplierProductsService.list(String(res.locals.businessId), String(req.params.id), req.query));
});
router.put("/suppliers/:id/products", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await supplierProductsService.save(String(res.locals.businessId), String(req.params.id), req.body));
});
router.delete("/suppliers/:id/products/:variantId", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await supplierProductsService.remove(String(res.locals.businessId), String(req.params.id), String(req.params.variantId)));
});
router.get("/suppliers/:id/return-policies", async (req: Request, res: Response) => {
  res.json(await purchasesService.returnPolicies(String(res.locals.businessId), String(req.params.id)));
});
router.put("/suppliers/:id/return-policies", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesWriteService.saveReturnPolicies(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body));
});
router.post("/orders", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.status(201).json(await purchasesWriteService.createOrder(String(res.locals.businessId), req.identity!.id, req.body));
});
router.post("/orders/:id/receipts", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.status(201).json(await purchasesWriteService.receiveOrder(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body));
});
router.patch("/receipts/:id/payment", requirePermission("inventory.receive"), (req, res, next) => {
  if (req.is("multipart/form-data")) uploadPaymentEvidence(req, res, next); else next();
}, async (req: Request, res: Response) => {
  const businessId = String(res.locals.businessId);
  await ownerActor(prisma, businessId, req.identity!.id);
  let body = req.body;
  if (req.is("multipart/form-data")) {
    try { body = JSON.parse(String(req.body.payload)); } catch { throw new HttpError(400, "payload thanh toán không hợp lệ."); }
  }
  const payload = object(body), requestId = String(payload.paymentRequestId ?? "");
  const photos = await savePaymentEvidence(businessId, requestId, (req.files as Express.Multer.File[] | undefined) ?? []);
  try { res.json(await purchasesWriteService.updatePayment(businessId, req.identity!.id, String(req.params.id), payload, photos)); }
  finally { await cleanPaymentEvidence(businessId, requestId, photos); }
});
router.get("/payments/:id/evidence", async (req, res) => { res.json(await paymentEvidenceUrls(String(res.locals.businessId), String(req.params.id))); });
router.post("/payments/:id/reverse", requirePermission("inventory.receive"), async (req, res) => { res.json(await purchasesPaymentsService.reverse(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body)); });
router.get("/suppliers/:id/statement", async (req, res) => { res.json(await supplierStatementService.get(String(res.locals.businessId), String(req.params.id))); });
router.post("/suppliers/:id/credit-transfers", requirePermission("inventory.receive"), async (req, res) => { res.json(await supplierStatementService.transfer(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body)); });
router.post("/suppliers/:id/link-return", requirePermission("inventory.receive"), async (req, res) => { res.json(await supplierStatementService.linkReturn(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body)); });

router.patch("/orders/:id", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesLifecycleService.updateOrder(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body));
});
router.post("/orders/:id/confirm", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesLifecycleService.confirmDraft(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body));
});
router.post("/orders/:id/cancel", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesLifecycleService.finishOrder(String(res.locals.businessId), req.identity!.id, String(req.params.id), "cancel", req.body));
});
router.post("/orders/:id/receiving-limit", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesReceivingService.extend(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body));
});
router.post("/orders/:id/close", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesLifecycleService.finishOrder(String(res.locals.businessId), req.identity!.id, String(req.params.id), "close", req.body));
});
router.get("/suppliers/:id/debt-reconciliation", async (req: Request, res: Response) => {
  res.json(await purchasesLifecycleService.reconcileDebt(String(res.locals.businessId), req.identity!.id, String(req.params.id)));
});
router.post("/suppliers/:id/debt-reconciliation", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesLifecycleService.reconcileDebt(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body));
});
router.patch("/receipts/:id/items/:itemId/return-terms", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesWriteService.updateReturnTerms(String(res.locals.businessId), String(req.params.id), String(req.params.itemId), req.body));
});
router.patch("/receipts/:id/items", requirePermission("inventory.receive"), requirePermission("inventory.adjust"), async (req: Request, res: Response) => {
  res.json(await purchasesCorrectionService.correctReceipt(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body));
});
router.post("/cash-shifts", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.json(await purchasesPaymentsService.openShift(String(res.locals.businessId), req.identity!.id, req.body ?? {}));
});
router.get("/cash-shifts/current", async (req: Request, res: Response) => {
  res.json(await purchasesPaymentsService.getOpenShift(String(res.locals.businessId), req.identity!.id));
});
router.get("/receipts/:id/payments", async (req: Request, res: Response) => {
  res.json(await purchasesPaymentsService.history(String(res.locals.businessId), String(req.params.id)));
});
router.post("/orders/:id/receipt-drafts", requirePermission("inventory.receive"), async (req: Request, res: Response) => {
  res.status(201).json(await purchasesDraftsService.preview(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body));
});
router.post("/orders/:id/receipt-drafts/confirm", requirePermission("inventory.receive"), (req, res, next) => {
  if (req.is("multipart/form-data")) uploadReceiptPhotos(req, res, next);
  else next();
}, async (req: Request, res: Response) => {
  res.status(201).json(await purchasesDraftsService.confirm(String(res.locals.businessId), req.identity!.id, String(req.params.id), req.body, req.files as Express.Multer.File[] | undefined));
});

export default router;

import { Router } from "express";

import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { requireAnyPermission, requirePermission } from "../../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { requireMultipart, uploadExcelWorkbook, uploadImages, uploadImagesIfMultipart, uploadLotDocuments } from "../../shared/http/upload.middleware";
import { InventoryController } from "./inventory.controller";

const router = Router();
const controller = new InventoryController();

router.use(requireSupabaseIdentity);
router.use(requireBusinessScope);

router.get("/opening-sheets", requirePermission("inventory.read"), controller.listSheets.bind(controller));
router.get("/opening-sheets/next-code", requirePermission("inventory.read"), controller.nextCode.bind(controller));
router.get("/opening-sheets/:id", requirePermission("inventory.read"), controller.getSheet.bind(controller));
router.post("/opening-sheets", requirePermission("inventory.receive"), controller.createSheet.bind(controller));
// Nhap Excel chi tao phieu nhap (tru khi client gui apply=true) de nguoi dung xem lai.
router.post(
  "/opening-sheets/import",
  requirePermission("inventory.receive"),
  uploadExcelWorkbook,
  controller.importSheet.bind(controller),
);
router.patch("/opening-sheets/:id", requirePermission("inventory.receive"), controller.updateSheet.bind(controller));
router.put("/opening-sheets/:id", requirePermission("inventory.receive"), controller.updateSheet.bind(controller));
router.post("/opening-sheets/:id/apply", requirePermission("inventory.receive"), controller.applySheet.bind(controller));
router.delete("/opening-sheets/:id", requirePermission("inventory.receive"), controller.removeSheet.bind(controller));

// P5: chứng từ đính kèm lô nạp tồn (metadata + file ảnh/PDF).
router.get("/opening-sheets/:id/documents", requirePermission("inventory.read"), controller.listSheetDocuments.bind(controller));
router.post(
  "/opening-sheets/:id/documents",
  requirePermission("inventory.receive"),
  requireMultipart,
  uploadLotDocuments,
  controller.uploadSheetDocuments.bind(controller),
);
router.delete(
  "/opening-sheet-documents/:documentId",
  requirePermission("inventory.receive"),
  controller.removeSheetDocument.bind(controller),
);

router.get("/variants", requirePermission("inventory.read"), controller.variants.bind(controller));
router.get("/variants/:variantId/lots", requirePermission("inventory.read"), controller.getVariantLots.bind(controller));
router.get("/lots", requirePermission("inventory.read"), controller.lots.bind(controller));
router.get("/ledger", requirePermission("inventory.read"), controller.ledger.bind(controller));

// F07: Stock Audit endpoints
router.post("/audits", requirePermission("inventory.audit.create"), controller.createAudit.bind(controller));
router.get("/audits", requirePermission("inventory.read"), controller.listAudits.bind(controller));
router.get("/audits/:id", requirePermission("inventory.read"), controller.getAudit.bind(controller));

// Owner: the lifecycle of an audit. A draft can be deleted, a running audit can only be cancelled.
router.patch("/audits/:id/start", requirePermission("inventory.audit.create"), controller.startAudit.bind(controller));
router.patch("/audits/:id/cancel", requirePermission("inventory.audit.create"), controller.cancelAudit.bind(controller));
router.delete("/audits/:id", requirePermission("inventory.audit.create"), controller.deleteAudit.bind(controller));
router.delete("/audits/:id/items/:itemId", requirePermission("inventory.audit.create"), controller.deleteAuditItem.bind(controller));

// Owner: add employee + variant + lot rows, and reassign an item to another employee
router.post("/audits/:id/items/assign", requirePermission("inventory.audit.create"), controller.addAuditItems.bind(controller));
// Owner: put the same two people on many rows at once, for the audits that cover the whole shop.
router.patch("/audits/:id/items/assign", requirePermission("inventory.audit.create"), controller.reassignAuditItems.bind(controller));
router.patch("/audits/:id/items/:itemId/assign", requirePermission("inventory.audit.create"), controller.reassignAuditItem.bind(controller));

router.post("/audits/:id/items", requirePermission("inventory.audit.count"), controller.recordCount.bind(controller));
// The count can carry evidence photos of the broken goods, so the body may be multipart.
router.patch(
  "/audits/:id/items/:itemId",
  requirePermission("inventory.audit.count"),
  uploadImagesIfMultipart,
  controller.updateCount.bind(controller),
);
router.get("/audits/:id/items", requirePermission("inventory.read"), controller.getAuditItems.bind(controller));
router.get("/audits/:id/items/:itemId", requirePermission("inventory.read"), controller.getAuditItem.bind(controller));
// F07: the history of one row. Only the owner reads it; the service refuses everyone else.
router.get("/audits/:id/items/:itemId/history", requirePermission("inventory.read"), controller.getAuditItemHistory.bind(controller));

// F07: evidence photos of one counter's count. View only; they are written with the count.
router.get(
  "/audits/:id/items/:itemId/counts/:countId/images",
  requirePermission("inventory.read"),
  controller.listAuditCountImages.bind(controller),
);
router.get(
  "/audit-count-images/:imageId",
  requirePermission("inventory.read"),
  controller.getAuditCountImage.bind(controller),
);

// F07: Item-level submission and approval (new per-item workflow)
router.post("/audits/:id/items/:itemId/submit", requirePermission("inventory.audit.submit_item"), controller.submitAuditItem.bind(controller));
router.patch("/audits/:id/items/:itemId/approve", requirePermission("inventory.audit.approve_item"), controller.approveAuditItem.bind(controller));
router.patch("/audits/:id/items/:itemId/reject", requirePermission("inventory.audit.approve_item"), controller.rejectAuditItem.bind(controller));
// Owner: the two counters disagree, so the row goes back to both of them for another count.
router.patch("/audits/:id/items/:itemId/recount", requirePermission("inventory.audit.approve_item"), controller.requestRecount.bind(controller));

router.patch("/audits/:id/approve", requirePermission("inventory.audit.approve"), controller.approveAudit.bind(controller));
router.patch("/audits/:id/apply", requirePermission("inventory.audit.apply"), controller.applyAudit.bind(controller));

// F08: Lot Tracking & Scrap Management endpoints
router.get("/lots/expiring", requirePermission("inventory.lot.read"), controller.getExpiringLots.bind(controller));
// Expired and unsellable lots still in stock. Declared before /lots/:id so "attention" is not read as an id.
router.get("/lots/attention", requirePermission("inventory.lot.read"), controller.getLotAttention.bind(controller));
// F07: the lot item a scanned label points at. The code sits on the lot item, so a scan names
// exactly one audit row. The path is under /lot-items so it cannot be caught by /lots/:id.
// The current handling of several lot items at once (?ids=a,b), for the owner's near-expiry alerts.
router.get("/lot-items/handling", requirePermission("inventory.lot.read"), controller.lotItemsHandling.bind(controller));
router.get("/lot-items/barcode/:barcode", requirePermission("inventory.read"), controller.getLotItemByBarcode.bind(controller));
router.get("/lots/:id", requirePermission("inventory.lot.read"), controller.getLot.bind(controller));
router.post("/lots/:lotId/items/:itemId/quarantine", requirePermission("inventory.scrap.create"), controller.quarantineLot.bind(controller));
// Every quarantine confirmation of a lot item, and its handling at the mark (return terms, quarantine progress, next step).
router.get("/lots/:lotId/items/:itemId/quarantine", requirePermission("inventory.lot.read"), controller.quarantineHistory.bind(controller));
router.get("/lots/:lotId/items/:itemId/handling", requirePermission("inventory.lot.read"), controller.lotItemHandling.bind(controller));

// Hàng không theo lô thì cách ly ở cấp SKU. Bỏ cách ly khi kiểm tra lại thấy hàng còn dùng được.
router.post("/variants/:variantId/quarantine", requirePermission("inventory.scrap.create"), controller.quarantineVariant.bind(controller));
router.delete("/variants/:variantId/quarantine", requirePermission("inventory.scrap.create"), controller.releaseVariantQuarantine.bind(controller));
router.get("/variants/:variantId/quarantine", requirePermission("inventory.lot.read"), controller.getVariantQuarantine.bind(controller));

// F08: the shelves and the positions on them. Reading the shelves is part of the lot list,
// so it needs the same permission as reading the lots.
router.get("/shelves", requirePermission("inventory.lot.read"), controller.listShelves.bind(controller));
router.post("/shelves", requirePermission("inventory.shelf.manage"), controller.createShelf.bind(controller));
router.patch("/shelves/:id", requirePermission("inventory.shelf.manage"), controller.updateShelf.bind(controller));
router.delete("/shelves/:id", requirePermission("inventory.shelf.manage"), controller.removeShelf.bind(controller));
router.post("/shelves/:id/cells", requirePermission("inventory.shelf.manage"), controller.createShelfCell.bind(controller));
router.patch("/shelves/cells/:cellId", requirePermission("inventory.shelf.manage"), controller.updateShelfCell.bind(controller));
router.delete("/shelves/cells/:cellId", requirePermission("inventory.shelf.manage"), controller.removeShelfCell.bind(controller));

// F08: put a lot item on a shelf. The cell is created when it does not exist yet.
// Putting goods on a shelf is a floor job, so the Owner can do it too. It is not part of the
// scrap order: the owner who files a scrap order does not put the goods on a shelf.
router.patch(
  "/lots/:lotId/items/:itemId/shelf",
  requireAnyPermission("inventory.shelf.manage", "inventory.scrap.create"),
  controller.assignLotItemShelf.bind(controller),
);

// F08: the Owner hands a lot to one employee, who then files the scrap order. The
// photos have to come from the person in front of the goods, so the Owner gives the work away
// instead of doing it himself. A lot nobody was given can still be scrapped by any employee.
router.patch(
  "/lots/:lotId/items/:itemId/scrap-task",
  requirePermission("inventory.scrap.assign"),
  controller.assignScrapTask.bind(controller),
);
router.delete(
  "/lots/:lotId/items/:itemId/scrap-task",
  requirePermission("inventory.scrap.assign"),
  controller.unassignScrapTask.bind(controller),
);

router.post(
  "/scrap-orders",
  requirePermission("inventory.scrap.create"),
  requireMultipart,
  uploadImages,
  controller.createScrapOrder.bind(controller),
);
router.get("/scrap-orders", requirePermission("inventory.lot.read"), controller.getScrapOrders.bind(controller));
router.get("/scrap-orders/:id", requirePermission("inventory.lot.read"), controller.getScrapOrder.bind(controller));
router.patch("/scrap-orders/:id", requirePermission("inventory.scrap.create"), controller.updateScrapOrder.bind(controller));
router.delete("/scrap-orders/:id", requirePermission("inventory.scrap.create"), controller.deleteScrapOrder.bind(controller));
router.patch("/scrap-orders/:id/count", requirePermission("inventory.scrap.create"), requireMultipart, uploadImages, controller.recordScrapCount.bind(controller));
router.patch("/scrap-orders/:id/second-counter/respond", requirePermission("inventory.scrap.create"), controller.respondScrapSecondCounter.bind(controller));
router.post("/scrap-orders/:id/second-counter/volunteer", requirePermission("inventory.scrap.create"), controller.volunteerScrapSecondCounter.bind(controller));
router.patch("/scrap-orders/:id/second-counter", requirePermission("inventory.scrap.assign"), controller.assignScrapSecondCounter.bind(controller));
router.patch("/scrap-orders/:id/approve", requirePermission("inventory.scrap.approve"), controller.approveScrapOrder.bind(controller));
router.patch("/scrap-orders/:id/reject", requirePermission("inventory.scrap.approve"), controller.rejectScrapOrder.bind(controller));
router.patch("/scrap-orders/:id/cancel", requirePermission("inventory.scrap.approve"), controller.cancelScrapOrder.bind(controller));
router.get("/scrap-statistics", requirePermission("inventory.lot.read"), controller.getScrapStatistics.bind(controller));

// F08: the disposal dossier for the tax file (Nghị định 320/2025/NĐ-CP).
router.patch("/scrap-orders/:id/dossier", requirePermission("inventory.scrap.create"), controller.recordScrapDossier.bind(controller));
router.patch("/scrap-orders/:id/confirm-disposal", requirePermission("inventory.scrap.approve"), controller.confirmScrapDisposal.bind(controller));
router.get("/scrap-orders/:id/dossier-report", requirePermission("inventory.lot.read"), controller.getScrapDossierReport.bind(controller));

// F08: scrap order evidence images. View only; images are created with the scrap order and cannot be changed afterward.
router.get("/scrap-orders/:id/images", requirePermission("inventory.lot.read"), controller.listScrapImages.bind(controller));
router.get("/scrap-order-images/:imageId", requirePermission("inventory.lot.read"), controller.getScrapImage.bind(controller));

export default router;

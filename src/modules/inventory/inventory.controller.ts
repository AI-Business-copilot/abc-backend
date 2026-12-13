import type { Request, Response } from "express";

import { canReadFinance } from "../../shared/finance/finance-access";
import { HttpError } from "../../shared/http/http-error";
import { inventoryService, auditService } from "./inventory.service";
import { LotService } from "./services/lot.service";
import { ScrapService } from "./services/scrap.service";
import { scrapTaskService } from "./services/scrap-task.service";
import { ScrapImageService } from "./services/scrap-image.service";
import { AuditImageService } from "./services/audit-image.service";
import { LotStatusService } from "./services/lot-status.service";
import { shelfService } from "./services/shelf.service";
import { openingStockDocumentService } from "./services/opening-stock-document.service";
import { importOpeningStockWorkbook } from "./services/opening-stock-import.service";

const fail = (res: Response, err: any) => {
  console.error(err);
  return res.status(err.status || err.statusCode || 500).json({ message: err.message || "Lỗi hệ thống" });
};

const authUserId = (req: Request) => String(req.identity?.id || "");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** users.id and business role set by requireBusinessScope. Used for the F08 role and ownership rules. */
const actorOf = (res: Response) => ({
  userId: String(res.locals.userId || ""),
  role: String(res.locals.businessRole || ""),
});

const lotService = new LotService(new LotStatusService());
const scrapService = new ScrapService();
const scrapImageService = new ScrapImageService();
const auditImageService = new AuditImageService();

export class InventoryController {
  async listSheets(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await inventoryService.listSheets(
        businessId,
        {
          search: String(req.query.search || ""),
          status: String(req.query.status || ""),
          month: String(req.query.month || ""),
          page: Number(req.query.page) || 1,
          pageSize: Number(req.query.pageSize) || 5,
        },
        canReadFinance(res.locals),
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getSheet(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 3));
      const offset = Math.max(0, Number(req.query.offset) || 0);
      const result = await inventoryService.getSheet(
        businessId,
        String(req.params.id),
        limit,
        offset,
        canReadFinance(res.locals),
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async listSheetDocuments(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await openingStockDocumentService.list(businessId, String(req.params.id));
      return res.json({ items: result });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async uploadSheetDocuments(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const userId = String(res.locals.userId || "");
      const files = (req.files as Express.Multer.File[] | undefined)?.map((file) => ({
        buffer: file.buffer,
        originalname: file.originalname,
      }));
      const result = await openingStockDocumentService.upload(
        businessId,
        String(req.params.id),
        userId,
        files,
        req.body ?? {},
      );
      return res.status(201).json({ items: result });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async removeSheetDocument(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await openingStockDocumentService.remove(businessId, String(req.params.documentId));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async nextCode(_req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      return res.json(await inventoryService.getNextCode(businessId));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async createSheet(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await inventoryService.createSheet(businessId, authUserId(req), req.body ?? {}, canReadFinance(res.locals));
      return res.status(201).json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async importSheet(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      if (!req.file) throw new HttpError(400, "Chọn file Excel .xlsx để nhập tồn đầu kỳ.");
      const apply = req.body?.apply === true || req.body?.apply === "true" || req.body?.apply === "1";
      const note = typeof req.body?.note === "string" ? req.body.note : undefined;
      const result = await importOpeningStockWorkbook({
        businessId,
        authUserId: authUserId(req),
        file: req.file,
        apply,
        note,
        finance: canReadFinance(res.locals),
      });
      return res.status(201).json(result);
    } catch (err: unknown) {
      return fail(res, err);
    }
  }

  async updateSheet(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await inventoryService.updateSheet(
        businessId,
        authUserId(req),
        String(req.params.id),
        req.body ?? {},
        canReadFinance(res.locals),
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async applySheet(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await inventoryService.applySheet(businessId, authUserId(req), String(req.params.id), canReadFinance(res.locals));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async removeSheet(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await inventoryService.removeSheet(businessId, String(req.params.id));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async variants(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await inventoryService.searchVariants(
        businessId,
        {
          search: String(req.query.search || ""),
          categoryId: String(req.query.categoryId || ""),
          limit: Number(req.query.limit) || 20,
          includeCategories: req.query.includeCategories !== "false",
          pricedOnly: req.query.pricedOnly === "true",
        },
        canReadFinance(res.locals),
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async lots(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await inventoryService.getLots(businessId, String(req.query.variantId || ""));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getVariantLots(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const variantId = String(req.params.variantId || "");
      const result = await inventoryService.getLots(businessId, variantId);
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async ledger(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await inventoryService.ledger(
        businessId,
        {
          search: String(req.query.search || ""),
          type: String(req.query.type || ""),
          from: String(req.query.from || ""),
          to: String(req.query.to || ""),
          page: Number(req.query.page) || 1,
          pageSize: Number(req.query.pageSize) || 20,
        },
        canReadFinance(res.locals),
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  // F07: Stock Audit endpoints
  async createAudit(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.createAudit(businessId, authUserId(req), req.body ?? {});
      return res.status(201).json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async listAudits(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.listAudits(businessId, {
        status: String(req.query.status || ""),
        page: Number(req.query.page) || 1,
        pageSize: Number(req.query.pageSize) || 10,
        authUserId: authUserId(req),
      });
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getAudit(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.getAudit(businessId, authUserId(req), String(req.params.id));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Owner: start the counting of a draft. The SKUs are locked from this moment on. */
  async startAudit(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.startAudit(businessId, authUserId(req), String(req.params.id));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Owner: cancel a running audit. The SKUs are freed again. */
  async cancelAudit(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.cancelAudit(businessId, authUserId(req), String(req.params.id));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Owner: delete a draft. A running audit can only be cancelled. */
  async deleteAudit(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      await auditService.deleteAudit(businessId, authUserId(req), String(req.params.id));
      return res.status(204).send();
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Owner: remove one row from a draft. */
  async deleteAuditItem(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      await auditService.deleteAuditItem(
        businessId,
        authUserId(req),
        String(req.params.id),
        String(req.params.itemId),
      );
      return res.status(204).send();
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async recordCount(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.recordCount(
        businessId,
        authUserId(req),
        String(req.params.id),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async addAuditItems(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.addAuditItems(
        businessId,
        authUserId(req),
        String(req.params.id),
        req.body ?? {},
      );
      return res.status(201).json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async reassignAuditItem(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.reassignAuditItem(
        businessId,
        authUserId(req),
        String(req.params.id),
        String(req.params.itemId),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Owner: put the same two people on many rows at once. */
  async reassignAuditItems(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.reassignAuditItems(
        businessId,
        authUserId(req),
        String(req.params.id),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async updateCount(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.updateCount(
        businessId,
        authUserId(req),
        String(req.params.id),
        String(req.params.itemId),
        req.body ?? {},
        req.files as Express.Multer.File[] | undefined,
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async submitAuditItem(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.submitAuditItem(
        businessId,
        authUserId(req),
        String(req.params.id),
        String(req.params.itemId),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getAuditItem(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.getAuditItem(
        businessId,
        authUserId(req),
        String(req.params.id),
        String(req.params.itemId),
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async approveAuditItem(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.approveAuditItem(
        businessId,
        authUserId(req),
        String(req.params.id),
        String(req.params.itemId),
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async rejectAuditItem(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.rejectAuditItem(
        businessId,
        authUserId(req),
        String(req.params.id),
        String(req.params.itemId),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async requestRecount(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.requestRecount(
        businessId,
        authUserId(req),
        String(req.params.id),
        String(req.params.itemId),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getAuditItems(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.getAuditItems(
        businessId,
        authUserId(req),
        String(req.params.id),
        {
          page: Number(req.query.page) || 1,
          pageSize: Number(req.query.pageSize) || 20,
          mine: String(req.query.mine || "") === "true",
        },
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async approveAudit(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.approveAudit(businessId, authUserId(req), String(req.params.id));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async applyAudit(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await auditService.applyAudit(businessId, authUserId(req), String(req.params.id));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  // F08: the shelves and the positions on them.

  async listShelves(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      return res.json(await shelfService.list(businessId));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async createShelf(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await shelfService.create(businessId, req.body ?? {});
      return res.status(201).json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async updateShelf(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await shelfService.update(businessId, String(req.params.id), req.body ?? {});
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async removeShelf(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      await shelfService.remove(businessId, String(req.params.id));
      return res.status(204).send();
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async createShelfCell(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await shelfService.createCell(
        businessId,
        String(req.params.id),
        req.body ?? {},
      );
      return res.status(201).json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async updateShelfCell(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await shelfService.updateCell(
        businessId,
        String(req.params.cellId),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async removeShelfCell(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      await shelfService.removeCell(businessId, String(req.params.cellId));
      return res.status(204).send();
    } catch (err: any) {
      return fail(res, err);
    }
  }

  // F08: Lot Tracking & Scrap Management endpoints

  async getLots(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await lotService.getLots(businessId, {
        status: String(req.query.status || "").toUpperCase() || undefined,
        variantId: String(req.query.variantId || "") || undefined,
        daysUntilMin: req.query.daysUntilMin ? Number(req.query.daysUntilMin) : undefined,
        daysUntilMax: req.query.daysUntilMax ? Number(req.query.daysUntilMax) : undefined,
        skip: Math.max(0, Number(req.query.skip) || 0),
        take: Math.min(100, Math.max(1, Number(req.query.take) || 20)),
      });
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getExpiringLots(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      // `scope=all` asks for every lot of the shop, including the ones another employee has
      // taken. The alerts screen uses it, because it is a heads-up list and not a work queue.
      const scopeAll = String(req.query.scope || "") === "all";
      const focus = String(req.query.focus || "");
      const result = await lotService.getExpiringLots(businessId, {
        status: (String(req.query.status || "").toUpperCase() as any) || undefined,
        groupBy: String(req.query.groupBy || "") || undefined,
        // Only the lots that sit on this shelf position.
        shelfCellId: String(req.query.shelfCellId || "") || undefined,
        // A malformed id is ignored, so a bad link still opens the list.
        focusLotItemId: UUID_PATTERN.test(focus) ? focus : undefined,
        skip: Math.max(0, Number(req.query.skip) || 0),
        take: Math.min(100, Math.max(1, Number(req.query.take) || 20)),
        // Without an actor the list is not narrowed down.
        actor: scopeAll ? undefined : actorOf(res),
      });
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Expired lots and lots that can no longer be sold, for the staff to deal with. */
  async getLotAttention(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await lotService.getLotAttention(businessId, {
        skip: Math.max(0, Number(req.query.skip) || 0),
        take: Math.min(100, Math.max(1, Number(req.query.take) || 20)),
      });
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getLot(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await lotService.getLot(businessId, String(req.params.id));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /**
   * F07: the lot item a scanned label points at. The staff scan the code printed on the label
   * of the goods, and the row they are counting comes back ready to fill.
   */
  async getLotItemByBarcode(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await lotService.findLotItemByBarcode(businessId, String(req.params.barcode));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async quarantineLot(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await lotService.quarantineLot(
        businessId,
        String(req.params.itemId),
        String(res.locals.userId || ""),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Every quarantine confirmation of a lot item, newest first. */
  async quarantineHistory(req: Request, res: Response) {
    try {
      return res.json(await lotService.quarantineHistory(String(res.locals.businessId || ""), String(req.params.itemId)));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Cách ly một số lượng hàng của SKU không theo lô, chờ lập phiếu hủy. */
  async quarantineVariant(req: Request, res: Response) {
    try {
      const result = await lotService.quarantineVariant(
        String(res.locals.businessId || ""),
        String(req.params.variantId),
        String(res.locals.userId || ""),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** A lot item's handling at its mark: return terms and status, quarantine progress, next step. */
  async lotItemHandling(req: Request, res: Response) {
    try {
      return res.json({ handling: await lotService.lotItemHandling(String(res.locals.businessId || ""), String(req.params.itemId)) });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Trạng thái cách ly cấp SKU; null khi SKU đang bán bình thường. */
  async getVariantQuarantine(req: Request, res: Response) {
    try {
      const result = await lotService.getVariantQuarantine(
        String(res.locals.businessId || ""),
        String(req.params.variantId),
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** The current handling of several lot items, `?ids=a,b`: the alerts use it to show what changed since the analysis. */
  async lotItemsHandling(req: Request, res: Response) {
    try {
      const ids = String(req.query.ids ?? "").split(",").map((id) => id.trim()).filter(Boolean);
      return res.json({ handling: await lotService.lotItemsHandling(String(res.locals.businessId || ""), ids) });
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Bỏ cách ly: hàng kiểm tra lại thấy còn dùng được thì trả về kệ. */
  async releaseVariantQuarantine(req: Request, res: Response) {
    try {
      const result = await lotService.releaseVariantQuarantine(
        String(res.locals.businessId || ""),
        String(req.params.variantId),
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Put a lot item on a shelf. The cell is created when it does not exist yet. */
  async assignLotItemShelf(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await lotService.assignShelf(
        businessId,
        String(req.params.itemId),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Owner only: hands a lot to one employee, who then files the scrap order. */
  async assignScrapTask(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapTaskService.assignScrapTask(
        businessId,
        actorOf(res),
        // The lot item is named by the path; the body only carries who it is given to.
        { ...(req.body ?? {}), lotItemId: String(req.params.itemId) },
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Owner only: takes the task back, so any employee may file the order again. */
  async unassignScrapTask(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapTaskService.unassignScrapTask(
        businessId,
        actorOf(res),
        String(req.params.itemId),
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async createScrapOrder(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapService.createScrapOrder(
        businessId,
        actorOf(res),
        req.body ?? {},
        req.files as Express.Multer.File[] | undefined,
      );
      return res.status(201).json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getScrapOrders(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapService.getScrapOrders(businessId, {
        status: String(req.query.status || "") || undefined,
        scrapSource: String(req.query.scrapSource || "") || undefined,
        startDate: req.query.startDate ? new Date(String(req.query.startDate)) : undefined,
        endDate: req.query.endDate ? new Date(String(req.query.endDate)) : undefined,
        skip: Math.max(0, Number(req.query.skip) || 0),
        take: Math.min(100, Math.max(1, Number(req.query.take) || 20)),
      }, canReadFinance(res.locals), actorOf(res));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getScrapOrder(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapService.getScrapOrder(businessId, String(req.params.id), canReadFinance(res.locals), actorOf(res));
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async updateScrapOrder(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapService.updateScrapOrder(
        businessId,
        actorOf(res),
        String(req.params.id),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async deleteScrapOrder(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      await scrapService.deleteScrapOrder(businessId, actorOf(res), String(req.params.id));
      return res.status(204).send();
    } catch (err: any) {
      return fail(res, err);
    }
  }


  async recordScrapCount(req: Request, res: Response) {
    try { const businessId = String(res.locals.businessId || ""); return res.json(await scrapService.recordScrapCount(businessId, actorOf(res), String(req.params.id), req.body ?? {}, req.files as Express.Multer.File[] | undefined)); } catch (err: any) { return fail(res, err); }
  }
  async respondScrapSecondCounter(req: Request, res: Response) {
    try { const businessId = String(res.locals.businessId || ""); return res.json(await scrapService.respondScrapSecondCounter(businessId, actorOf(res), String(req.params.id), req.body ?? {})); } catch (err: any) { return fail(res, err); }
  }
  async volunteerScrapSecondCounter(req: Request, res: Response) {
    try { const businessId = String(res.locals.businessId || ""); return res.json(await scrapService.volunteerScrapSecondCounter(businessId, actorOf(res), String(req.params.id))); } catch (err: any) { return fail(res, err); }
  }
  async assignScrapSecondCounter(req: Request, res: Response) {
    try { const businessId = String(res.locals.businessId || ""); return res.json(await scrapService.assignScrapSecondCounter(businessId, actorOf(res), String(req.params.id), req.body ?? {})); } catch (err: any) { return fail(res, err); }
  }

  async approveScrapOrder(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapService.approveScrapOrder(
        businessId,
        actorOf(res),
        String(req.params.id),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async rejectScrapOrder(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapService.rejectScrapOrder(
        businessId,
        actorOf(res),
        String(req.params.id),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async cancelScrapOrder(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapService.cancelScrapOrder(
        businessId,
        actorOf(res),
        String(req.params.id),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getScrapStatistics(_req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      return res.json(await scrapService.getScrapStatistics(businessId));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  // F08: the disposal dossier the tax rules ask for (Nghị định 320/2025/NĐ-CP).

  /** Staff or owner, while the order is still PENDING. */
  async recordScrapDossier(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapService.recordDisposalDossier(
        businessId,
        actorOf(res),
        String(req.params.id),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** Owner only, on an approved order: the goods were physically destroyed on this day. */
  async confirmScrapDisposal(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const result = await scrapService.confirmPhysicalDisposal(
        businessId,
        actorOf(res),
        String(req.params.id),
        req.body ?? {},
      );
      return res.json(result);
    } catch (err: any) {
      return fail(res, err);
    }
  }

  /** The dossier as JSON. The frontend turns it into the printable PDF. */
  async getScrapDossierReport(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      return res.json(await scrapService.generateDossierReport(businessId, String(req.params.id), canReadFinance(res.locals)));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  // F08: scrap order evidence images

  async listScrapImages(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      return res.json(await scrapImageService.listImages(businessId, String(req.params.id)));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getScrapImage(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      return res.json(await scrapImageService.getImage(businessId, String(req.params.imageId)));
    } catch (err: any) {
      return fail(res, err);
    }
  }

  // F07: evidence photos of one counter's audit count

  async listAuditCountImages(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const actor = actorOf(res);
      return res.json(
        await auditImageService.listImages(
          businessId,
          String(req.params.countId),
          actor.userId,
          actor.role === "OWNER",
        ),
      );
    } catch (err: any) {
      return fail(res, err);
    }
  }

  async getAuditCountImage(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      const actor = actorOf(res);
      return res.json(
        await auditImageService.getImage(
          businessId,
          String(req.params.imageId),
          actor.userId,
          actor.role === "OWNER",
        ),
      );
    } catch (err: any) {
      return fail(res, err);
    }
  }

  // F07: the history of one audit row. Only the owner reads it.
  async getAuditItemHistory(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || "");
      return res.json(
        await auditService.getItemHistory(
          businessId,
          authUserId(req),
          String(req.params.id),
          String(req.params.itemId),
        ),
      );
    } catch (err: any) {
      return fail(res, err);
    }
  }
}

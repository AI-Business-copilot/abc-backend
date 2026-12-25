import type { Prisma } from "@prisma/client";

import { HttpError } from "../../../shared/http/http-error";
import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import { LotStatusService } from "./lot-status.service";
import { shelfService } from "./shelf.service";
import { assertScrapTaskHolder, assertVariantNotLockedForAudit, type ScrapActor } from "./scrap-access";
import { loadLotHandling, type LotHandling } from "./lot-handling";

type LotStatusName = "HEALTHY" | "WARNING" | "UNUSABLE" | "QUARANTINED" | "SCRAPPED";

/** Statuses the Owner needs to act on. HEALTHY and SCRAPPED are left out of the default expiry list. */
const DEFAULT_EXPIRING_STATUSES: LotStatusName[] = ["WARNING", "UNUSABLE", "QUARANTINED"];
const ALL_LOT_STATUSES: LotStatusName[] = ["HEALTHY", "WARNING", "UNUSABLE", "QUARANTINED", "SCRAPPED"];

export interface LotItemVariant {
  id: string;
  sku: string;
  isLockedForAudit?: boolean;
  template: { id: string; name: string; imageUrl: string | null };
}

/** Where a lot item physically sits: "Ke A2 - Tang 3 - O 04". */
export interface LotItemShelfCell {
  id: string;
  level: number;
  slot: number;
  shelf: { id: string; code: string; name: string | null };
}

/** Raw row shape shared by every query that returns a lot item with its status inputs. */
interface LotItemRow {
  id: string;
  variantId: string;
  /** The code printed on the label of the goods, like LI-2026-00001. */
  barcode: string | null;
  manufacturingDate: Date | null;
  expirationDate: Date;
  status: string;
  quarantineQty: number | null;
  quarantineDefectiveQty: number | null;
  quarantinedAt: Date | null;
  lot: { id: string; lotNumber: string };
  variant: LotItemVariant;
  shelfCell: LotItemShelfCell | null;
  inventoryBalances: Array<{ quantityOnHand: number; damagedQuantity: number; heldQuantity: number; damagedFromAudit: number }>;
  scrapOrders: Array<{ id: string; scrapCode: string; status: string; createdBy: string; secondCounterUserId: string | null }>;
  /** The employee the Owner handed the lot over to, when the lot carries a task. */
  scrapAssignedToUserId: string | null;
  scrapAssignedAt: Date | null;
  scrapAssignedToUser: { id: string; fullName: string } | null;
}

/** One variant inside a batch, with the status calculated for today. */
export interface LotItemWithStatus {
  id: string;
  lotId: string;
  lotNumber: string;
  /** The code printed on the label of the goods, like LI-2026-00001. */
  barcode: string | null;
  variantId: string;
  manufacturingDate: Date | null;
  expirationDate: Date;
  dbStatus: string;
  calculatedStatus: string;
  effectiveStatus: string;
  daysUntilExpiry: number;
  quarantineQty: number | null;
  /** Of the quarantined units, how many were pulled off because they are defective (they do not go back to the supplier). */
  quarantineDefectiveQty: number | null;
  quarantinedAt: Date | null;
  /** True while an F07 audit holds this lot's SKU, so F08 cannot scrap or assign it. */
  isLockedForAudit?: boolean;
  /** The active F07 audit locking this lot, if any, with its status so F08 can show draft vs running. */
  auditLock?: { auditCode: string; status: string; auditName: null } | null;
  variant: LotItemVariant;
  /** The shelf and position the lot sits on, or null when it has no location yet. */
  shelfCell: LotItemShelfCell | null;
  onHand: number;
  damaged: number;
  /** The part of `damaged` that an F07 stock audit counted as broken. */
  damagedFromAudit: number;
  /**
   * The broken units no approved scrap order covers yet, so they can still be scrapped. The
   * units of an approved order that is not disposed of yet stay in the lot and are not offered
   * again. Equal to `damaged` when nothing is pending.
   */
  damagedAvailable?: number;
  /**
   * The broken units an F07 stock audit counted and no approved scrap order covers yet. The
   * scrap dialog pre-fills only these: broken units that came from F08 or a staff quarantine are
   * not offered by default.
   */
  damagedFromAuditAvailable?: number;
  /**
   * The units of the lot that are waiting for a scrap decision: they left the shelf when the
   * order was raised and come back when it is rejected or cancelled.
   */
  held: number;
  /**
   * The units of the lot that are broken: they sit in the damaged bucket, not in the sellable
   * count, so they are the ones that may be scrapped while the rest of the lot stays sellable.
   */
  brokenQty: number;
  /**
   * The scrap order already raised for this lot item, in any status. It is the audit trail and
   * the link the staff need, so it always points at the newest order.
   */
  scrapOrder: { id: string; scrapCode: string; status: string; createdBy: string; secondCounterUserId: string | null } | null;
  /**
   * True when the newest scrap order still blocks a new one. Only a PENDING order does: a
   * rejected or cancelled order is settled, so any staff member can file a fresh order.
   */
  scrapOrderBlocksNew: boolean;
  /**
   * The employee the Owner handed this lot over to, or null when nobody was given the lot.
   * A lot with a task is reserved for that employee: only they file the scrap order.
   */
  scrapTask: {
    assignedToUserId: string;
    assignedToUserName: string;
    assignedAt: string | null;
  } | null;
  /**
   * What happens to the lot near its expiry: its handling mark, whether it can go back to the supplier and until when,
   * how much of it is quarantined, and the next step. Present on the lists that need it.
   */
  handling?: LotHandling | null;
}

/** A batch header together with every variant it contains. */
export interface LotWithItems {
  id: string;
  lotNumber: string;
  createdAt: Date | null;
  items: LotItemWithStatus[];
}

/** A batch in the expiry list, holding only the variant items that matched the filter. */
export interface ExpiringLotBatch {
  id: string;
  lotNumber: string;
  items: LotItemWithStatus[];
}

/** One SKU of a product, with the lot items it holds inside the expiry list. */
export interface ExpiringProductSku {
  id: string;
  sku: string;
  /** The lot items of this SKU, soonest expiry first. */
  lots: LotItemWithStatus[];
}

/**
 * One product in the expiry list, with its SKUs and their lots. The tree reads top-down:
 * the staff sees the product first, then the SKU, then the lot that is running out.
 */
export interface ExpiringProductGroup {
  /** Product template id. */
  id: string;
  name: string;
  imageUrl: string | null;
  skus: ExpiringProductSku[];
}

/**
 * Where a lot asked for by id sits in the product list. The status says which tab holds it and
 * the page says which page of that tab, so the screen can open on the right row.
 */
export interface LotFocus {
  lotItemId: string;
  found: boolean;
  status?: LotStatusName;
  page?: number;
  productId?: string;
  skuId?: string;
}

export interface ExpiringLotsResult {
  lots: LotItemWithStatus[] | ExpiringLotBatch[] | ExpiringProductGroup[];
  total: number;
  summary: Record<string, number>;
  /** Present only when the caller asked for one lot with focusLotItemId. */
  focus?: LotFocus;
}

/**
 * EXPIRED: the expiry date is today or earlier. AT_MARK: the lot reached its handling mark (it goes back to the supplier or
 * is quarantined). UNSELLABLE: not expired yet, but within the days the system no longer allows selling.
 */
export type LotAttentionKind = "EXPIRED" | "AT_MARK" | "UNSELLABLE";
/** NONE: no scrap order yet. PENDING: waiting for the Owner. REDO: the last order was rejected or cancelled. */
export type LotAttentionHandling = "NONE" | "PENDING" | "REDO";

export interface LotAttentionItem {
  lotItemId: string;
  lotId: string;
  lotNumber: string;
  productId: string;
  productName: string;
  variantId: string;
  sku: string;
  expirationDate: Date;
  daysUntilExpiry: number;
  kind: LotAttentionKind;
  quantity: number;
  shelfCell: LotItemShelfCell | null;
  handling: LotAttentionHandling;
  scrapOrder: { id: string; scrapCode: string; status: string } | null;
  /** The lot's handling at its mark: return terms and status, quarantine progress, next step. */
  lotHandling: LotHandling | null;
}

export interface LotAttentionResult {
  items: LotAttentionItem[];
  total: number;
  summary: { expired: number; atMark: number; unsellable: number; awaitingApproval: number; needsAction: number };
}

/**
 * The lot item a scanned label points at.
 *
 * It holds everything the row editor needs to fill one audit row: the SKU, the product, the
 * dates and the stock on hand. The barcode sits on the lot item, so a scan names one row with
 * no need to pick a SKU by hand.
 */
export interface ScannedLotItem {
  /** The lot item id, which is what an audit row points at. */
  lotItemId: string;
  barcode: string | null;
  lotId: string;
  lotNumber: string;
  variantId: string;
  sku: string;
  variantBarcode: string | null;
  attributeText: string;
  productId: string;
  productName: string;
  productImageUrl: string | null;
  hasLotTracking: boolean;
  manufacturingDate: Date | null;
  expirationDate: Date;
  onHand: number;
  dbStatus: string;
  effectiveStatus: string;
  isScrapped: boolean;
  isQuarantined: boolean;
  /** True when a scrap order still blocks the lot from being counted. */
  hasOpenScrapOrder: boolean;
}

export class LotService {
  constructor(private lotStatusService: LotStatusService) { }

  /**
   * Calculate lot status based on expiration date
   * Used to auto-set status when creating or updating lots
   * @param expirationDate The lot's expiration date
   * @returns Calculated status: HEALTHY, WARNING, or UNUSABLE
   */
  private calculateLotStatus(expirationDate: Date): string {
    return this.lotStatusService.calculateStatus(expirationDate);
  }

  /** Turn a lot item row into the API shape, adding the status calculated for today. */
  private toItemView(item: LotItemRow): LotItemWithStatus {
    const scrapOrder = item.scrapOrders[0] ?? null;
    return {
      id: item.id,
      lotId: item.lot.id,
      lotNumber: item.lot.lotNumber,
      barcode: item.barcode,
      variantId: item.variantId,
      manufacturingDate: item.manufacturingDate,
      expirationDate: item.expirationDate,
      dbStatus: item.status,
      calculatedStatus: this.lotStatusService.calculateStatus(item.expirationDate),
      effectiveStatus: this.lotStatusService.getEffectiveStatus(item.status, item.expirationDate),
      daysUntilExpiry: this.lotStatusService.getDaysUntilExpiry(item.expirationDate),
      quarantineQty: item.quarantineQty,
      quarantineDefectiveQty: item.quarantineDefectiveQty,
      quarantinedAt: item.quarantinedAt,
      variant: item.variant,
      isLockedForAudit: item.variant?.isLockedForAudit ?? false,
      auditLock: (item as any).stockAuditItems?.[0]
        ? {
            auditCode: (item as any).stockAuditItems[0].audit.auditCode,
            status: (item as any).stockAuditItems[0].audit.status,
            auditName: null,
          }
        : null,
      shelfCell: item.shelfCell,
      onHand: item.inventoryBalances.reduce((sum, balance) => sum + balance.quantityOnHand, 0),
      damaged: item.inventoryBalances.reduce((sum, balance) => sum + balance.damagedQuantity, 0),
      // The share of the broken units that an F07 count found, so F08 knows what to offer.
      damagedFromAudit: item.inventoryBalances.reduce((sum, balance) => sum + (balance.damagedFromAudit ?? 0), 0),
      // The units marked by a scrap order waiting for a decision. A new order only marks them:
      // they stay on the shelf until the Owner approves.
      held: item.inventoryBalances.reduce((sum, balance) => sum + balance.heldQuantity, 0),
      // The broken units of the lot: the damaged bucket holds them, and the marker of the units
      // staff pulled off the shelf as defective keeps them visible when the count does not know them.
      brokenQty: Math.min(
        item.inventoryBalances.reduce((sum, balance) => sum + balance.quantityOnHand + balance.damagedQuantity, 0),
        Math.max(
          item.inventoryBalances.reduce((sum, balance) => sum + balance.damagedQuantity, 0),
          item.quarantineDefectiveQty ?? 0,
        ),
      ),
      scrapOrder,
      // Only a PENDING order blocks a new one. A rejected or cancelled order is settled, so
      // the lot stays quarantined and any staff member can file a fresh order.
      scrapOrderBlocksNew: scrapOrder?.status === "PENDING",
      // The task the Owner put on this lot, or null when nobody was given the lot.
      scrapTask: item.scrapAssignedToUserId
        ? {
            assignedToUserId: item.scrapAssignedToUserId,
            assignedToUserName: item.scrapAssignedToUser?.fullName ?? "",
            assignedAt: item.scrapAssignedAt?.toISOString() ?? null,
          }
        : null,
    };
  }

  /**
   * How many broken units each lot item already has in an approved scrap order that is not
   * disposed of yet. Those units are still in the damaged bucket, but they are spoken for.
   */
  private async sumPendingDamaged(businessId: string, lotItemIds: string[]) {
    const ids = lotItemIds.filter(Boolean);
    const sums = new Map<string, number>();
    if (ids.length === 0) return sums;
    const rows = await prisma.scrapOrder.groupBy({
      by: ["lotItemId"],
      where: { businessId, lotItemId: { in: ids }, scrapScope: "DEFECTIVE_UNITS", scrapSource: { not: "SELLABLE_STOCK" }, status: "COMPLETED", disposalDate: null },
      _sum: { approvedQty: true },
    });
    for (const row of rows) {
      if (row.lotItemId) sums.set(row.lotItemId, row._sum.approvedQty ?? 0);
    }
    return sums;
  }

  private itemSelect() {
    return {
      id: true,
      variantId: true,
      barcode: true,
      manufacturingDate: true,
      expirationDate: true,
      status: true,
      quarantineQty: true,
      quarantineDefectiveQty: true,
      quarantinedAt: true,
      lot: { select: { id: true, lotNumber: true } },
      variant: {
        select: { id: true, sku: true, isLockedForAudit: true, template: { select: { id: true, name: true, imageUrl: true } } },
      },
      // The shelf and position the lot sits on, so the staff see where the goods are.
      shelfCell: {
        select: {
          id: true,
          level: true,
          slot: true,
          shelf: { select: { id: true, code: true, name: true } },
        },
      },
      inventoryBalances: { select: { quantityOnHand: true, damagedQuantity: true, heldQuantity: true, damagedFromAudit: true } },
      // The newest scrap order of the lot, in any status: it is the audit trail, and only a
      // PENDING one blocks a new order. `createdBy` tells who filed it, so the list can hide
      // the lots that are waiting on somebody else.
      scrapOrders: {
        select: { id: true, scrapCode: true, status: true, createdBy: true, secondCounterUserId: true },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
      // The task the Owner put on this lot: the employee who files the scrap order.
      scrapAssignedToUserId: true,
      scrapAssignedAt: true,
      scrapAssignedToUser: { select: { id: true, fullName: true } },
      // The active F07 audit (draft or running) that locks this lot, if any, so F08 can show which
      // audit blocks it. Prefer a running audit over a draft when both contain the lot.
      stockAuditItems: {
        where: {
          itemStatus: "IN_PROGRESS",
          audit: { status: { in: ["IN_PROGRESS", "DRAFT"] } },
        },
        select: { id: true, audit: { select: { auditCode: true, status: true } } },
        orderBy: { audit: { status: "asc" } },
        take: 1,
      },
    } satisfies Prisma.ProductLotItemSelect;
  }

  /**
   * Initialize or recalculate statuses for all lot items in a business
   * Useful for batch updates or migrations
   * @param businessId The business ID
   * @returns Number of lot items updated
   */
  async initializeLotStatuses(businessId: string): Promise<number> {
    const items = await prisma.productLotItem.findMany({
      where: {
        businessId,
        status: { notIn: ['QUARANTINED', 'SCRAPPED'] }, // Preserve manual QUARANTINED/SCRAPPED decisions
      },
      select: {
        id: true,
        expirationDate: true,
      },
    });

    let updatedCount = 0;

    for (const item of items) {
      const newStatus = this.calculateLotStatus(item.expirationDate);
      await prisma.productLotItem.update({
        where: { id: item.id },
        data: { status: newStatus },
      });
      updatedCount++;
    }

    return updatedCount;
  }

  /**
   * Get all batches for a business, each with the variants it contains.
   * Filters apply to the items: a batch is kept only when at least one item matches.
   */
  async getLots(
    businessId: string,
    filters?: {
      status?: string;
      variantId?: string;
      daysUntilMin?: number;
      daysUntilMax?: number;
      skip?: number;
      take?: number;
    },
  ): Promise<{ lots: LotWithItems[]; total: number }> {
    const take = filters?.take || 20;
    const skip = filters?.skip || 0;

    const where: Prisma.ProductLotWhereInput = { businessId };
    if (filters?.variantId) {
      where.items = { some: { variantId: filters.variantId } };
    }

    const rows = await prisma.productLot.findMany({
      where,
      select: {
        id: true,
        lotNumber: true,
        createdAt: true,
        items: { select: this.itemSelect() },
      },
    });

    // HEALTHY/WARNING/UNUSABLE are calculated from today's date, so status and day filters
    // are applied here rather than in the query.
    const status = filters?.status;
    const wantsStatus = Boolean(status && ALL_LOT_STATUSES.includes(status as LotStatusName));
    const hasDayRange = filters?.daysUntilMin !== undefined || filters?.daysUntilMax !== undefined;

    let lots: LotWithItems[] = rows.map((row) => ({
      id: row.id,
      lotNumber: row.lotNumber,
      createdAt: row.createdAt,
      items: row.items.map((item) => this.toItemView(item)),
    }));

    if (wantsStatus || hasDayRange) {
      lots = lots
        .map((lot) => ({
          ...lot,
          items: lot.items.filter((item) => {
            if (wantsStatus && item.effectiveStatus !== status) return false;
            if (
              filters?.daysUntilMin !== undefined &&
              item.daysUntilExpiry < filters.daysUntilMin
            ) {
              return false;
            }
            if (
              filters?.daysUntilMax !== undefined &&
              item.daysUntilExpiry > filters.daysUntilMax
            ) {
              return false;
            }
            return true;
          }),
        }))
        .filter((lot) => lot.items.length > 0);
    }

    // Batches are listed by the soonest expiry they contain, which is the order FEFO needs.
    const soonest = (lot: LotWithItems) =>
      Math.min(...lot.items.map((item) => item.expirationDate.getTime()));
    lots.sort((a, b) => soonest(a) - soonest(b));

    const total = lots.length;

    return {
      lots: lots.slice(skip, skip + take),
      total,
    };
  }

  /**
   * Get a single batch with all of its variant items
   */
  async getLot(businessId: string, lotId: string): Promise<LotWithItems> {
    const lot = await prisma.productLot.findUnique({
      where: { id: lotId },
      select: {
        id: true,
        businessId: true,
        lotNumber: true,
        createdAt: true,
        items: { select: this.itemSelect() },
      },
    });

    if (!lot || lot.businessId !== businessId) {
      throw new Error('Lot not found');
    }

    return {
      id: lot.id,
      lotNumber: lot.lotNumber,
      createdAt: lot.createdAt,
      items: lot.items.map((item) => this.toItemView(item)),
    };
  }

  /**
   * Load every lot item that passes the effective-status filter, with the per-status counts.
   * The effective status depends on today's date, so filtering happens in memory rather than in the query.
   */
  private async loadExpiringItems(
    businessId: string,
    status?: LotStatusName,
    shelfCellId?: string,
  ): Promise<{ matching: LotItemWithStatus[]; allItems: LotItemWithStatus[]; summary: Record<string, number> }> {
    const wanted: LotStatusName[] = status ? [status] : DEFAULT_EXPIRING_STATUSES;

    const rows = await prisma.productLotItem.findMany({
      // Only lot-tracked variants have meaningful expiry dates.
      where: {
        businessId,
        variant: { template: { hasLotTracking: true } },
        ...(shelfCellId ? { shelfCellId } : {}),
      },
      select: this.itemSelect(),
      orderBy: { expirationDate: "asc" },
    });

    const allItems = rows.map((item) => this.toItemView(item));
    // The broken units of an approved order that is not disposed of yet stay in the lot until
    // F08 destroys them: they are not offered for a second scrap order.
    const pendingDamaged = await this.sumPendingDamaged(businessId, allItems.map((item) => item.id));
    for (const item of allItems) {
      item.damagedAvailable = Math.max(0, item.damaged - (pendingDamaged.get(item.id) ?? 0));
      // F07 broken units live in their own pool; only F08 approvals against that pool reduce it.
      item.damagedFromAuditAvailable = item.damagedFromAudit;
    }
    const matching = allItems.filter((item) => (wanted as string[]).includes(item.effectiveStatus));

    // The per-status counts cover every item, so they stay the same whichever tab is selected.
    // `total` is the size of the selected tab's list, the same as the top-level `total`.
    const summary: Record<string, number> = {
      healthy: 0,
      warning: 0,
      unusable: 0,
      quarantined: 0,
      scrapped: 0,
      total: matching.length,
    };
    for (const item of allItems) {
      summary[item.effectiveStatus.toLowerCase()]++;
    }

    return { matching, allItems, summary };
  }

  /**
   * Get lot items by status for expiry monitoring
   * Filters by calculated or database status.
   * Pass groupBy "lot" to page over batches instead of items: one row per lot number, each holding its variants.
   * Pass groupBy "product" to page over products instead: one entry per product, with its SKUs and their lots.
   */
  async getExpiringLots(
    businessId: string,
    filters?: {
      status?: LotStatusName;
      groupBy?: string;
      skip?: number;
      take?: number;
      /** Only the lots that sit on this shelf position. */
      shelfCellId?: string;
      /**
       * Open the list on this lot item. With groupBy "product" the status is taken from the lot
       * itself, whatever status was asked for, and the page is the one that holds its product.
       */
      focusLotItemId?: string;
    },
  ): Promise<ExpiringLotsResult> {
    if (filters?.status && !ALL_LOT_STATUSES.includes(filters.status)) {
      throw new HttpError(400, `Invalid status. Use one of: ${ALL_LOT_STATUSES.join(", ")}.`);
    }

    const take = filters?.take || 20;
    let skip = filters?.skip || 0;
    const loaded = await this.loadExpiringItems(businessId, filters?.status, filters?.shelfCellId);
    let { matching } = loaded;
    const { summary } = loaded;

    let focus: LotFocus | undefined;
    if (filters?.groupBy === "product" && filters.focusLotItemId) {
      const target = loaded.allItems.find((item) => item.id === filters.focusLotItemId);
      if (!target) {
        focus = { lotItemId: filters.focusLotItemId, found: false };
      } else {
        // The lot is shown under the tab of its own status: the alert that pointed here may
        // have been raised for another status, or be out of date.
        matching = loaded.allItems.filter((item) => item.effectiveStatus === target.effectiveStatus);
        summary.total = matching.length;
        const products = this.groupByProduct(matching);
        const index = products.findIndex((product) => product.id === target.variant.template.id);
        const page = Math.floor(Math.max(0, index) / take) + 1;
        skip = (page - 1) * take;
        focus = {
          lotItemId: target.id,
          found: true,
          status: target.effectiveStatus as LotStatusName,
          page,
          productId: target.variant.template.id,
          skuId: target.variant.id,
        };
      }
    }

    // The counts are counted over every lot of the shop, so the numbers on the screen stay the
    // real totals. Every lot is listed for every employee: a lot handed to somebody else, or one
    // with an order already filed, stays visible, and only creating another order is refused.
    const visible = matching;
    // Each lot carries its handling at the mark: return terms and status, quarantine progress.
    await this.attachHandling(businessId, visible);

    if (filters?.groupBy === "product") {
      return {
        lots: this.groupByProduct(visible).slice(skip, skip + take),
        total: this.countProducts(visible),
        summary,
        ...(focus ? { focus } : {}),
      };
    }

    if (filters?.groupBy !== "lot") {
      return {
        lots: visible.slice(skip, skip + take),
        total: visible.length,
        summary,
      };
    }

    // Items arrive sorted by expiry, so each batch's items keep that order.
    const batches = new Map<string, ExpiringLotBatch>();
    for (const item of visible) {
      let batch = batches.get(item.lotId);
      if (!batch) {
        batch = { id: item.lotId, lotNumber: item.lotNumber, items: [] };
        batches.set(item.lotId, batch);
      }
      batch.items.push(item);
    }

    // Batches are listed by the soonest expiry they contain, which is the order FEFO needs.
    const grouped = [...batches.values()].sort(
      (a, b) =>
        Math.min(...a.items.map((item) => item.expirationDate.getTime())) -
        Math.min(...b.items.map((item) => item.expirationDate.getTime())),
    );

    return {
      lots: grouped.slice(skip, skip + take),
      total: grouped.length,
      summary,
    };
  }

  /** Adds each lot's handling at its mark (return terms, quarantine progress, next step) to the items. */
  private async attachHandling(businessId: string, items: LotItemWithStatus[]): Promise<void> {
    const handling = await loadLotHandling(businessId, items.map((item) => ({
      id: item.id, variantId: item.variantId, expirationDate: item.expirationDate, status: item.dbStatus,
      quarantineQty: item.quarantineQty, quarantineDefectiveQty: item.quarantineDefectiveQty, onHand: item.onHand, damaged: item.damaged,
    })));
    for (const item of items) item.handling = handling.get(item.id) ?? null;
  }

  /**
   * The lots the staff have to deal with now: expired lots that still have stock, lots that reached their handling mark
   * (to go back to the supplier, or to be quarantined), and lots the system no longer allows selling. It reads the lots
   * directly, so it is always as current as the lot list and does not depend on an analysis run.
   *
   * A lot at its mark leaves the list once all of it is off the shelf and nothing more can go back. A lot whose scrap
   * order is waiting for the Owner stays in the list, marked PENDING, so the staff can see it has been handled. Scrapped
   * lots drop out. No cost is returned: staff do not read finance data.
   */
  async getLotAttention(
    businessId: string,
    options: { skip?: number; take?: number } = {},
  ): Promise<LotAttentionResult> {
    const take = Math.min(100, Math.max(1, options.take || 20));
    const skip = Math.max(0, options.skip || 0);

    // Every lot that may have reached its mark: the mark depends on the SKU and the supplier, so it is worked out below.
    const rows = await prisma.productLotItem.findMany({
      where: {
        businessId,
        status: { not: "SCRAPPED" },
        variant: { template: { hasLotTracking: true } },
        inventoryBalances: { some: { OR: [{ quantityOnHand: { gt: 0 } }, { damagedQuantity: { gt: 0 } }] } },
      },
      select: this.itemSelect(),
      orderBy: { expirationDate: "asc" },
    });
    const items = rows.map((row) => this.toItemView(row)).filter((item) => item.onHand + item.damaged > 0 && item.effectiveStatus !== "SCRAPPED");
    await this.attachHandling(businessId, items);

    const all: LotAttentionItem[] = [];
    for (const item of items) {
      const lotHandling = item.handling ?? null;
      const expired = item.daysUntilExpiry <= 0 || lotHandling?.stage === "EXPIRED";
      const atMark = !expired && lotHandling?.stage === "AT_MARK" && ["RETURN", "QUARANTINE", "WAIT_RETURN"].includes(lotHandling.nextAction);
      const unsellable = !expired && !atMark && item.effectiveStatus === "UNUSABLE";
      if (!expired && !atMark && !unsellable) continue;
      if (item.onHand <= 0 && expired) continue;

      const orderStatus = item.scrapOrder?.status;
      all.push({
        lotItemId: item.id,
        lotId: item.lotId,
        lotNumber: item.lotNumber,
        productId: item.variant.template.id,
        productName: item.variant.template.name,
        variantId: item.variant.id,
        sku: item.variant.sku,
        expirationDate: item.expirationDate,
        daysUntilExpiry: item.daysUntilExpiry,
        kind: expired ? "EXPIRED" : atMark ? "AT_MARK" : "UNSELLABLE",
        quantity: item.onHand,
        shelfCell: item.shelfCell,
        handling: orderStatus === "PENDING" ? "PENDING" : orderStatus === "REJECTED" || orderStatus === "CANCELLED" ? "REDO" : "NONE",
        scrapOrder: item.scrapOrder,
        lotHandling,
      });
    }

    // Lots nobody has handled come first (a lot all off the shelf and waiting for its return window comes after them),
    // then the longest overdue.
    const waiting = (item: LotAttentionItem) => (item.handling === "PENDING" || item.lotHandling?.nextAction === "WAIT_RETURN" ? 1 : 0);
    all.sort((a, b) => waiting(a) - waiting(b) || a.daysUntilExpiry - b.daysUntilExpiry || a.productName.localeCompare(b.productName));

    const awaitingApproval = all.filter((item) => item.handling === "PENDING").length;
    return {
      items: all.slice(skip, skip + take),
      total: all.length,
      summary: {
        expired: all.filter((item) => item.kind === "EXPIRED").length,
        atMark: all.filter((item) => item.kind === "AT_MARK").length,
        unsellable: all.filter((item) => item.kind === "UNSELLABLE").length,
        awaitingApproval,
        needsAction: all.filter((item) => waiting(item) === 0).length,
      },
    };
  }

  /** How many distinct products the matching lot items belong to. */
  private countProducts(items: LotItemWithStatus[]): number {
    return new Set(items.map((item) => item.variant.template.id)).size;
  }

  /**
   * Group the lot items into product > SKU > lot. Items arrive sorted by expiry, so every
   * product keeps the order of its soonest-expiring lot, and every SKU keeps the order of its
   * own lots.
   */
  private groupByProduct(items: LotItemWithStatus[]): ExpiringProductGroup[] {
    const products = new Map<string, ExpiringProductGroup>();
    const skus = new Map<string, ExpiringProductSku>();

    for (const item of items) {
      const template = item.variant.template;
      let product = products.get(template.id);
      if (!product) {
        product = { id: template.id, name: template.name, imageUrl: template.imageUrl, skus: [] };
        products.set(template.id, product);
      }

      const skuKey = `${template.id}:${item.variant.id}`;
      let sku = skus.get(skuKey);
      if (!sku) {
        sku = { id: item.variant.id, sku: item.variant.sku, lots: [] };
        skus.set(skuKey, sku);
        product.skus.push(sku);
      }

      sku.lots.push(item);
    }

    return [...products.values()];
  }

  /**
   * Put a lot item on a shelf: "Ke A2 - Tang 3 - O 04".
   *
   * The staff pick a shelf, a level and a slot, never a cell id, so the cell is created when it
   * does not exist yet. The shelf has to belong to the same business.
   */
  async assignShelf(
    businessId: string,
    lotItemId: string,
    body: { shelfId?: unknown; level?: unknown; slot?: unknown },
  ): Promise<{ id: string; shelfCell: LotItemShelfCell | null }> {
    const shelfId = typeof body.shelfId === "string" ? body.shelfId.trim() : "";
    if (!shelfId) {
      throw new HttpError(400, "Chon ke de gan vi tri.");
    }

    const level = Number(body.level);
    if (!Number.isInteger(level) || level < 1) {
      throw new HttpError(400, "Tang phai la so nguyen tu 1 tro len.");
    }
    const slot = Number(body.slot);
    if (!Number.isInteger(slot) || slot < 1) {
      throw new HttpError(400, "O phai la so nguyen tu 1 tro len.");
    }

    const shelf = await prisma.inventoryShelf.findFirst({
      where: { id: shelfId, businessId },
      select: { id: true, code: true, name: true },
    });
    if (!shelf) {
      throw new HttpError(404, "Khong tim thay ke.");
    }

    return prisma.$transaction(async (tx) => {
      const item = await tx.productLotItem.findFirst({
        where: { id: lotItemId, businessId },
        select: { id: true },
      });
      if (!item) {
        throw new HttpError(404, "Khong tim thay lo hang.");
      }

      const cell = await shelfService.assignCell(tx, businessId, shelfId, level, slot);

      await tx.productLotItem.update({
        where: { id: lotItemId },
        data: { shelfCellId: cell.id },
      });

      return {
        id: lotItemId,
        shelfCell: {
          id: cell.id,
          level: cell.level,
          slot: cell.slot,
          shelf: { id: shelf.id, code: shelf.code, name: shelf.name },
        },
      };
    });
  }

  /**
   * Staff confirm they pulled `quantity` more units of one lot item off the shelf. The count adds up over confirmations,
   * so the lot shows how much of it is off the shelf (20 of 30) until all of it is. Each confirmation is kept with who
   * made it, when and the note. The total can be at most the item's on-hand plus damaged stock. No photo is taken here:
   * evidence belongs to the scrap order. A quarantined lot is not sold, and its units can still go back to the supplier.
   *
   * `reason` says why: NEAR_EXPIRY (the default) or DEFECTIVE. Defective units are counted apart: they do not go back to
   * the supplier as near-expiry goods. They come off the shelf first; once the shelf is empty, marking more as defective
   * moves units already quarantined for being near expiry over to defective.
   *
   * A unit marked DEFECTIVE is broken, so it leaves the sellable count: it moves from `quantityOnHand` to
   * `damagedQuantity` on the lot's balance, unless the count already knows it as broken. The lot itself stays sellable
   * when it was not quarantined before, so the good units of the lot can still be sold.
   */
  async quarantineLot(
    businessId: string,
    lotItemId: string,
    actor: ScrapActor,
    body: { quantity?: unknown; note?: unknown; reason?: unknown },
  ): Promise<any> {
    const reason = body.reason === undefined || body.reason === null || body.reason === '' ? 'NEAR_EXPIRY' : body.reason;
    if (reason !== 'NEAR_EXPIRY' && reason !== 'DEFECTIVE') {
      throw new HttpError(400, 'Lý do cách ly phải là "cận date" (NEAR_EXPIRY) hoặc "hàng lỗi" (DEFECTIVE).');
    }
    const quantity = Number(body.quantity);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new HttpError(400, 'Số lượng cách ly phải là số nguyên lớn hơn 0.');
    }

    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null;
    if (note && note.length > 500) {
      throw new HttpError(400, 'Ghi chú tối đa 500 ký tự.');
    }

    return prisma.$transaction(async (tx) => {
      // One confirmation at a time per lot, so two people cannot both add to the same count.
      await tx.$queryRaw`SELECT id FROM "product_lot_items" WHERE id = ${lotItemId}::uuid FOR UPDATE`;
      const item = await tx.productLotItem.findUnique({ where: { id: lotItemId } });
      if (!item || item.businessId !== businessId) {
        throw new HttpError(404, 'Không tìm thấy lô hàng.');
      }

      if (item.status === 'SCRAPPED') {
        throw new HttpError(409, 'Lô hàng đã hủy, không thể cách ly.');
      }

      // A lot handed to one employee stays theirs: the other employees do not touch its goods.
      assertScrapTaskHolder(actor, item.scrapAssignedToUserId);

      await assertVariantNotLockedForAudit(tx, businessId, item.variantId);

      const pending = await tx.scrapOrder.count({
        where: { businessId, lotItemId, status: 'PENDING' },
      });
      if (pending > 0) {
        throw new HttpError(
          409,
          'Lô hàng đang có phiếu hủy chờ duyệt (phiếu hủy đã cách ly toàn bộ lô). Hãy chờ chủ cửa hàng xử lý phiếu trước.',
        );
      }

      const balances = await tx.inventoryBalance.findMany({
        where: { businessId, lotItemId },
        select: { id: true, quantityOnHand: true, damagedQuantity: true },
      });
      const onHand = balances.reduce((sum, balance) => sum + balance.quantityOnHand, 0);
      const damaged = balances.reduce((sum, balance) => sum + balance.damagedQuantity, 0);
      const available = onHand + damaged;
      // The units already off the shelf: the lot may hold a defective quarantine without being
      // quarantined itself, because only its broken units left the shelf.
      const already = Math.min(available, item.quarantineQty ?? 0);
      const defectiveBefore = Math.min(already, item.quarantineDefectiveQty ?? 0);

      if (reason === 'DEFECTIVE' && defectiveBefore + quantity > available) {
        throw new HttpError(
          409,
          `Lô chỉ còn ${available} đơn vị và đã ghi nhận ${defectiveBefore} đơn vị lỗi, nên chỉ có thể ghi nhận thêm tối đa ${available - defectiveBefore} đơn vị lỗi.`,
        );
      }
      // Defective units come off the shelf first, then from the units already quarantined for being near expiry.
      const total = reason === 'DEFECTIVE' ? Math.max(already, Math.min(available, already + quantity)) : already + quantity;
      const defectiveAfter = reason === 'DEFECTIVE' ? defectiveBefore + quantity : defectiveBefore;

      if (reason === 'NEAR_EXPIRY' && total > available) {
        throw new HttpError(
          409,
          already > 0
            ? `Lô chỉ còn ${available} đơn vị và đã cách ly ${already}, nên chỉ có thể cách ly thêm tối đa ${available - already}.`
            : `Lô chỉ còn ${available} đơn vị, không thể cách ly ${quantity}.`,
        );
      }

      // A unit marked as defective is broken, so it leaves the sellable count and joins the broken
      // bucket. Only the units that are not broken yet move: the ones the count already knows as
      // broken are only marked, so the same unit is never counted twice.
      if (reason === 'DEFECTIVE') {
        const toMove = Math.max(0, defectiveAfter - damaged);
        if (toMove > 0) {
          let left = toMove;
          for (const balance of balances) {
            if (left <= 0) break;
            const take = Math.min(left, balance.quantityOnHand);
            if (take <= 0) continue;
            const moved = await tx.inventoryBalance.updateMany({
              where: { id: balance.id, quantityOnHand: { gte: take } },
              data: { quantityOnHand: { decrement: take }, damagedQuantity: { increment: take }, updatedAt: new Date() },
            });
            if (moved.count === 0) {
              throw new HttpError(409, 'Tồn kho của lô đã thay đổi, hãy kiểm tra lại số lượng hàng lỗi.');
            }
            left -= take;
          }
          if (left > 0) {
            throw new HttpError(409, 'Tồn kho của lô đã thay đổi, hãy kiểm tra lại số lượng hàng lỗi.');
          }
        }
      }

      const updated = await tx.productLotItem.update({
        where: { id: lotItemId },
        data: {
          // A lot that was not quarantined before stays sellable: only its broken units left the
          // shelf, so the good units of the lot can still be sold.
          status: item.status === 'QUARANTINED' || reason === 'NEAR_EXPIRY' ? 'QUARANTINED' : item.status,
          quarantineQty: total,
          quarantineDefectiveQty: defectiveAfter > 0 ? defectiveAfter : null,
          quarantinedAt: new Date(),
          quarantinedBy: actor.userId,
          quarantineNote: note ?? item.quarantineNote,
        },
        include: {
          lot: { select: { id: true, lotNumber: true } },
          variant: { select: { id: true, sku: true, template: { select: { name: true } } } },
        },
      });
      await tx.lotQuarantineEvent.create({
        data: { businessId, lotItemId, quantity, totalAfter: total, note, reason, createdBy: actor.userId },
      });

      return {
        ...updated,
        quarantine: {
          quantity: total, stock: available, defective: defectiveAfter, reason,
          state: total >= available ? 'FULL' : 'PARTIAL',
        },
      };
    });
  }

  /**
   * The lot item's handling history, newest first: every quarantine confirmation (with its reason) and every return slip
   * that took units of it back to the supplier (cancelled slips included, marked as such), each with who made it.
   */
  async quarantineHistory(businessId: string, lotItemId: string) {
    const item = await prisma.productLotItem.findFirst({ where: { id: lotItemId, businessId }, select: { id: true } });
    if (!item) throw new HttpError(404, 'Không tìm thấy lô hàng.');
    const [events, returnLines] = await Promise.all([
      prisma.lotQuarantineEvent.findMany({
        where: { businessId, lotItemId },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { id: true, quantity: true, totalAfter: true, note: true, reason: true, createdAt: true, user: { select: { id: true, fullName: true } } },
      }),
      prisma.vendorReturnItem.findMany({
        where: { lotItemId, return: { businessId } },
        take: 100,
        select: {
          id: true, returnQty: true,
          return: {
            select: {
              id: true, returnCode: true, status: true, createdAt: true,
              supplier: { select: { id: true, name: true } },
              createdByUser: { select: { id: true, fullName: true } },
            },
          },
        },
      }),
    ]);
    const returns = returnLines
      .map((line) => ({
        id: line.id, returnId: line.return.id, returnCode: line.return.returnCode, status: line.return.status,
        quantity: line.returnQty, supplier: line.return.supplier,
        createdAt: (line.return.createdAt ?? new Date(0)).toISOString(),
        createdBy: { id: line.return.createdByUser.id, fullName: line.return.createdByUser.fullName },
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      items: events.map((event) => ({
        id: event.id, quantity: event.quantity, totalAfter: event.totalAfter, note: event.note, reason: event.reason,
        createdAt: event.createdAt.toISOString(), createdBy: { id: event.user.id, fullName: event.user.fullName },
      })),
      returns,
    };
  }

  /**
   * Staff pull a quantity of one product off the shelf, for a product that has no lot item.
   * The quarantined quantity is recorded on the variant, the same way the lot flow records it on
   * the lot item, so the goods can then be scrapped.
   */
  async quarantineVariant(
    businessId: string,
    variantId: string,
    userId: string,
    body: { quantity?: unknown; note?: unknown },
  ): Promise<any> {
    const quantity = Number(body.quantity);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new HttpError(400, 'quantity must be a whole number greater than 0.');
    }

    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null;
    if (note && note.length > 500) {
      throw new HttpError(400, 'note must be 500 characters or fewer.');
    }

    return prisma.$transaction(async (tx) => {
      const variant = await tx.productVariant.findUnique({
        where: { id: variantId },
        include: { template: { select: { hasLotTracking: true } } },
      });
      if (!variant || variant.businessId !== businessId) {
        throw new HttpError(404, 'Variant not found');
      }
      // Hàng có lô phải cách ly ở cấp lô: ghi ở cấp SKU thì lô vẫn bán được, guard ở
      // checkout chỉ đọc cấp SKU khi sản phẩm không theo lô.
      if (variant.template.hasLotTracking) {
        throw new HttpError(400, 'This SKU is lot-tracked. Quarantine the lot item instead.');
      }

      await assertVariantNotLockedForAudit(tx, businessId, variantId);

      const pending = await tx.scrapOrder.count({
        where: { businessId, variantId, lotItemId: null, status: 'PENDING' },
      });
      if (pending > 0) {
        throw new HttpError(
          409,
          'This SKU has a scrap order waiting for review. Resolve it before changing the quarantine.',
        );
      }

      const balances = await tx.inventoryBalance.aggregate({
        where: { businessId, variantId, lotItemId: null },
        _sum: { quantityOnHand: true, damagedQuantity: true },
      });
      const available = (balances._sum.quantityOnHand ?? 0) + (balances._sum.damagedQuantity ?? 0);

      if (quantity > available) {
        throw new HttpError(
          409,
          `Quarantine quantity ${quantity} is more than the ${available} unit(s) of this SKU.`,
        );
      }

      // Mỗi variant chỉ giữ một dòng: lần cách ly sau thay thế lần trước.
      return tx.variantQuarantine.upsert({
        where: { businessId_variantId: { businessId, variantId } },
        create: {
          businessId,
          variantId,
          quarantineQty: quantity,
          quarantinedAt: new Date(),
          quarantinedBy: userId,
          quarantineNote: note,
        },
        update: {
          quarantineQty: quantity,
          quarantinedAt: new Date(),
          quarantinedBy: userId,
          quarantineNote: note,
          updatedAt: new Date(),
        },
        include: {
          variant: { select: { id: true, sku: true, template: { select: { name: true } } } },
        },
      });
    });
  }

  /** The variant-level quarantine of a SKU, or null when it is not quarantined. */
  async getVariantQuarantine(businessId: string, variantId: string) {
    const quarantine = await prisma.variantQuarantine.findFirst({
      where: { businessId, variantId },
      include: {
        variant: { select: { id: true, sku: true, template: { select: { name: true } } } },
      },
    });
    if (!quarantine) return null;
    return {
      id: quarantine.id,
      variantId: quarantine.variantId,
      sku: quarantine.variant.sku,
      productName: quarantine.variant.template.name,
      quarantineQty: quarantine.quarantineQty,
      quarantinedAt: quarantine.quarantinedAt,
      quarantinedBy: quarantine.quarantinedBy,
      quarantineNote: quarantine.quarantineNote,
    };
  }

  /**
   * The current handling of several lot items at once, keyed by id: the owner's alerts were written at the last analysis,
   * so they read this to show what was returned or quarantined since. Unknown ids are left out.
   */
  async lotItemsHandling(businessId: string, lotItemIds: string[]) {
    const ids = [...new Set(lotItemIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id)))].slice(0, 200);
    if (!ids.length) return {};
    const items = await prisma.productLotItem.findMany({ where: { id: { in: ids }, businessId }, select: this.itemSelect() });
    const views = items.map((item) => this.toItemView(item));
    await this.attachHandling(businessId, views);
    return Object.fromEntries(views.map((view) => [view.id, view.handling ?? null]));
  }

  /** One lot item's handling at its mark, for the lot's detail panel. */
  async lotItemHandling(businessId: string, lotItemId: string) {
    const item = await prisma.productLotItem.findFirst({ where: { id: lotItemId, businessId }, select: this.itemSelect() });
    if (!item) throw new HttpError(404, 'Không tìm thấy lô hàng.');
    const view = this.toItemView(item);
    await this.attachHandling(businessId, [view]);
    return view.handling ?? null;
  }

  /**
   * Staff put the goods back on the shelf: hàng kiểm tra lại thấy không hỏng thì bỏ cách ly.
   * Không xoá được khi còn phiếu hủy chờ duyệt, vì phiếu đó đang chờ đúng số hàng này.
   */
  async releaseVariantQuarantine(businessId: string, variantId: string): Promise<{ released: true }> {
    return prisma.$transaction(async (tx) => {
      const quarantine = await tx.variantQuarantine.findFirst({
        where: { businessId, variantId },
        select: { id: true },
      });
      if (!quarantine) {
        throw new HttpError(404, 'This SKU is not quarantined.');
      }

      await assertVariantNotLockedForAudit(tx, businessId, variantId);

      const pending = await tx.scrapOrder.count({
        where: { businessId, variantId, lotItemId: null, status: 'PENDING' },
      });
      if (pending > 0) {
        throw new HttpError(
          409,
          'This SKU has a scrap order waiting for review. Resolve it before releasing the quarantine.',
        );
      }

      await tx.variantQuarantine.delete({ where: { id: quarantine.id } });
      return { released: true };
    });
  }

  /**
   * Find all UNUSABLE lot items that should trigger notifications
   */
  async getUnusableLots(businessId: string): Promise<LotItemWithStatus[]> {
    const { lots } = await this.getLots(businessId, {
      status: 'UNUSABLE',
    });

    return lots.flatMap((lot) => lot.items);
  }

  /**
   * Get lot item inventory summary (on-hand + damaged)
   */
  async getLotInventorySummary(
    businessId: string,
    lotItemId: string,
  ): Promise<{
    onHand: number;
    damaged: number;
    total: number;
  }> {
    const balances = await prisma.inventoryBalance.findMany({
      where: {
        businessId,
        lotItemId,
      },
    });

    const onHand = balances.reduce((sum, b) => sum + b.quantityOnHand, 0);
    const damaged = balances.reduce((sum, b) => sum + b.damagedQuantity, 0);

    return {
      onHand,
      damaged,
      total: onHand + damaged,
    };
  }

  /**
   * Check if lot can be used for sales (FEFO validation)
   */
  canSellFromLot(
    dbStatus: string,
    expirationDate: Date,
  ): { allowed: boolean; reason?: string } {
    const effectiveStatus = this.lotStatusService.getEffectiveStatus(
      dbStatus,
      expirationDate,
    );

    if (effectiveStatus === 'SCRAPPED') {
      return { allowed: false, reason: 'Lot has been scrapped' };
    }

    if (effectiveStatus === 'QUARANTINED') {
      return { allowed: false, reason: 'Lot is in quarantine' };
    }

    if (effectiveStatus === 'UNUSABLE') {
      return { allowed: false, reason: 'Lot is expired or near expiry' };
    }

    return { allowed: true };
  }

  /**
   * Hook for POS checkout: throws a 409 naming every lot item that cannot be sold
   * (UNUSABLE, QUARANTINED or SCRAPPED). Pass the checkout transaction as tx
   * so the check and the sale see the same data. Items from another business count as not found.
   */
  async assertLotItemsSellable(
    businessId: string,
    lotItemIds: string[],
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const ids = [...new Set(lotItemIds)];
    if (ids.length === 0) return;

    const db = tx ?? prisma;
    const items = await db.productLotItem.findMany({
      where: { businessId, id: { in: ids } },
      select: {
        id: true,
        status: true,
        expirationDate: true,
        lot: { select: { lotNumber: true } },
        variant: { select: { sku: true } },
        scrapOrders: { where: { status: "PENDING" }, select: { scrapCode: true }, take: 1 },
      },
    });

    const foundIds = new Set(items.map((item) => item.id));
    const missing = ids.filter((id) => !foundIds.has(id));
    if (missing.length > 0) {
      throw new HttpError(404, `Lot item not found: ${missing.join(', ')}`);
    }

    const blocked = items
      .map((item) => {
        const scrapOrder = item.scrapOrders[0];
        const verdict = scrapOrder
          ? { allowed: false, reason: `Đang chờ duyệt phiếu hủy ${scrapOrder.scrapCode}` }
          : this.canSellFromLot(item.status, item.expirationDate);
        return { item, verdict };
      })
      .filter((entry) => !entry.verdict.allowed);

    if (blocked.length > 0) {
      const detail = blocked
        .map((entry) => `${entry.item.lot.lotNumber} / ${entry.item.variant.sku} (${entry.verdict.reason})`)
        .join('; ');
      throw new HttpError(409, `These lots cannot be sold: ${detail}`);
    }
  }

  /**
   * The lot item a scanned label points at.
   *
   * The barcode sits on the lot item and not on the batch, because the lot item is the unit a
   * stock audit counts: an audit row points at a lot item id. So a scan names exactly one row,
   * with no need to pick a SKU by hand.
   *
   * The code is read case-insensitively and with the spaces around it removed, because the
   * staff type it or read it off a label by eye.
   */
  async findLotItemByBarcode(businessId: string, barcode: string): Promise<ScannedLotItem> {
    const code = String(barcode ?? "").trim().toUpperCase();
    if (!code) {
      throw new HttpError(400, "Mã lô không hợp lệ.");
    }

    const item = await prisma.productLotItem.findFirst({
      where: { businessId, barcode: { equals: code, mode: "insensitive" } },
      select: {
        id: true,
        barcode: true,
        manufacturingDate: true,
        expirationDate: true,
        status: true,
        lot: { select: { id: true, lotNumber: true } },
        variant: {
          select: {
            id: true,
            sku: true,
            barcode: true,
            template: { select: { id: true, name: true, imageUrl: true, hasLotTracking: true } },
            variantAttributeValues: {
              select: { attributeValue: { select: { value: true } } },
            },
          },
        },
        inventoryBalances: { select: { quantityOnHand: true, damagedQuantity: true } },
        // Only an order waiting for the Owner keeps the lot out of an audit. A rejected or
        // cancelled order is settled, so the lot can be counted again.
        scrapOrders: {
          where: { status: "PENDING" },
          select: { id: true, scrapCode: true, status: true },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
    });

    if (!item) {
      throw new HttpError(404, "Không tìm thấy lô hàng với mã này.");
    }

    const effectiveStatus = this.lotStatusService.getEffectiveStatus(item.status, item.expirationDate);
    const scrapOrder = item.scrapOrders[0] ?? null;

    return {
      lotItemId: item.id,
      barcode: item.barcode,
      lotId: item.lot.id,
      lotNumber: item.lot.lotNumber,
      variantId: item.variant.id,
      sku: item.variant.sku,
      variantBarcode: item.variant.barcode,
      attributeText: item.variant.variantAttributeValues
        .map((value) => value.attributeValue.value)
        .join(" · "),
      productId: item.variant.template.id,
      productName: item.variant.template.name,
      productImageUrl: item.variant.template.imageUrl,
      hasLotTracking: Boolean(item.variant.template.hasLotTracking),
      manufacturingDate: item.manufacturingDate,
      expirationDate: item.expirationDate,
      onHand: item.inventoryBalances.reduce((sum, balance) => sum + balance.quantityOnHand, 0),
      dbStatus: item.status,
      effectiveStatus,
      isScrapped: effectiveStatus === "SCRAPPED",
      isQuarantined: effectiveStatus === "QUARANTINED",
      // A lot whose scrap decision is still open cannot be put into an audit. A settled order
      // (rejected, cancelled, completed) does not block it.
      hasOpenScrapOrder: scrapOrder?.status === "PENDING",
    };
  }
}

import type { Prisma } from "@prisma/client";

import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import { mergeExpiry } from "../../ai-insights/expiry-thresholds";
import { loadInsightSettings } from "../../ai-insights/settings-store";
import { loadExpiryOverrides } from "../../ai-insights/sku-expiry-thresholds";
import { addDays, businessToday, daysBetween } from "../../ai-insights/snapshot/build-snapshot";
import { lotsReturnTerms, NO_RETURN_TERMS, type LotReturnTerms } from "../../purchases/lot-return-terms";
import { appliedPolicies, cycleStart, returnedInCycle, type ReturnCycle } from "../../purchases/return-policy";

/**
 * What happens to a lot near its expiry, worked out the same way for every screen (the alerts, the staff's list, the lot
 * list, the return slip and the lot simulation).
 *
 * The shop stops selling a lot at its handling mark. The mark is the SKU's `clearanceDays` (or the shop's), unless the
 * supplier's return window opens earlier: then the mark moves up to the window, so the lot is dealt with while it can
 * still go back. At the mark the lot goes back to the supplier when its return terms allow it now; otherwise it is pulled
 * off the shelf (quarantined) and waits, for the window to open or for its expiry and the scrap order. A lot that can go
 * back may still be quarantined first, and quarantined units can still be returned.
 */

/**
 * ELIGIBLE: it can go back today. NOT_YET: it will, once it has `maxDaysLeft` days left. WINDOW_PASSED: it has fewer days
 * left than the supplier accepts. CAP_REACHED: the supplier's cap for the cycle is used up. BELOW_MIN_ORDER: its order was
 * smaller than the policy's minimum. NOT_RETURNABLE: the supplier does not take it back. NOT_STATED: nobody stated it.
 */
export type ReturnStatus = "ELIGIBLE" | "NOT_YET" | "WINDOW_PASSED" | "CAP_REACHED" | "BELOW_MIN_ORDER" | "NOT_RETURNABLE" | "NOT_STATED";
export type QuarantineState = "NONE" | "PARTIAL" | "FULL";
export type HandlingStage = "BEFORE_MARK" | "AT_MARK" | "EXPIRED";
/**
 * NONE: nothing to do yet. RETURN: make the return slip. QUARANTINE: pull the rest off the shelf. WAIT_RETURN: all of it
 * is off the shelf, waiting for the return window. WAIT_EXPIRY: all of it is off the shelf, waiting for its expiry.
 * SCRAP: it has expired, follow the scrap order.
 */
export type NextAction = "NONE" | "RETURN" | "QUARANTINE" | "WAIT_RETURN" | "WAIT_EXPIRY" | "SCRAP";

export type ReturnCap = { maxQty: number; cycle: ReturnCycle; used: number; remaining: number; cycleStart: string };

export type LotReturnInfo = {
  status: ReturnStatus;
  source: LotReturnTerms["source"];
  supplier: { id: string; name: string } | null;
  /** RECEIPT: from the lot's receipt; CATALOG: the SKU's supplier in the catalog, for a lot no receipt holds. */
  supplierFrom: "RECEIPT" | "CATALOG" | null;
  receipt: { id: string; code: string } | null;
  refundPct: number | null;
  /** The window the lot can go back in; a returnable lot with no window stated goes back from the handling mark to its expiry. */
  minDaysLeft: number | null;
  maxDaysLeft: number | null;
  windowStated: boolean;
  /** First and last day it can go back. */
  opensOn: string | null;
  deadline: string | null;
  minOrderQty: number | null;
  orderedQty: number | null;
  cap: ReturnCap | null;
  /** Units that can go back today: the stock, within what is left of the cap. */
  returnableQty: number;
};

export type LotHandling = {
  lotItemId: string;
  today: string;
  daysToExpiry: number;
  /** The SKU's (or the shop's) mark, and the mark that applies to this lot. */
  clearanceDays: number;
  markDays: number;
  markDate: string;
  markBy: "SKU" | "SUPPLIER";
  stage: HandlingStage;
  /** Units of the lot in stock (on hand and damaged) and how many of them were pulled off the shelf. */
  stock: number;
  /**
   * The units of the lot that are broken: they sit in the damaged bucket, not in the sellable
   * count, so they are the ones that may be scrapped while the rest of the lot stays sellable.
   */
  broken: number;
  quarantined: number;
  quarantine: QuarantineState;
  /** Of the quarantined units, how many are defective: kept off the shelf instead of going back near expiry. */
  defective: number;
  /** Units still on the shelf (stock less what is quarantined). */
  onShelf: number;
  /** What already went back to the supplier from this lot (return slips not cancelled), whatever the reason. */
  returned: { quantity: number; slips: number; lastAt: string | null };
  /** What becomes of what is left at the mark: back to the supplier or quarantined until it can be scrapped. */
  handling: "RETURN" | "QUARANTINE";
  return: LotReturnInfo;
  nextAction: NextAction;
};

export type HandlingInput = {
  lotItemId: string;
  expirationDate: string;
  today: string;
  clearanceDays: number;
  onHand: number;
  damaged: number;
  status: string;
  quarantineQty: number | null;
  /** How many of the quarantined units are defective; left out: none. */
  defectiveQty?: number | null;
  terms: LotReturnTerms;
  cap: { maxQty: number; cycle: ReturnCycle; used: number } | null;
  /** What already went back to the supplier from this lot; left out: nothing. */
  returned?: { quantity: number; slips: number; lastAt: string | null };
};

const RETURN_LATER: ReadonlySet<ReturnStatus> = new Set(["ELIGIBLE", "NOT_YET"]);

/** The handling of one lot from its numbers; no database. */
export function handlingOf(input: HandlingInput): LotHandling {
  const { terms, today, expirationDate, clearanceDays } = input;
  const daysToExpiry = daysBetween(today, expirationDate);
  const returnable = terms.returnable === true;
  const windowStated = returnable && terms.minDaysLeft !== null && terms.maxDaysLeft !== null;
  const window = returnable ? (windowStated ? { min: terms.minDaysLeft!, max: terms.maxDaysLeft! } : { min: 0, max: clearanceDays }) : null;
  const markBy = window && window.max > clearanceDays ? "SUPPLIER" : "SKU";
  const markDays = markBy === "SUPPLIER" ? window!.max : clearanceDays;
  const stage: HandlingStage = daysToExpiry <= 0 ? "EXPIRED" : daysToExpiry <= markDays ? "AT_MARK" : "BEFORE_MARK";

  const stock = Math.max(0, input.onHand) + Math.max(0, input.damaged);
  // The broken units of the lot: the damaged bucket holds them, and the marker of the units staff
  // pulled off the shelf as defective keeps them visible when the count does not know them yet.
  const broken = Math.min(stock, Math.max(Math.max(0, input.damaged), Math.max(0, input.defectiveQty ?? 0)));
  // A lot quarantined before the count was kept (or by a scrap order with no count) is taken as wholly off the shelf.
  const counted = input.quarantineQty ?? (input.status === "QUARANTINED" ? stock : 0);
  const quarantined = Math.min(stock, Math.max(0, counted));
  const quarantine: QuarantineState = quarantined <= 0 || stock <= 0 ? "NONE" : quarantined >= stock ? "FULL" : "PARTIAL";
  // Defective units stay quarantined; they are not offered for a near-expiry return.
  const defective = Math.min(quarantined, Math.max(0, input.defectiveQty ?? 0));
  const onShelf = stock - quarantined;
  // The broken units are not sellable and do not go back to the supplier as near-expiry goods.
  const returnableStock = stock - broken;

  const cap = input.cap ? { ...input.cap, remaining: Math.max(0, input.cap.maxQty - input.cap.used), cycleStart: cycleStart(today, input.cap.cycle) } : null;
  let status: ReturnStatus;
  if (terms.returnable === null) status = "NOT_STATED";
  else if (!returnable) status = terms.minOrderQty !== null && terms.orderedQty !== null && terms.orderedQty < terms.minOrderQty ? "BELOW_MIN_ORDER" : "NOT_RETURNABLE";
  else if (daysToExpiry > window!.max) status = "NOT_YET";
  else if (daysToExpiry < Math.max(1, window!.min)) status = "WINDOW_PASSED";
  else if (cap && cap.remaining <= 0) status = "CAP_REACHED";
  else status = "ELIGIBLE";

  const returnInfo: LotReturnInfo = {
    status,
    source: terms.source,
    supplier: terms.supplier ? { id: terms.supplier.id, name: terms.supplier.name } : null,
    supplierFrom: terms.supplierFrom,
    receipt: terms.receipt ? { id: terms.receipt.id, code: terms.receipt.code } : null,
    refundPct: returnable ? terms.refundPct ?? 0 : null,
    minDaysLeft: window?.min ?? null,
    maxDaysLeft: window?.max ?? null,
    windowStated,
    opensOn: window ? addDays(expirationDate, -window.max) : null,
    deadline: window ? addDays(expirationDate, -Math.max(1, window.min)) : null,
    minOrderQty: terms.minOrderQty,
    orderedQty: terms.orderedQty,
    cap,
    returnableQty: status === "ELIGIBLE" ? Math.max(0, Math.min(returnableStock, cap ? cap.remaining : returnableStock)) : 0,
  };

  let nextAction: NextAction = "NONE";
  if (stock <= 0 || stage === "BEFORE_MARK") nextAction = "NONE";
  else if (stage === "EXPIRED") nextAction = "SCRAP";
  // A lot that can go back still offers the choice: return what can go back, or quarantine (defective goods, say).
  else if (status === "ELIGIBLE" && returnInfo.returnableQty > 0) nextAction = "RETURN";
  else if (quarantine !== "FULL") nextAction = "QUARANTINE";
  else nextAction = status === "NOT_YET" ? "WAIT_RETURN" : "WAIT_EXPIRY";

  return {
    lotItemId: input.lotItemId, today, daysToExpiry, clearanceDays, markDays, markDate: addDays(expirationDate, -markDays), markBy, stage,
    stock, broken, quarantined, quarantine, defective, onShelf, returned: input.returned ?? { quantity: 0, slips: 0, lastAt: null }, handling: RETURN_LATER.has(status) ? "RETURN" : "QUARANTINE", return: returnInfo, nextAction,
  };
}

export type LotForHandling = {
  id: string;
  variantId: string;
  expirationDate: Date;
  status: string;
  quarantineQty: number | null;
  /** How many of the quarantined units are defective; left out: none. */
  quarantineDefectiveQty?: number | null;
  onHand: number;
  damaged: number;
};

/**
 * The handling of many lots at once: the shop's and SKUs' marks, each lot's return terms, and what is left of each
 * supplier's return cap this cycle.
 */
export async function loadLotHandling(businessId: string, lots: LotForHandling[], options: { today?: string; db?: Prisma.TransactionClient; /** false: skip what was returned (only the stage is needed). */ withReturns?: boolean } = {}): Promise<Map<string, LotHandling>> {
  const result = new Map<string, LotHandling>();
  if (!lots.length) return result;
  const db = options.db ?? prisma;
  const variantIds = [...new Set(lots.map((lot) => lot.variantId))];
  const [today, settings, overrides, terms, returnLines] = await Promise.all([
    options.today ?? businessToday(),
    loadInsightSettings(businessId),
    loadExpiryOverrides(businessId, variantIds),
    lotsReturnTerms(businessId, lots.map((lot) => lot.id), db),
    // What already went back to the supplier from each lot. A return slip takes the stock off when it is made.
    options.withReturns === false ? Promise.resolve([]) : db.vendorReturnItem.findMany({
      where: { lotItemId: { in: lots.map((lot) => lot.id) }, return: { businessId, status: { not: "CANCELLED" } } },
      select: { lotItemId: true, returnId: true, returnQty: true, return: { select: { createdAt: true } } },
    }),
  ]);
  const returnedBy = new Map<string, { quantity: number; slips: Set<string>; lastAt: Date | null }>();
  for (const line of returnLines) {
    if (!line.lotItemId) continue;
    const row = returnedBy.get(line.lotItemId) ?? { quantity: 0, slips: new Set<string>(), lastAt: null };
    row.quantity += line.returnQty;
    row.slips.add(line.returnId);
    if (line.return.createdAt && (!row.lastAt || line.return.createdAt > row.lastAt)) row.lastAt = line.return.createdAt;
    returnedBy.set(line.lotItemId, row);
  }

  // The cap is the supplier's current one, counted over every return slip of the cycle.
  const pairs = lots.flatMap((lot) => {
    const supplier = terms.get(lot.id)?.supplier;
    return supplier && terms.get(lot.id)?.returnable === true ? [{ supplierId: supplier.id, variantId: lot.variantId }] : [];
  });
  const policies = await appliedPolicies(db, businessId, pairs);
  const capped = pairs.flatMap((pair) => {
    const policy = policies.get(`${pair.supplierId}:${pair.variantId}`);
    return policy?.maxReturnQty && policy.returnCycle ? [{ ...pair, cycle: policy.returnCycle }] : [];
  });
  const used = await returnedInCycle(db, businessId, today, capped);

  for (const lot of lots) {
    const lotTerms = terms.get(lot.id) ?? NO_RETURN_TERMS;
    const policy = lotTerms.supplier ? policies.get(`${lotTerms.supplier.id}:${lot.variantId}`) : undefined;
    const cap = lotTerms.supplier && policy?.maxReturnQty && policy.returnCycle
      ? { maxQty: policy.maxReturnQty, cycle: policy.returnCycle, used: used.get(`${lotTerms.supplier.id}:${lot.variantId}:${policy.returnCycle}`) ?? 0 }
      : null;
    result.set(lot.id, handlingOf({
      lotItemId: lot.id,
      expirationDate: lot.expirationDate.toISOString().slice(0, 10),
      today,
      clearanceDays: mergeExpiry(settings.expiry, overrides.get(lot.variantId)).clearanceDays,
      onHand: lot.onHand,
      damaged: lot.damaged,
      status: lot.status,
      quarantineQty: lot.quarantineQty,
      defectiveQty: lot.quarantineDefectiveQty ?? null,
      terms: lotTerms,
      cap,
      returned: (() => {
        const row = returnedBy.get(lot.id);
        return row ? { quantity: row.quantity, slips: row.slips.size, lastAt: row.lastAt?.toISOString() ?? null } : undefined;
      })(),
    }));
  }
  return result;
}

/** The handling of several lots, read from the database, keyed by lot item id. Lots not in the shop are left out. */
export async function lotsHandling(businessId: string, lotItemIds: string[], db: Prisma.TransactionClient = prisma): Promise<Map<string, LotHandling>> {
  const ids = [...new Set(lotItemIds)];
  if (!ids.length) return new Map();
  const lots = await db.productLotItem.findMany({
    where: { id: { in: ids }, businessId },
    select: { id: true, variantId: true, expirationDate: true, status: true, quarantineQty: true, quarantineDefectiveQty: true, inventoryBalances: { select: { quantityOnHand: true, damagedQuantity: true } } },
  });
  return loadLotHandling(businessId, lots.map((lot) => ({
    id: lot.id, variantId: lot.variantId, expirationDate: lot.expirationDate, status: lot.status, quarantineQty: lot.quarantineQty, quarantineDefectiveQty: lot.quarantineDefectiveQty,
    onHand: lot.inventoryBalances.reduce((sum, row) => sum + row.quantityOnHand, 0),
    damaged: lot.inventoryBalances.reduce((sum, row) => sum + row.damagedQuantity, 0),
  })), { db });
}

/**
 * Alerts about a lot carry its handling as it was at the last analysis. This swaps in the handling as it is now, so an
 * alert shows the units returned or quarantined since, and what is left. Alerts with no stored handling are left as
 * they are; when the handling cannot be read the stored one stays.
 */
export async function withLiveLotHandling<T extends { lotItemId: string | null; metrics: unknown }>(businessId: string, items: T[]): Promise<T[]> {
  const hasHandling = (item: T) => Boolean(item.lotItemId && item.metrics && typeof item.metrics === "object" && (item.metrics as Record<string, unknown>).lotHandling);
  const ids = items.filter(hasHandling).map((item) => item.lotItemId as string);
  if (!ids.length) return items;
  let live: Map<string, LotHandling>;
  try {
    live = await lotsHandling(businessId, ids);
  } catch (error) {
    console.warn("[lot-handling] could not refresh the handling of the alerts' lots:", error instanceof Error ? error.message : error);
    return items;
  }
  return items.map((item) => {
    const handling = hasHandling(item) ? live.get(item.lotItemId as string) : undefined;
    return handling ? { ...item, metrics: { ...(item.metrics as Record<string, unknown>), lotHandling: handling } } : item;
  });
}

/** The handling of one lot, read from the database. Null when the lot is not in the shop. */
export async function lotHandling(businessId: string, lotItemId: string, db: Prisma.TransactionClient = prisma): Promise<LotHandling | null> {
  const lot = await db.productLotItem.findFirst({
    where: { id: lotItemId, businessId },
    select: { id: true, variantId: true, expirationDate: true, status: true, quarantineQty: true, quarantineDefectiveQty: true, inventoryBalances: { select: { quantityOnHand: true, damagedQuantity: true } } },
  });
  if (!lot) return null;
  const map = await loadLotHandling(businessId, [{
    id: lot.id, variantId: lot.variantId, expirationDate: lot.expirationDate, status: lot.status, quarantineQty: lot.quarantineQty, quarantineDefectiveQty: lot.quarantineDefectiveQty,
    onHand: lot.inventoryBalances.reduce((sum, row) => sum + row.quantityOnHand, 0),
    damaged: lot.inventoryBalances.reduce((sum, row) => sum + row.damagedQuantity, 0),
  }], { db });
  return map.get(lot.id) ?? null;
}

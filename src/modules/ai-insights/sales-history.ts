import type { PromotionNote } from "./promotion-notes";
import { addDays } from "./snapshot/build-snapshot";
import { SALES_WINDOW_DAYS, type IncomingSupply, type VariantSnapshot } from "./types";

export interface SalesHistoryDay {
  day: string;
  /** Net units sold that day (returns taken off), as the alert rules count them. */
  units: number;
  /** The day closed with no stock, so sales may understate demand. */
  outOfStock: boolean;
}

export interface SalesHistory {
  /** The last complete sales day. */
  asOf: string;
  stockAvailable: number;
  ageDays: number;
  daysSinceLastSale: number | null;
  /** Oldest first; the last day is `asOf`. */
  days: SalesHistoryDay[];
  /** Open purchase orders not yet received. */
  incoming: Array<Pick<IncomingSupply, "poId" | "poCode" | "qty" | "arrivalDate" | "overdue">>;
  /** Promotions that cut this product's price in these days or are running or coming up; null when they could not be read. */
  promotions: PromotionNote[] | null;
}

/** The sales of a product over the analysis window, from the same series the alert rules read. */
export function buildSalesHistory(variant: VariantSnapshot, asOf: string, promotions: PromotionNote[] | null = null): SalesHistory {
  const first = addDays(asOf, -(SALES_WINDOW_DAYS - 1));
  return {
    asOf,
    stockAvailable: variant.stockAvailable,
    ageDays: variant.ageDays,
    daysSinceLastSale: variant.daysSinceLastSale,
    days: variant.dailySales.map((units, index) => ({
      day: addDays(first, index),
      units,
      outOfStock: variant.stockoutDays[index] === true,
    })),
    incoming: (variant.incoming ?? []).map((po) => ({ poId: po.poId, poCode: po.poCode, qty: po.qty, arrivalDate: po.arrivalDate, overdue: po.overdue })),
    promotions,
  };
}

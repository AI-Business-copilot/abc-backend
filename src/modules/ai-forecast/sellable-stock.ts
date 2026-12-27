import { mergeExpiry } from "../ai-insights/expiry-thresholds";
import { DEFAULT_SETTINGS } from "../ai-insights/settings";
import { daysBetween } from "../ai-insights/snapshot/build-snapshot";
import type { InsightSettings, VariantSnapshot } from "../ai-insights/types";
import { PROJECTION_DAYS, type Arrival, type StockoutProjection } from "./stockout";

/**
 * The stock that can be sold, day by day: one walk for the stock-out alert, the low-stock alert, the suggestion, the plan
 * and the chart, so none of them counts goods another one leaves out.
 *
 * A lot stops selling at its handling mark (the SKU's clearance days before expiry, or earlier when the supplier's return
 * window opens earlier; the till refuses it from then on): it sells on the days before the mark and what is left is taken
 * out at the start of the mark day. A lot already at or past its mark is not counted at all, whatever its status says;
 * this only leaves it out of the walk and changes nothing in the stock or the lot. Damaged units, unusable and quarantined
 * lots and lots past their expiry are already out of `stockAvailable`, so they are not taken out a second time.
 *
 * Stock outside lots and goods on the way have no date the system knows of: no expiry is assumed for them within the
 * projected days. That does not mean they do not expire, only that its effect is not counted.
 *
 * Each day: the goods due that day arrive, then what can no longer be sold is taken out, then the day's sales are met
 * first from the lot that stops selling first (first-expired-first-out) and from the undated stock after the lots. The
 * stock never goes below zero; sales it cannot meet are lost, not carried to the next day.
 */

/** A lot that can still be sold: on days 0 .. sellDays − 1; what is left is taken out at the start of day `sellDays`. */
export interface DatedLot {
  qty: number;
  sellDays: number;
}

export interface OpeningStock {
  /** Lots before their mark, the one that stops selling first first. */
  lots: DatedLot[];
  /** Stock outside lots (no date known). */
  undated: number;
  /** What can be sold today: the lots before their mark and the undated stock. */
  sellableNow: number;
  /** Units of lots already at or past their mark, still in stock: to hand back or pull, not to sell. */
  atMarkUnits: number;
}

const USABLE = new Set(["HEALTHY", "WARNING"]);
const EPS = 1e-9;

/** The stock a product starts the walk with, split into its lots by the day each stops selling. */
export function openingStock(v: VariantSnapshot, today: string, settings: InsightSettings = DEFAULT_SETTINGS): OpeningStock {
  const clearanceDays = mergeExpiry(settings?.expiry ?? DEFAULT_SETTINGS.expiry, v.expiryOverride).clearanceDays;
  let lots: DatedLot[] = [];
  let lotUnits = 0;
  let atMarkUnits = 0;
  for (const lot of v.lots ?? []) {
    if (!USABLE.has(lot.status) || !(lot.quantity > 0)) continue;
    const daysToExpiry = daysBetween(today, lot.expirationDate);
    // Expiring today or earlier: already out of the stock counted (`stockAvailable`).
    if (daysToExpiry <= 0) continue;
    lotUnits += lot.quantity;
    const sellDays = daysToExpiry - (lot.handling?.markDays ?? clearanceDays);
    if (sellDays <= 0) atMarkUnits += lot.quantity;
    else lots.push({ qty: lot.quantity, sellDays });
  }
  lots.sort((a, b) => a.sellDays - b.sellDays);
  const total = Math.max(0, v.stockAvailable);
  // The lots are part of `stockAvailable`; if they ever add up to more, the later ones are cut so nothing is counted twice.
  if (lotUnits > total) {
    let over = lotUnits - total;
    const cut = Math.min(over, atMarkUnits);
    atMarkUnits -= cut;
    over -= cut;
    for (let index = lots.length - 1; index >= 0 && over > 0; index--) {
      const take = Math.min(over, lots[index].qty);
      lots[index] = { ...lots[index], qty: lots[index].qty - take };
      over -= take;
    }
    lots = lots.filter((lot) => lot.qty > 0);
    lotUnits = total;
  }
  const undated = Math.max(0, total - lotUnits);
  return { lots, undated, sellableNow: undated + lots.reduce((sum, lot) => sum + lot.qty, 0), atMarkUnits };
}

/** The walk with nothing but undated stock: what a product without lots starts from. */
export const undatedStock = (stock: number): OpeningStock => ({ lots: [], undated: Math.max(0, stock), sellableNow: Math.max(0, stock), atMarkUnits: 0 });

export interface SellableWalk extends StockoutProjection {
  /** Stock that can be sold at the end of each day. */
  levels: number[];
  /** Sales the stock could not meet each day. */
  unmet: number[];
  /** Units taken out at the start of each day because their lot reached its mark. */
  writeOff: number[];
}

/**
 * The walk itself. With no lots it is the same arithmetic as the plain walk of all the stock (`projectStockLevels`), so a
 * product without lots gets exactly the figures it had before.
 */
export function projectSellableLevels(
  opening: Pick<OpeningStock, "lots" | "undated">,
  demand: number | readonly number[],
  arrivals: Arrival[],
  horizonDays = PROJECTION_DAYS,
): SellableWalk {
  const rates = typeof demand === "number" ? (Array(horizonDays).fill(demand) as number[]) : demand;
  const days = Math.min(horizonDays, rates.length);
  const lots = opening.lots.map((lot) => ({ ...lot })).sort((a, b) => a.sellDays - b.sellDays);
  let undated = Math.max(0, opening.undated);
  const levels: number[] = [];
  const unmet: number[] = [];
  const writeOff: number[] = [];
  let stockoutOffset: number | null = null;
  for (let day = 0; day < days; day++) {
    for (const arrival of arrivals) if (arrival.offset === day) undated += arrival.qty;
    let gone = 0;
    for (const lot of lots) {
      if (lot.sellDays <= day && lot.qty > 0) {
        gone += lot.qty;
        lot.qty = 0;
      }
    }
    writeOff.push(gone);
    let need = rates[day];
    for (const lot of lots) {
      if (need <= 0) break;
      if (lot.qty <= 0) continue;
      const take = Math.min(lot.qty, need);
      lot.qty -= take;
      need -= take;
    }
    if (need < EPS && need !== rates[day]) need = 0;
    undated -= need;
    if (undated < 0) {
      if (stockoutOffset === null) stockoutOffset = day;
      unmet.push(-undated);
      undated = 0;
    } else unmet.push(0);
    levels.push(lots.reduce((sum, lot) => sum + lot.qty, undated));
  }
  return { stockoutOffset, firstArrivalOffset: arrivals.length ? arrivals[0].offset : null, levels, unmet, writeOff };
}

export const sumBetween = (values: readonly number[], from: number, to: number) =>
  values.slice(Math.max(0, from), Math.max(0, to)).reduce((sum, value) => sum + value, 0);

export interface SellableStock {
  opening: OpeningStock;
  /** The walk without anything more ordered (only the orders on the way arrive); null without a pace to walk with. */
  walk: SellableWalk | null;
  /** Units expected to reach their mark unsold within the projected days. */
  unsellableLotUnits: number;
  /** What can be sold today less what is expected to reach its mark unsold: the stock the order position counts. */
  sellableStock: number;
}

/** The opening stock and its walk for a product at a given pace (null or 0: no walk, nothing expected to go to waste). */
export function sellableStockOf(
  v: VariantSnapshot,
  today: string,
  settings: InsightSettings | undefined,
  demand: number | readonly number[] | null,
  arrivals: Arrival[] = [],
): SellableStock {
  const opening = openingStock(v, today, settings);
  const walk = demand === null || (typeof demand === "number" && !(demand > 0)) || (typeof demand !== "number" && demand.length === 0)
    ? null
    : projectSellableLevels(opening, demand, arrivals);
  const unsellableLotUnits = walk ? walk.writeOff.reduce((sum, value) => sum + value, 0) : 0;
  return { opening, walk, unsellableLotUnits, sellableStock: Math.max(0, opening.sellableNow - unsellableLotUnits) };
}

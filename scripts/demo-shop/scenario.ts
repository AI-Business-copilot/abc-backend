/**
 * The demo shop's story, in days relative to the day the script runs (0 = today, -1 = yesterday). Nothing here touches
 * the database: it says what customers want each day and which events happen, and the runner plays it through the
 * services. The same seed gives the same story.
 */
import { PRODUCTS, productByCode, variantsOf, type ProductSpec } from "./catalog";

// ---------------------------------------------------------------------------------------------------------------
// Dates (ISO days in the shop's time zone, Asia/Ho_Chi_Minh = UTC+7).

export const VN_OFFSET_MS = 7 * 3600_000;

export const isoDay = (moment: Date | number) => new Date(+moment + VN_OFFSET_MS).toISOString().slice(0, 10);

export function addDays(iso: string, days: number) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** The moment `minutes` after midnight of that day in the shop. */
export const atShop = (iso: string, minutes: number) => new Date(Date.parse(`${iso}T00:00:00Z`) - VN_OFFSET_MS + minutes * 60_000);

/** 0 = Sunday ... 6 = Saturday. */
export const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();
export const dayOfMonth = (iso: string) => Number(iso.slice(8, 10));

export const hm = (hours: number, minutes = 0) => hours * 60 + minutes;

// ---------------------------------------------------------------------------------------------------------------
// Random numbers that repeat for the same seed.

export function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Random = ReturnType<typeof random>;

export function poisson(rng: Random, mean: number) {
  if (mean <= 0) return 0;
  const limit = Math.exp(-mean);
  let count = 0;
  let product = rng();
  while (product > limit) {
    count += 1;
    product *= rng();
  }
  return count;
}

export const seedOf = (text: string) => [...text].reduce((hash, char) => Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0, 2166136261);

// ---------------------------------------------------------------------------------------------------------------
// The story.

/** Days the weekly analysis runs on, as the shop's scheduled job would have. */
export const ANALYSIS_DAYS = [-35, -28, -21, -14, -7, 0];

/** Products that only reach the shelf later. */
export const LAUNCHES: Record<string, number> = { "MP-DAUGOI": -18 };

export const PROMOTIONS = [
  { key: "NON", name: "Giảm 30% nón lưỡi trai", product: "TT-NON", percent: 30, from: -20, to: 10 },
  { key: "XITKHOANG", name: "Xả hàng xịt khoáng 45%", product: "MP-XITKHOANG", percent: 45, from: -14, to: 7 },
];

/** A store-wide sale on the last "double day" (11/11, 12/12 ...) of the history, as shops in Vietnam run them. */
export function doubleDay(firstDay: number, today: string) {
  for (let day = -1; day >= firstDay; day -= 1) {
    const iso = addDays(today, day);
    if (Number(iso.slice(5, 7)) === dayOfMonth(iso)) return day;
  }
  return null;
}

export interface SpecialLot {
  /** Tag in the lot number, so the story can find the lot again. */
  tag: string;
  product: string;
  /** The day it arrives (the opening stock arrives on the first day). */
  day: number | "OPENING";
  expiryDay: number;
  /** Units the lot should still hold on `leftDay`, when the shop stops selling it. */
  leftover: number;
  leftDay: number;
}

/**
 * Lots with a short life, each one heading for a different end: returned in time, quarantined and waiting for the return
 * window, scrapped, or forgotten past expiry. Their size is worked out from the demand so roughly `leftover` units are
 * still there when the lot reaches its mark.
 */
export const SPECIAL_LOTS: SpecialLot[] = [
  { tag: "TN1", product: "MP-TONER", day: "OPENING", expiryDay: -4, leftover: 15, leftDay: -34 },
  { tag: "MN0", product: "MP-MATNA", day: "OPENING", expiryDay: -2, leftover: 15, leftDay: -47 },
  { tag: "KDA0", product: "MP-KDA", day: "OPENING", expiryDay: -1, leftover: 16, leftDay: -46 },
  { tag: "XK0", product: "MP-XITKHOANG", day: "OPENING", expiryDay: 12, leftover: 14, leftDay: -18 },
  { tag: "SRM1", product: "MP-SRM", day: -90, expiryDay: -18, leftover: 20, leftDay: -48 },
  { tag: "SRMQ", product: "MP-SRM", day: -40, expiryDay: 28, leftover: 18, leftDay: -2 },
  { tag: "MN2", product: "MP-MATNA", day: -30, expiryDay: 48, leftover: 70, leftDay: 0 },
  { tag: "TTR", product: "MP-TAYTRANG", day: -25, expiryDay: 40, leftover: 20, leftDay: -5 },
];

export type LotEvent =
  | { kind: "QUARANTINE"; day: number; lot: string; note: string }
  | { kind: "VENDOR_RETURN"; day: number; lot: string }
  | { kind: "SCRAP"; day: number; lot: string; staff: 0 | 1 }
  | { kind: "APPROVE_SCRAP"; day: number; lot: string };

export const LOT_EVENTS: LotEvent[] = [
  { kind: "QUARANTINE", day: -47, lot: "SRM1", note: "Tới mốc xử lý, chờ trả nhà cung cấp." },
  { kind: "VENDOR_RETURN", day: -36, lot: "SRM1" },
  { kind: "QUARANTINE", day: -33, lot: "TN1", note: "Tới mốc xử lý, nhà cung cấp không nhận trả." },
  { kind: "QUARANTINE", day: -17, lot: "XK0", note: "Tới mốc xử lý, chờ cửa sổ trả hàng." },
  { kind: "VENDOR_RETURN", day: -4, lot: "XK0" },
  { kind: "SCRAP", day: -3, lot: "TN1", staff: 0 },
  { kind: "APPROVE_SCRAP", day: -2, lot: "TN1" },
  { kind: "SCRAP", day: -1, lot: "MN0", staff: 1 },
  { kind: "QUARANTINE", day: -1, lot: "SRMQ", note: "Tới mốc xử lý, còn 29 ngày, chờ cửa sổ trả hàng." },
];

/** The stock count of one cosmetics group a week ago: two lots come up short, one with broken goods. */
export const AUDIT = { day: -7, short: [{ product: "MP-SERUM", missing: 2, damaged: 0 }, { product: "MP-KDD", missing: 1, damaged: 1 }] };

/** Orders placed by hand that tell the purchasing story. */
export const MANUAL_ORDERS = [
  { key: "HOODIE", product: "TT-HOODIE", day: -3, expectedDay: 2, units: 60, status: "ORDERED" as const, receive: false },
  { key: "SOMI", product: "TT-SOMI", day: -9, expectedDay: -2, units: 30, status: "ORDERED" as const, receive: false },
  { key: "JEAN", product: "TT-JEAN", day: -1, expectedDay: 4, units: 30, status: "DRAFT" as const, receive: false },
];

/** Products the shop stops reordering by itself after that day (the story orders them by hand instead). */
export const AUTO_ORDER_UNTIL: Record<string, number> = { "TT-SOMI": -24, "TT-HOODIE": -12, "TT-KHOACGIO": -1000 };

/** A last top-up that leaves only about `coverDays` of stock, so the product runs out a few days before today. */
export const TOP_UPS = [{ product: "TT-SOMI", day: -22, coverDays: 17 }];

/** An office buys every shirt left at opening, so the product is certainly out of stock for the last days (the hand order is late). */
export const SELL_OUTS = [{ product: "TT-SOMI", day: -5 }];

/** Supplier prices that change over time: the night cream gets dearer. */
export const COST_CHANGES: Record<string, Array<{ from: number; cost: number }>> = {
  "MP-KDD": [{ from: -60, cost: 215_000 }, { from: -25, cost: 232_000 }],
};

export function costOn(product: ProductSpec, day: number) {
  return (COST_CHANGES[product.code] ?? []).filter((change) => change.from <= day).reduce((_, change) => change.cost, product.cost);
}

/** Two early sales of the windbreaker, then nothing: money tied up in stock. */
export const ONE_OFF_SALES = [{ product: "TT-KHOACGIO", afterFirstDay: 3 }, { product: "TT-KHOACGIO", afterFirstDay: 8 }];
export const DEAD_STOCK_UNITS = 30;

// ---------------------------------------------------------------------------------------------------------------
// Demand.

let scale = 1;
/** Fewer customers every day (0.5 = half), for a run that must finish sooner; buying and the story's lots follow. */
export function setDemandScale(value: number) { scale = value; }
export const demandScale = () => scale;

/** Units a day the product would sell on that day, before the random draw. */
export function demandOn(product: ProductSpec, day: number, iso: string, storeSale: number | null) {
  let mean = product.demand;
  const launch = LAUNCHES[product.code];
  if (launch !== undefined) {
    if (day < launch) return 0;
    mean *= day < launch + 7 ? 0.6 : 1;
  }
  if (product.code === "TT-HOODIE" && day >= -40) mean = 1 + ((day + 40) / 40) * 2.2;
  if (product.code === "TT-SNEAKER" && day >= -30) mean *= 0.5;
  for (const promotion of PROMOTIONS) if (promotion.product === product.code && day >= promotion.from && day <= promotion.to) mean *= 1.7;
  const dow = weekday(iso);
  mean *= dow === 0 || dow === 6 ? 1.3 : dow === 1 ? 0.85 : 1;
  if (storeSale !== null && day === storeSale) mean *= 1.8;
  return mean * scale;
}

/** Units of the lot's product expected over [from, to) days, used to size the special lots. */
export function expectedUnits(product: ProductSpec, from: number, to: number) {
  let total = 0;
  for (let day = from; day < to; day += 1) total += product.demand * scale * (LAUNCHES[product.code] !== undefined && day < LAUNCHES[product.code] ? 0 : 1);
  return total;
}

export const roundUp = (value: number, multiple: number) => Math.max(multiple, Math.ceil(value / multiple) * multiple);

/** The size of a special lot: what sells before its mark plus what should be left. */
export function specialLotQty(lot: SpecialLot, firstDay: number) {
  const product = productByCode.get(lot.product)!;
  const arrives = lot.day === "OPENING" ? firstDay : lot.day;
  // The lot is sold first (it expires first) from the day it arrives until it is pulled off the shelf.
  const sold = expectedUnits(product, arrives, lot.leftDay) * 1.02;
  return roundUp(sold + lot.leftover, product.orderMultiple);
}

export interface PlannedOrder { minute: number; lines: Array<{ key: string; qty: number }> }

/**
 * The day's customers: each SKU's units are drawn from its demand, split into purchases of one or two, and packed
 * into baskets of one to three different SKUs, spread over opening hours.
 */
export function planDay(day: number, iso: string, seed: number, storeSale: number | null, live: (code: string) => boolean, open = hm(8), close = hm(21)): PlannedOrder[] {
  const rng = random(seed ^ Math.imul(day + 100_000, 2654435761));
  const chunks: Array<{ key: string; qty: number }> = [];
  for (const product of PRODUCTS) {
    if (!live(product.code)) continue;
    const mean = demandOn(product, day, iso, storeSale);
    for (const variant of variantsOf(product)) {
      let units = poisson(rng, mean * variant.share);
      while (units > 0) {
        const qty = units > 1 && rng() < 0.3 ? 2 : 1;
        chunks.push({ key: variant.key, qty });
        units -= qty;
      }
    }
  }
  for (let index = chunks.length - 1; index > 0; index -= 1) {
    const other = Math.floor(rng() * (index + 1));
    [chunks[index], chunks[other]] = [chunks[other], chunks[index]];
  }
  const orders: PlannedOrder[] = [];
  while (chunks.length) {
    const size = 1 + (rng() < 0.35 ? 1 : 0) + (rng() < 0.12 ? 1 : 0);
    const lines: PlannedOrder["lines"] = [];
    for (let index = 0; index < chunks.length && lines.length < size;) {
      if (lines.some((line) => line.key === chunks[index].key)) { index += 1; continue; }
      lines.push(chunks.splice(index, 1)[0]);
    }
    orders.push({ minute: open + Math.floor(rng() * (close - open)), lines });
  }
  return orders.sort((a, b) => a.minute - b.minute);
}

/** Cash or bank transfer: seven orders in ten are paid in cash, which is what pays the suppliers. */
export const paidInCash = (seed: number, code: string) => random(seed ^ seedOf(code))() < 0.7;

/** Running costs on the shop's calendar. */
export function expensesOn(iso: string, seed: number) {
  const rng = random(seed ^ seedOf(`expense:${iso}`));
  const rows: Array<{ category: string; amount: number; recipient: string; notes: string }> = [];
  if (dayOfMonth(iso) === 1) rows.push({ category: "DEMO-RENT", amount: 8_000_000, recipient: "Chủ nhà", notes: `Tiền thuê mặt bằng tháng ${Number(iso.slice(5, 7))}` });
  if (dayOfMonth(iso) === 5) {
    rows.push({ category: "DEMO-UTILITIES", amount: Math.round((1_200_000 + rng() * 400_000) / 1000) * 1000, recipient: "Điện lực & cấp nước", notes: "Tiền điện nước tháng trước" });
    rows.push({ category: "DEMO-INTERNET", amount: 300_000, recipient: "Nhà mạng", notes: "Cước internet và phần mềm" });
  }
  return rows;
}

/** Small cash spent from the drawer during a shift, once a week. */
export function shiftExpenseOn(iso: string, seed: number) {
  if (weekday(iso) !== 1) return null;
  const rng = random(seed ^ seedOf(`shift:${iso}`));
  const options = [
    { category: "CASH_EXPENSE", notes: "Mua túi giấy đựng hàng" },
    { category: "CASH_EXPENSE", notes: "Phí giao hàng cho khách" },
    { category: "OTHER_OUT", notes: "Mua nước uống, vật dụng cửa hàng" },
  ];
  const pick = options[Math.floor(rng() * options.length)];
  return { ...pick, amount: Math.round((120_000 + rng() * 230_000) / 1000) * 1000 };
}

export const payrollDue = (iso: string) => dayOfMonth(iso) === 5;

/** About one customer return a week (Thursdays), and one this morning. */
export const customerReturnOn = (isToday: boolean, iso: string) => isToday || weekday(iso) === 4;

/** The weekly analysis: the story's runs, then every seventh day for days added later. */
export const analysisOn = (day: number) => ANALYSIS_DAYS.includes(day) || (day > 0 && day % 7 === 0);

export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * The demo shop's story, in days relative to the day the script runs (0 = today, -1 = yesterday). Nothing here touches
 * the database: it says what customers want each day and which events happen, and the runner plays it through the
 * services. The same seed gives the same story.
 */
import { PRODUCTS, productByCode, variantsOf, type ProductSpec } from "./catalog";
import { calendarEvents } from "../../src/modules/ai-forecast/forecast-calendar";
import { EVENT_SPECS } from "../../src/modules/ai-forecast/forecast-factors";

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

/** Days of history the first weekly analysis needs: a forecast wants four clean weeks behind it. */
export const ANALYSIS_LEAD_DAYS = 35;

/** Products that only reach the shelf later. */
export const LAUNCHES: Record<string, number> = { "MP-DAUGOI": -18 };

/** A shop plans its promotions ahead: each one is created this many days before it starts, so the nightly forecasts know it. */
export const PROMOTION_NOTICE_DAYS = 7;

/**
 * How the customers of each product group react, so the forecast factors have something to learn on every level: make-up
 * that doubles before gift days (one lipstick sells enough to show it on its own), skin care that rises less (each product
 * alone is too thin to tell, its group is not), cleansers and sun care that do not move before them (every group slows
 * down a little after them), clothes that jump before the
 * shopping days and slow down after, accessories that do not. `gift` and `shopping_day` give the lift during the build-up
 * and after the event, `promotion` the lift while a 20% promotion runs. The windows are the calendar's own (the forecast
 * model's), so what the shop does and what the factors measure line up.
 */
export interface GroupReaction { gift: [number, number]; shopping_day: [number, number]; school: [number, number]; tet: [number, number]; promotion: number }
const FLAT: [number, number] = [1, 1];
/** After a gift day every group sells less for a few days: what was bought ahead is not bought again. */
const GIFT_AFTER = 0.85;
export const REACTIONS: Record<string, GroupReaction> = {
  "Trang điểm": { gift: [2.3, 0.75], shopping_day: [1.1, 1], school: FLAT, tet: [1.5, 0.8], promotion: 2 },
  "Dưỡng da": { gift: [1.4, GIFT_AFTER], shopping_day: [1.1, 1], school: FLAT, tet: [1.3, 0.85], promotion: 1.45 },
  "Làm sạch": { gift: [1, GIFT_AFTER], shopping_day: [1.1, 1], school: FLAT, tet: [1.2, 0.9], promotion: 1 },
  "Chống nắng & xịt khoáng": { gift: [1, GIFT_AFTER], shopping_day: [1.1, 1], school: FLAT, tet: [1.1, 0.9], promotion: 1.4 },
  "Chăm sóc tóc": { gift: [1, GIFT_AFTER], shopping_day: [1.1, 1], school: FLAT, tet: [1.3, 0.9], promotion: 1.3 },
  "Áo": { gift: [1, GIFT_AFTER], shopping_day: [1.8, 0.7], school: [1.3, 0.9], tet: [1.6, 0.7], promotion: 2 },
  "Quần": { gift: [1, GIFT_AFTER], shopping_day: [1.35, 0.9], school: [1.3, 0.9], tet: [1.5, 0.7], promotion: 1.6 },
  "Giày dép": { gift: [1, GIFT_AFTER], shopping_day: [1.35, 0.9], school: [1.4, 0.9], tet: [1.5, 0.7], promotion: 1.6 },
  "Phụ kiện": { gift: [1, GIFT_AFTER], shopping_day: FLAT, school: [1.6, 0.9], tet: [1.2, 0.9], promotion: 1 },
};
export const reactionOf = (product: ProductSpec) => REACTIONS[product.category] ?? { gift: FLAT, shopping_day: FLAT, school: FLAT, tet: FLAT, promotion: 1.3 };

type EventPhaseOn = { group: "gift" | "shopping_day" | "school" | "tet"; phase: 0 | 1 };
const phaseCache = new Map<string, EventPhaseOn[]>();
/** The calendar events whose build-up (0) or after days (1) the day falls in, with the windows the forecast factors use. */
export function phasesOn(iso: string) {
  const cached = phaseCache.get(iso);
  if (cached) return cached;
  const found: EventPhaseOn[] = [];
  for (const event of calendarEvents(addDays(iso, -30), addDays(iso, 30))) {
    const spec = EVENT_SPECS[event.id];
    if (!spec) continue;
    const offset = daysBetween(event.date, iso);
    if (offset >= -spec.pre && offset < spec.during) found.push({ group: spec.group, phase: 0 });
    else if (offset >= spec.during && offset < spec.during + spec.post) found.push({ group: spec.group, phase: 1 });
  }
  phaseCache.set(iso, found);
  return found;
}

/** How much more (or less) a product sells on a day because of the calendar's events. */
export function eventLift(product: ProductSpec, iso: string) {
  const reaction = reactionOf(product);
  return phasesOn(iso).reduce((lift, { group, phase }) => lift * reaction[group][phase], 1);
}

export interface StoryPromotion {
  key: string; name: string; products: string[]; percent: number; from: number; to: number;
  /** How much more the products sell while it runs; by default their group's reaction. */
  lift?: number;
}

/** The promotions that tell their own story: a sale still running today and a clearance of near-expiry mist. */
const STORY_PROMOTIONS: StoryPromotion[] = [
  { key: "NON", name: "Giảm 30% nón lưỡi trai", products: ["TT-NON"], percent: 30, from: -20, to: 10, lift: 1.7 },
  { key: "XITKHOANG", name: "Xả hàng xịt khoáng 45%", products: ["MP-XITKHOANG"], percent: 45, from: -14, to: 7, lift: 1.7 },
];

/**
 * Six-day 20% promotions one after another from the start of the history, each on the next set of products in turn, so
 * each product runs several and the forecast check learns how each group answers a promotion. A promotion takes the first
 * free days: none of them may touch an event or a story promotion, so a promotion and an event never share a day.
 */
const WAVES = [
  ["MP-SONKEM", "TT-AOTHUN", "MP-SRM", "MP-TONER"], ["MP-SERUM", "TT-JEAN", "TT-VO", "TT-BALO", "MP-KCN"],
  ["MP-SONKEM", "TT-AOTHUN", "MP-TAYTRANG", "MP-MATNA"], ["MP-SERUM", "TT-JEAN", "TT-VO", "TT-BALO", "MP-SRM"],
];
const WAVE_START = -161, WAVE_GAP = 5, WAVE_DAYS = 5, WAVE_PERCENT = 20, WAVE_LAST_END = -7;

/**
 * Promotions a shop runs for an occasion: 20% off over the build-up of the last two gift days and the last two shopping
 * days of the history, on the next set of products in turn. Customers already shopping for the occasion buy more on such
 * a promotion than the promotion and the occasion would each bring (`OCCASION_PROMOTION_LIFT`), so the forecast check has
 * a promotion-inside-an-event context of its own to learn.
 */
const OCCASION_GROUPS = ["gift", "shopping_day"] as const;
const OCCASIONS_PER_GROUP = 2;
export const OCCASION_PROMOTION_LIFT = 1.35;

function occasionPromotions(today: string): StoryPromotion[] {
  const result: StoryPromotion[] = [];
  const clear = (from: number, to: number) => STORY_PROMOTIONS.every((promotion) => to < promotion.from - 2 || from > promotion.to + 2)
    && result.every((promotion) => to < promotion.from - 2 || from > promotion.to + 2);
  for (const group of OCCASION_GROUPS) {
    const occasions = calendarEvents(addDays(today, WAVE_START), addDays(today, WAVE_LAST_END))
      .flatMap((event) => {
        const spec = EVENT_SPECS[event.id];
        if (!spec || spec.group !== group) return [];
        const at = daysBetween(today, event.date);
        return [{ id: event.id, from: at - spec.pre, to: at + spec.during - 1 }];
      })
      .filter((occasion) => occasion.from >= WAVE_START && occasion.to <= WAVE_LAST_END)
      .sort((a, b) => b.from - a.from);
    let taken = 0;
    for (const occasion of occasions) {
      if (taken === OCCASIONS_PER_GROUP) break;
      if (!clear(occasion.from, occasion.to)) continue;
      result.push({ key: "", name: "", products: [], percent: WAVE_PERCENT, from: occasion.from, to: occasion.to });
      taken += 1;
    }
  }
  // Numbered in time order, each on the next set of products in turn.
  return result.sort((a, b) => a.from - b.from).map((promotion, number) => ({
    ...promotion, key: `OCCASION${number + 1}`, name: `Ưu đãi đón dịp ${number + 1}: giảm ${WAVE_PERCENT}%`, products: WAVES[number % WAVES.length],
  }));
}

const promotionCache = new Map<string, StoryPromotion[]>();
/** Every promotion of the story told up to `today` (day 0). */
export function promotionsFor(today: string): StoryPromotion[] {
  const cached = promotionCache.get(today);
  if (cached) return cached;
  // A day next to an event or a story or occasion promotion is kept free too, so the ordinary days around a promotion stay
  // ordinary and the waves measure a promotion alone.
  const occasions = occasionPromotions(today);
  const taken = (day: number) => phasesOn(addDays(today, day)).length > 0
    || [...STORY_PROMOTIONS, ...occasions].some((promotion) => day >= promotion.from - 2 && day <= promotion.to + 2);
  const result = [...STORY_PROMOTIONS, ...occasions];
  let from = WAVE_START;
  for (let number = 0; ; number++) {
    while (from + WAVE_DAYS - 1 <= WAVE_LAST_END && Array.from({ length: WAVE_DAYS }, (_, offset) => from + offset).some(taken)) from += 1;
    if (from + WAVE_DAYS - 1 > WAVE_LAST_END) break;
    result.push({
      key: `WAVE${number + 1}`, name: `Ưu đãi đợt ${number + 1}: giảm ${WAVE_PERCENT}%`, products: WAVES[number % WAVES.length],
      percent: WAVE_PERCENT, from, to: from + WAVE_DAYS - 1,
    });
    from += WAVE_DAYS + WAVE_GAP;
  }
  promotionCache.set(today, result);
  return result;
}

/** The promotion running on a product that day, if any. */
export function promotionOn(product: ProductSpec, day: number, today: string) {
  return promotionsFor(today).find((promotion) => promotion.products.includes(product.code) && day >= promotion.from && day <= promotion.to) ?? null;
}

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

/**
 * List prices the shop changes, so the forecast has price changes to explain and the price simulation a history to start
 * from: the night cream follows its dearer supplier price the next day (its margin had fallen under 35%), the mascara is
 * cut to move it. Both products run no promotion, so a change is the only thing that moves their sales. Every SKU of the
 * product gets the new price before the shop opens.
 */
export const PRICE_CHANGES: Record<string, Array<{ from: number; price: number }>> = {
  "MP-KDD": [{ from: -24, price: 380_000 }],
  "MP-MASCARA": [{ from: -10, price: 209_000 }],
};

/** How strongly customers answer a list price: 10% dearer sells about 13% fewer. */
export const PRICE_ELASTICITY = 1.4;

export function priceOn(product: ProductSpec, day: number) {
  return (PRICE_CHANGES[product.code] ?? []).filter((change) => change.from <= day).reduce((_, change) => change.price, product.price);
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
  const price = priceOn(product, day);
  if (price !== product.price) mean *= (price / product.price) ** -PRICE_ELASTICITY;
  const promotion = promotionOn(product, day, addDays(iso, -day));
  if (promotion) mean *= promotion.lift ?? reactionOf(product).promotion;
  mean *= eventLift(product, iso);
  // A promotion in the build-up of a gift or shopping day meets customers already buying for it.
  if (promotion && phasesOn(iso).some(({ group, phase }) => phase === 0 && (group === "gift" || group === "shopping_day"))) mean *= OCCASION_PROMOTION_LIFT;
  const dow = weekday(iso);
  mean *= dow === 0 || dow === 6 ? 1.3 : dow === 1 ? 0.85 : 1;
  if (storeSale !== null && day === storeSale) mean *= 1.8;
  return mean * scale;
}

/** Units of the lot's product expected over [from, to) days, used to size the special lots: the same demand customers are drawn from. */
export function expectedUnits(product: ProductSpec, from: number, to: number, today: string, storeSale: number | null) {
  let total = 0;
  for (let day = from; day < to; day += 1) total += demandOn(product, day, addDays(today, day), storeSale);
  return total;
}

export const roundUp = (value: number, multiple: number) => Math.max(multiple, Math.ceil(value / multiple) * multiple);

/** The size of a special lot: what sells before its mark plus what should be left. */
export function specialLotQty(lot: SpecialLot, firstDay: number, today: string) {
  const product = productByCode.get(lot.product)!;
  const arrives = lot.day === "OPENING" ? firstDay : lot.day;
  // The lot is sold first (it expires first) from the day it arrives until it is pulled off the shelf. Customers are a
  // random draw, so two standard deviations more are kept: the lot must not run out before its mark.
  const sold = expectedUnits(product, arrives, lot.leftDay, today, doubleDay(firstDay, today));
  return roundUp(sold + 2 * Math.sqrt(sold) + lot.leftover, product.orderMultiple);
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

/** The weekly analysis, as the shop's scheduled job would have run it: every seventh day back from today, once there is history. */
export const analysisOn = (day: number, firstDay: number) => day % 7 === 0 && day >= firstDay + ANALYSIS_LEAD_DAYS;

export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

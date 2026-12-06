/**
 * The plan of the forecast-vs-reality demo data (prefix DEMO-BT-): which products there are, how their demand moves after
 * each forecast was made, and the stock behind it. Nothing here touches the database, so it can be tested and reasoned about
 * on its own; see docs/demo-forecast-backtest.md.
 *
 * The demand is generated from a rate, the day of the week and a scenario factor, never from the forecast. The forecast
 * only ever sees the days before it, so how far it is off comes out of the data, as it would for a real shop.
 */

export const BT_PREFIX = "DEMO-BT-";

export type ScenarioKey = "MATCH" | "SMALL_UP" | "SMALL_DOWN" | "UP" | "DOWN" | "SPIKE" | "STOCKOUT" | "ERRATIC";

export interface Scenario {
  label: string;
  /** What the system is expected to do with it, for the walkthrough. */
  expect: string;
  /** Demand relative to the level the forecast sees, for each week after the first forecast. */
  factors: number[];
}

export const SCENARIOS: Record<ScenarioKey, Scenario> = {
  MATCH: { label: "Dự báo khớp", expect: "Giữ nguyên, không điều chỉnh", factors: [1, 1, 1, 1, 1] },
  SMALL_UP: { label: "Lệch ít (bán nhỉnh hơn)", expect: "Dưới ngưỡng, chưa điều chỉnh", factors: [1.1, 1.08, 1.12, 1.09, 1.1] },
  SMALL_DOWN: { label: "Lệch ít (bán kém hơn)", expect: "Dưới ngưỡng, chưa điều chỉnh", factors: [0.92, 0.9, 0.93, 0.91, 0.92] },
  UP: { label: "Bán cao hơn dự báo nhiều, liên tục", expect: "Tự điều chỉnh tăng từ tuần thứ ba, sai số giảm", factors: [1.7, 1.7, 1.7, 1.7, 1.7] },
  DOWN: { label: "Bán thấp hơn dự báo nhiều, liên tục", expect: "Tự điều chỉnh giảm, tránh gợi ý nhập thừa", factors: [0.5, 0.5, 0.5, 0.5, 0.5] },
  SPIKE: { label: "Tăng đột biến một tuần rồi về lại", expect: "Không điều chỉnh (chưa đủ tuần cùng chiều)", factors: [1, 2.2, 1, 1, 1] },
  STOCKOUT: { label: "Hết hàng giữa kỳ", expect: "Tuần hết hàng bị loại, không dùng để điều chỉnh", factors: [1, 1, 1, 1, 1] },
  ERRATIC: { label: "Thất thường (khi lên khi xuống)", expect: "Không điều chỉnh theo mức; góp vào cảnh báo mô hình", factors: [0.6, 1.5, 0.6, 1.5, 0.6] },
};

export interface BtProduct {
  code: string;
  name: string;
  category: "Thời trang" | "Mỹ phẩm";
  price: number;
  cost: number;
  /** Units a day before any scenario applies. */
  base: number;
  scenario: ScenarioKey;
}

export const STANDARD_PRODUCTS: BtProduct[] = [
  { code: "AT-BASIC", name: "Áo thun basic trắng", category: "Thời trang", price: 189000, cost: 95000, base: 5, scenario: "MATCH" },
  { code: "KCN-SPF50", name: "Kem chống nắng SPF50 50ml", category: "Mỹ phẩm", price: 259000, cost: 140000, base: 4, scenario: "MATCH" },
  { code: "JEAN-SLIM", name: "Quần jean slim xanh", category: "Thời trang", price: 459000, cost: 240000, base: 3, scenario: "SMALL_UP" },
  { code: "SRM-HA30", name: "Serum HA 30ml", category: "Mỹ phẩm", price: 329000, cost: 170000, base: 4, scenario: "SMALL_DOWN" },
  { code: "AK-GIO", name: "Áo khoác gió nhẹ", category: "Thời trang", price: 359000, cost: 180000, base: 3, scenario: "UP" },
  { code: "SRM-GEL", name: "Sữa rửa mặt dịu nhẹ", category: "Mỹ phẩm", price: 149000, cost: 75000, base: 5, scenario: "UP" },
  { code: "VAY-MIDI", name: "Váy midi xếp ly", category: "Thời trang", price: 399000, cost: 200000, base: 4, scenario: "DOWN" },
  { code: "MU-LT", name: "Mũ lưỡi trai", category: "Thời trang", price: 129000, cost: 60000, base: 3, scenario: "SPIKE" },
  { code: "GIAY-TT", name: "Giày thể thao trắng", category: "Thời trang", price: 590000, cost: 310000, base: 3, scenario: "STOCKOUT" },
  { code: "TUI-TOTE", name: "Túi tote vải", category: "Thời trang", price: 99000, cost: 45000, base: 4, scenario: "ERRATIC" },
];

/**
 * A shop where the model clearly misses on many products, so the warning for the admin shows: the standard products and four more
 * that stay far off even after a correction, so that two in five products are far off.
 */
export const STRESS_PRODUCTS: BtProduct[] = [
  ...STANDARD_PRODUCTS,
  { code: "BLZ-NU", name: "Áo blazer nữ", category: "Thời trang", price: 650000, cost: 330000, base: 3, scenario: "ERRATIC" },
  { code: "DAU-GOI", name: "Dầu gội thảo dược", category: "Mỹ phẩm", price: 169000, cost: 85000, base: 4, scenario: "ERRATIC" },
  { code: "SON-LI", name: "Son lì 3g", category: "Mỹ phẩm", price: 219000, cost: 110000, base: 4, scenario: "DOWN" },
  { code: "BALO-LT", name: "Balo laptop", category: "Thời trang", price: 450000, cost: 230000, base: 3, scenario: "DOWN" },
];

/** Weeks the forecasts are checked against, counted back from today, oldest first; today itself is the last analysis. */
export const CHECKPOINT_OFFSETS = [35, 28, 21, 14, 7] as const;
export const HISTORY_DAYS = 60;

const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

export interface Timeline {
  today: string;
  /** First day with sales, HISTORY_DAYS before the first forecast. */
  firstDay: string;
  /** The days a forecast is made on, oldest first; each is analysed in the early morning with the days before it. */
  checkpoints: string[];
  /** The days of sales revealed after each checkpoint: from it to the day before the next one (or yesterday). */
  blocks: Array<{ from: string; to: string }>;
}

export function buildTimeline(today: string, offsets: readonly number[] = CHECKPOINT_OFFSETS, historyDays = HISTORY_DAYS): Timeline {
  const checkpoints = offsets.map((offset) => addDays(today, -offset));
  const blocks = checkpoints.map((from, index) => ({ from, to: index + 1 < checkpoints.length ? addDays(checkpoints[index + 1], -1) : addDays(today, -1) }));
  return { today, firstDay: addDays(checkpoints[0], -historyDays), checkpoints, blocks };
}

export const eachDay = (from: string, to: string): string[] =>
  Array.from({ length: Math.max(0, daysBetween(from, to) + 1) }, (_, index) => addDays(from, index));

/** Mon..Sun, so the weekend sells more. Sunday is index 0 in JavaScript. */
const WEEKDAY = [1.1, 0.9, 0.9, 0.95, 1.0, 1.15, 1.2];

/** A repeatable number in [0, 1) for a product and a day. */
export function unit(code: string, day: string): number {
  let hash = 2166136261;
  for (const char of `${code}|${day}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 2246822507);
  hash ^= hash >>> 13;
  return ((hash >>> 0) % 100_000) / 100_000;
}

/** Units wanted on a day: the rate, the weekday, the scenario of that week and some ordinary noise. */
export function demandOn(product: BtProduct, day: string, timeline: Timeline): number {
  const first = timeline.checkpoints[0];
  const week = day < first ? -1 : Math.floor(daysBetween(first, day) / 7);
  const scenario = SCENARIOS[product.scenario].factors;
  const factor = week < 0 ? 1 : scenario[Math.min(week, scenario.length - 1)];
  const weekday = WEEKDAY[new Date(`${day}T00:00:00Z`).getUTCDay()];
  const noise = 0.8 + unit(product.code, day) * 0.4;
  return Math.max(0, Math.round(product.base * weekday * factor * noise));
}

export interface StockDay {
  day: string;
  demand: number;
  sold: number;
  /** Stock put on the shelf at the start of the day. */
  restock: number;
  balanceAfter: number;
}

export interface StockPlan {
  opening: number;
  days: StockDay[];
}

const STOCKOUT_WEEK = 2;
const STOCKOUT_DAY_IN_WEEK = 3;
const STOCKOUT_RESTOCK_WEEK = 3;

/**
 * What is sold each day given the stock. Most products never run short; the STOCKOUT one runs out in the middle of its third
 * week and is restocked at the start of the next, so one week of sales is cut short by the shelf, not by demand.
 */
export function planStock(product: BtProduct, timeline: Timeline): StockPlan {
  const lastDay = timeline.blocks[timeline.blocks.length - 1].to;
  const dates = eachDay(timeline.firstDay, lastDay);
  const demand = dates.map((day) => demandOn(product, day, timeline));
  const first = timeline.checkpoints[0];
  const outDay = addDays(first, STOCKOUT_WEEK * 7 + STOCKOUT_DAY_IN_WEEK);
  const restockDay = addDays(first, STOCKOUT_RESTOCK_WEEK * 7);
  const stockout = product.scenario === "STOCKOUT";
  const before = (limit: string) => dates.reduce((sum, day, index) => (day < limit ? sum + demand[index] : sum), 0);
  const outIndex = dates.indexOf(outDay);
  const opening = stockout ? before(outDay) + Math.floor(demand[outIndex] / 2) : demand.reduce((sum, value) => sum + value, 0) + 15;
  const restockQty = stockout ? dates.reduce((sum, day, index) => (day >= restockDay ? sum + demand[index] : sum), 0) + 15 : 0;
  let balance = opening;
  const days = dates.map((day, index): StockDay => {
    const restock = stockout && day === restockDay ? restockQty : 0;
    balance += restock;
    const sold = Math.min(demand[index], balance);
    balance -= sold;
    return { day, demand: demand[index], sold, restock, balanceAfter: balance };
  });
  return { opening, days };
}

export const productsFor = (stress: boolean) => (stress ? STRESS_PRODUCTS : STANDARD_PRODUCTS);

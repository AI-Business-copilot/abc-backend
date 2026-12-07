import { getSalesResults } from "../../../business-data/sales-results.service";
import { cap, changeChip, changePhrase, compact, fullDay, int, percent, signed, type Change } from "../format";
import { productMove, profitLeft, shopFactors, stockLoss, type Product, type Sales } from "../profit-factors";
import { metricSpec, periodSpec, rankSpec, REAL_PROFIT_PERIODS } from "../slots";
import type { Column, Ctx, Draft, FollowUp, Intent, PeriodValue, Slots } from "../types";

const BOTH = ["analytics.read", "finance.read"];
const SOURCE = "Đơn hàng đã hoàn tất tại quầy";
export const loadSales = (ctx: Pick<Ctx, "businessId">, period: Pick<PeriodValue, "from" | "to">) => getSalesResults(ctx.businessId, { from: period.from, to: period.to });
const num = (value: string) => Number(value);
const range = (from: string, to: string) => (from === to ? fullDay(from) : `${fullDay(from)} – ${fullDay(to)}`);
const money = (value: number) => value / 100;

export function changeOf(current: number, previous: number): Change {
  return { difference: String(current - previous), percent: previous > 0 ? (((current - previous) * 100) / previous).toFixed(2) : null };
}

function basisOf(data: Sales, period: PeriodValue) {
  const notes = ["Lãi còn lại = lợi nhuận gộp − phần mất do hủy hàng và trả nhà cung cấp; chưa trừ chi phí vận hành."];
  if (period.to >= data.today) notes.push("Kỳ này chưa kết thúc nên số liệu có thể còn tăng thêm.");
  const { excludedSaleItems, excludedReturnItems } = data.warnings;
  if (excludedSaleItems > 0 || excludedReturnItems > 0) notes.push(`${int(excludedSaleItems + excludedReturnItems)} dòng bán hoặc trả bị loại vì dữ liệu chưa hợp lệ.`);
  return { sources: [SOURCE, "Phiếu hủy hàng đã duyệt", "Phiếu trả nhà cung cấp"], period: `${period.label} (${range(period.from, period.to)}), so với kỳ liền trước ${range(data.ranges.previous.from, data.ranges.previous.to)}`, notes };
}

const linkTo = (period: PeriodValue, tab?: string) => `/app/sales-results?from=${period.from}&to=${period.to}${tab ? `&tab=${tab}` : ""}`;
const pageAction = (period: PeriodValue, tab?: string) => ({ label: "Xem phân tích bán hàng", to: linkTo(period, tab) });
const isEmpty = (data: Sales) => data.totals.current.unitsSold === 0 && data.totals.previous.unitsSold === 0 && num(data.totals.current.netRevenue) === 0 && num(data.totals.previous.netRevenue) === 0;
const follow = (label: string, intent: string, period: PeriodValue): FollowUp => ({ label, intent, slots: { period: period.preset, from: period.from, to: period.to } });

function emptyAnswer(data: Sales, period: PeriodValue): Draft {
  return { headline: `Chưa ghi nhận bán hàng nào ${period.label} và ở kỳ liền trước.`, tone: "info", empty: true, basis: basisOf(data, period), actions: [pageAction(period)] };
}

/** "lãi 2,2 triệu ₫" or "lỗ 300.000 ₫" for a profit in cents. */
const profitText = (cents: number) => (cents < 0 ? `lỗ ${compact(money(-cents))}` : `lãi ${compact(money(cents))}`);

/** The one sentence that answers "how did the shop do": revenue, the profit left, and the two factors that moved it most. */
export function salesHeadline(data: Sales, label: string) {
  const { current, changes } = data.totals;
  const now = profitLeft(data, "current");
  const before = profitLeft(data, "previous");
  const move = now - before;
  const first = `${cap(label)} doanh thu ${compact(current.netRevenue)} (${changePhrase(changes.netRevenue)} so với kỳ liền trước), ${profitText(now)}${move === 0 ? ", lãi không đổi." : `, lãi ${move > 0 ? "tăng" : "giảm"} ${compact(money(Math.abs(move)))}.`}`;
  const drivers = shopFactors(data).filter((factor) => (factor.value > 0) === (move > 0)).slice(0, 2);
  if (move === 0 || !drivers.length) return first;
  return `${first} ${move > 0 ? "Tăng" : "Giảm"} chủ yếu vì ${drivers.map((factor) => `${factor.label} (${signed(money(factor.value))})`).join(" và ")}.`;
}

const overview: Intent = {
  id: "sales.overview", group: "sales", title: "Kết quả bán hàng và vì sao lãi thay đổi", permissions: BOTH, slots: [periodSpec()],
  hint: "Tổng kết một kỳ: doanh thu, lãi, số đơn, so với kỳ trước và vì sao lãi tăng giảm.",
  questions: [
    "Bán hàng {period} thế nào?", "Doanh thu {period} là bao nhiêu?", "{period} lãi được bao nhiêu?", "{period} so với kỳ trước thế nào?",
    "Vì sao lãi {period} thay đổi?", "{period} bán được bao nhiêu tiền?", "Lợi nhuận {period} là bao nhiêu?", "Kết quả kinh doanh {period} ra sao?",
    "Doanh thu {period} tăng hay giảm so với kỳ trước?", "{period} bán tốt hơn hay kém hơn kỳ trước?", "Vì sao {period} bán ít hơn kỳ trước?",
  ],
  keywords: ["doanh thu", "lãi", "lợi nhuận", "bán được", "so với kỳ trước", "kết quả kinh doanh", "doanh số", "tăng giảm", "thu được", "bán ít"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await loadSales(ctx, period);
    if (isEmpty(data)) return emptyAnswer(data, period);
    const { current, previous, changes } = data.totals;
    const now = profitLeft(data, "current");
    const before = profitLeft(data, "previous");
    const loss = { now: stockLoss(data, "current"), before: stockLoss(data, "previous") };
    const factors = shopFactors(data);
    return {
      headline: salesHeadline(data, period.label),
      tone: now < 0 ? "bad" : now < before ? "warn" : "good",
      kpis: [
        { label: "Doanh thu", value: compact(current.netRevenue), sub: `Kỳ trước ${compact(previous.netRevenue)} · ${changeChip(changes.netRevenue)}` },
        { label: now < 0 ? "Lỗ" : "Lãi còn lại", value: compact(money(Math.abs(now))), sub: `Kỳ trước ${compact(money(before))} · ${changeChip(changeOf(now, before))}`, tone: now < 0 ? "bad" : undefined },
        loss.now.total > 0 || loss.before.total > 0
          ? { label: "Mất do hàng tồn", value: compact(money(loss.now.total)), sub: `Hủy ${compact(money(loss.now.scrap))} · trả NCC mất ${compact(money(loss.now.vendor))}`, tone: loss.now.total > loss.before.total ? "warn" : undefined }
          : { label: "Đã bán", value: `${int(current.unitsSold)} sản phẩm`, sub: `Kỳ trước ${int(previous.unitsSold)} · ${changeChip(changes.unitsSold)}` },
      ],
      table: factors.length ? {
        columns: [{ key: "factor", label: "Vì sao lãi thay đổi" }, { key: "value", label: "Ảnh hưởng đến lãi", kind: "change" }],
        rows: factors.slice(0, 5).map((factor) => ({ factor: cap(factor.label), value: signed(money(factor.value)) })), total: factors.length,
        link: { label: "Xem từng nhân tố", to: linkTo(period) },
      } : undefined,
      basis: basisOf(data, period),
      actions: [pageAction(period)],
      followUps: [
        follow("Sản phẩm nào kéo lãi giảm?", "sales.profit_drop", period),
        loss.now.total > 0 ? follow("Mất bao nhiêu vì hủy hàng, trả NCC?", "lots.loss", period) : follow("Bán chạy nhất?", "sales.top_products", period),
        REAL_PROFIT_PERIODS.includes(period.preset) || period.preset === "custom"
          ? follow("Lãi thực sau chi phí?", "money.real_profit", period)
          : { label: "Lãi thực tháng này sau chi phí?", intent: "money.real_profit", slots: { period: "this_month" } },
      ],
    };
  },
};

const METRIC_WORD = { netRevenue: "doanh thu", grossProfit: "lãi gộp", unitsSold: "số lượng bán" } as const;
const metricValue = (product: Product, metric: Slots["metric"]) => (metric === "unitsSold" ? product.current.unitsSold : num(product.current[metric]));
const metricText = (value: number, metric: Slots["metric"]) => (metric === "unitsSold" ? `${int(value)} sản phẩm` : compact(value));
const PRODUCT_COLUMNS: Column[] = [
  { key: "name", label: "Sản phẩm" }, { key: "units", label: "Đã bán", kind: "number" }, { key: "revenue", label: "Doanh thu", kind: "money" },
  { key: "profit", label: "Lãi gộp", kind: "money" }, { key: "change", label: "Doanh thu so với kỳ trước", kind: "change" },
];

const topProducts: Intent = {
  id: "sales.top_products", group: "sales", title: "Sản phẩm bán chạy nhất", permissions: BOTH, slots: [periodSpec(), metricSpec, rankSpec()],
  hint: "Xếp hạng sản phẩm bán tốt nhất theo doanh thu, lãi hoặc số lượng.",
  questions: [
    "Sản phẩm nào bán chạy nhất {period}?", "Top {topN} sản phẩm có {metric} cao nhất {period}", "Mặt hàng nào bán tốt nhất {period}?",
    "Sản phẩm nào mang về nhiều {metric} nhất {period}?", "Món nào bán chạy {period}?", "Hàng nào được mua nhiều nhất {period}?", "Mặt hàng nào bán chạy {period}?",
  ],
  keywords: ["bán chạy", "bán tốt", "nhiều nhất", "top", "mua nhiều"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await loadSales(ctx, period);
    if (isEmpty(data)) return emptyAnswer(data, period);
    const all = data.items.filter((item) => item.current.unitsSold > 0).sort((a, b) => metricValue(b, slots.metric) - metricValue(a, slots.metric));
    if (!all.length) return { headline: `Chưa có sản phẩm nào bán được ${period.label}.`, tone: "info", empty: true, basis: basisOf(data, period), actions: [pageAction(period)] };
    const rows = all.slice(0, slots.topN);
    const total = slots.metric === "unitsSold" ? data.totals.current.unitsSold : num(data.totals.current[slots.metric]);
    const share = total > 0 ? ` (${percent((metricValue(rows[0], slots.metric) * 100) / total)} tổng ${METRIC_WORD[slots.metric]})` : "";
    return {
      headline: `${rows[0].name} dẫn đầu ${METRIC_WORD[slots.metric]} ${period.label} với ${metricText(metricValue(rows[0], slots.metric), slots.metric)}${share}${rows.length > 1 ? `, tiếp theo là ${rows.slice(1, 3).map((row) => row.name).join(" và ")}` : ""}.`,
      tone: "info",
      table: {
        columns: PRODUCT_COLUMNS,
        rows: rows.map((product) => ({ name: product.name, units: product.current.unitsSold, revenue: num(product.current.netRevenue), profit: num(product.current.grossProfit), change: changeChip(product.changes.netRevenue) })),
        total: all.length, link: { label: "Xem tất cả sản phẩm", to: linkTo(period, "products") },
      },
      basis: basisOf(data, period), actions: [pageAction(period, "products")],
      followUps: [follow("Sản phẩm nào kéo lãi giảm?", "sales.profit_drop", period)],
    };
  },
};

const profitDrop: Intent = {
  id: "sales.profit_drop", group: "sales", title: "Sản phẩm kéo lãi giảm", permissions: BOTH, slots: [periodSpec(), rankSpec()],
  hint: "Sản phẩm nào làm lãi hoặc doanh thu giảm so với kỳ trước, kèm lý do chính của từng sản phẩm.",
  questions: [
    "Sản phẩm nào kéo lãi giảm {period}?", "Hàng nào làm lãi giảm so với kỳ trước {period}?", "Sản phẩm nào giảm mạnh nhất so với kỳ trước {period}?",
    "Vì sao doanh thu giảm, sản phẩm nào kéo xuống {period}?", "Mặt hàng nào đang bán sa sút {period}?", "Hàng nào bán kém đi {period}?",
  ],
  keywords: ["kéo giảm", "kéo xuống", "sa sút", "giảm mạnh", "kém đi", "tụt"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await loadSales(ctx, period);
    if (isEmpty(data)) return emptyAnswer(data, period);
    const moves = data.items.map((item) => ({ item, ...productMove(item, data) }));
    const down = moves.filter((entry) => entry.change < 0).sort((a, b) => a.change - b.change);
    const basis = basisOf(data, period);
    if (!down.length) {
      const best = moves.filter((entry) => entry.change > 0).sort((a, b) => b.change - a.change)[0];
      return {
        headline: `Không có sản phẩm nào làm lãi giảm ${period.label}${best ? `; tăng nhiều nhất là ${best.item.name} (${signed(money(best.change))})` : ""}.`,
        tone: "good", empty: true, basis, actions: [pageAction(period, "products")],
      };
    }
    const total = down.reduce((sum, entry) => sum + entry.change, 0);
    const first = down[0];
    return {
      headline: `${int(down.length)} sản phẩm làm lãi giảm tổng ${compact(money(-total))} so với kỳ trước; giảm nhiều nhất là ${first.item.name} (${signed(money(first.change))}${first.reason ? `, vì ${first.reason}` : ""}).`,
      tone: "warn",
      table: {
        columns: [{ key: "name", label: "Sản phẩm" }, { key: "change", label: "Lãi thay đổi", kind: "change" }, { key: "reason", label: "Lý do chính" }, { key: "units", label: "Đã bán (kỳ trước)" }],
        rows: down.slice(0, slots.topN).map((entry) => ({
          name: entry.item.name, change: signed(money(entry.change)), reason: entry.reason ? cap(entry.reason) : "—",
          units: `${int(entry.item.current.unitsSold)} (${int(entry.item.previous.unitsSold)})`,
        })),
        total: down.length, link: { label: "Xem từng sản phẩm", to: linkTo(period, "products") },
      },
      basis: { ...basis, notes: [...basis.notes, "Lãi thay đổi gồm cả phần mất do hủy hàng và trả nhà cung cấp của sản phẩm."] },
      actions: [pageAction(period, "products")],
      followUps: [follow("Hàng nào bán lỗ hoặc lãi mỏng?", "sales.low_margin", period)],
    };
  },
};

const lowMargin: Intent = {
  id: "sales.low_margin", group: "sales", title: "Hàng bán lỗ hoặc lãi mỏng", permissions: BOTH, slots: [periodSpec(), rankSpec()],
  hint: "Sản phẩm bán lỗ (lãi gộp âm) hoặc lãi mỏng so với mức chung của cửa hàng.",
  questions: [
    "Hàng nào bán lỗ hoặc lãi mỏng {period}?", "Sản phẩm nào đang bán lỗ {period}?", "Mặt hàng nào lãi mỏng {period}?", "Hàng nào giá vốn cao hơn giá bán {period}?",
    "Sản phẩm nào có biên lợi nhuận thấp {period}?", "Hàng nào bán mà không có lãi {period}?", "Hàng nào bán lỗ {period}?",
  ],
  keywords: ["bán lỗ", "lỗ", "lãi mỏng", "lãi thấp", "biên", "dưới giá vốn"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await loadSales(ctx, period);
    if (isEmpty(data)) return emptyAnswer(data, period);
    const store = data.totals.current.marginPercent === null ? null : num(data.totals.current.marginPercent);
    const revenue = num(data.totals.current.netRevenue);
    const losing = data.items.filter((item) => item.current.unitsSold > 0 && num(item.current.grossProfit) < 0).sort((a, b) => num(a.current.grossProfit) - num(b.current.grossProfit));
    const thin = store === null ? [] : data.items
      .filter((item) => num(item.current.grossProfit) >= 0 && item.current.marginPercent !== null && num(item.current.marginPercent) <= store - 10 && num(item.current.netRevenue) >= revenue * 0.02)
      .sort((a, b) => num(a.current.marginPercent!) - num(b.current.marginPercent!));
    const basis = basisOf(data, period);
    const actions = [{ label: "Mô phỏng giá bán", to: "/app/scenarios" }, pageAction(period, "products")];
    if (!losing.length && !thin.length) return { headline: `Không có sản phẩm nào bán lỗ hay lãi mỏng rõ rệt ${period.label}.`, tone: "good", empty: true, basis, actions };
    const all = [...losing, ...thin];
    const parts = [losing.length ? `${int(losing.length)} sản phẩm bán lỗ` : "", thin.length ? `${int(thin.length)} sản phẩm lãi mỏng` : ""].filter(Boolean).join(" và ");
    const first = all[0];
    return {
      headline: `${cap(parts)} ${period.label}; đáng lo nhất là ${first.name} (${losing.length ? `lỗ ${compact(-num(first.current.grossProfit))}` : `biên ${percent(first.current.marginPercent)}`}).`,
      tone: losing.length ? "bad" : "warn",
      table: {
        columns: [{ key: "name", label: "Sản phẩm" }, { key: "state", label: "Tình trạng" }, { key: "revenue", label: "Doanh thu", kind: "money" }, { key: "profit", label: "Lãi gộp", kind: "money" }, { key: "margin", label: "Biên", kind: "percent" }],
        rows: all.slice(0, slots.topN).map((item) => ({
          name: item.name, state: num(item.current.grossProfit) < 0 ? "Bán lỗ" : "Lãi mỏng", revenue: num(item.current.netRevenue),
          profit: num(item.current.grossProfit), margin: item.current.marginPercent === null ? null : num(item.current.marginPercent),
        })),
        total: all.length,
      },
      basis: { ...basis, notes: [...basis.notes, store === null ? "Chưa tính được biên chung nên chỉ liệt kê hàng bán lỗ." : `Lãi mỏng: biên thấp hơn mức chung của cửa hàng (${percent(store)}) ít nhất 10 điểm % và chiếm từ 2% doanh thu.`] },
      actions,
    };
  },
};

export const salesIntents: Intent[] = [overview, topProducts, profitDrop, lowMargin];

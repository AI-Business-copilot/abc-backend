import { HttpError } from "../../../../shared/http/http-error";
import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { addDays } from "../../../ai-insights/snapshot/build-snapshot";
import { getSalesResults } from "../../../business-data/sales-results.service";
import { changeChip, changePhrase, compact, day, dec, dong, fullDay, int, percent, type Change } from "../format";
import { itemSpec, metricSpec, periodSpec, topNSpec } from "../slots";
import type { Answer, Column, Ctx, Draft, Intent, PeriodValue, Slots } from "../types";

type Sales = Awaited<ReturnType<typeof getSalesResults>>;
type Product = Sales["items"][number];

const BOTH = ["analytics.read", "finance.read"];
const SOURCE = "Đơn hàng đã hoàn tất tại quầy";
const load = (ctx: Ctx, period: PeriodValue) => getSalesResults(ctx.businessId, { from: period.from, to: period.to });
const num = (value: string) => Number(value);
const range = (from: string, to: string) => (from === to ? fullDay(from) : `${fullDay(from)} – ${fullDay(to)}`);

function changeOf(current: number, previous: number): Change {
  return { difference: String(current - previous), percent: previous > 0 ? (((current - previous) * 100) / previous).toFixed(2) : null };
}

function basisOf(data: Sales, period: PeriodValue) {
  const notes = ["Số bán chưa trừ hàng trả; hàng trả và tiền hoàn được tính theo ngày tạo phiếu trả."];
  if (period.to >= data.today) notes.push("Kỳ này chưa kết thúc nên số liệu có thể còn tăng thêm.");
  const { excludedSaleItems, excludedReturnItems } = data.warnings;
  if (excludedSaleItems > 0 || excludedReturnItems > 0) notes.push(`${int(excludedSaleItems + excludedReturnItems)} dòng bán hoặc trả bị loại vì dữ liệu chưa hợp lệ.`);
  return { sources: [SOURCE], period: `${period.label} (${range(period.from, period.to)}), so với kỳ liền trước ${range(data.ranges.previous.from, data.ranges.previous.to)}`, notes };
}

const linkTo = (period: PeriodValue, tab?: string) => `/app/sales-results?from=${period.from}&to=${period.to}${tab ? `&tab=${tab}` : ""}`;
const actions = (period: PeriodValue) => [{ label: "Xem phân tích bán hàng", to: linkTo(period) }, { label: "Xem từng sản phẩm", to: linkTo(period, "products") }];
const isEmpty = (data: Sales) => data.totals.current.unitsSold === 0 && data.totals.previous.unitsSold === 0 && num(data.totals.current.netRevenue) === 0 && num(data.totals.previous.netRevenue) === 0;

function emptyAnswer(data: Sales, period: PeriodValue): Draft {
  return { headline: `Chưa ghi nhận bán hàng nào ${period.label} và ở kỳ liền trước.`, tone: "info", empty: true, basis: basisOf(data, period), actions: actions(period) };
}

const PRODUCT_COLUMNS: Column[] = [
  { key: "name", label: "Sản phẩm" }, { key: "category", label: "Nhóm" }, { key: "units", label: "Đã bán", kind: "number" },
  { key: "revenue", label: "Doanh thu", kind: "money" }, { key: "profit", label: "Lãi gộp", kind: "money" }, { key: "margin", label: "Biên", kind: "percent" },
  { key: "change", label: "So với kỳ trước", kind: "change" },
];

const productRow = (product: Product) => ({
  name: product.name, category: product.category, units: product.current.unitsSold, revenue: num(product.current.netRevenue),
  profit: num(product.current.grossProfit), margin: product.current.marginPercent === null ? null : num(product.current.marginPercent),
  change: changeChip(product.changes.netRevenue),
});

const METRIC_WORD = { netRevenue: "doanh thu", grossProfit: "lợi nhuận gộp", unitsSold: "số lượng bán" } as const;
const metricValue = (product: Product, metric: Slots["metric"]) => (metric === "unitsSold" ? product.current.unitsSold : num(product.current[metric]));
const metricText = (value: number, metric: Slots["metric"]) => (metric === "unitsSold" ? `${int(value)} cái` : compact(value));

interface ListSpec {
  id: string; title: string; questions: string[]; keywords?: string[]; withMetric?: boolean;
  pick(items: Product[], slots: Slots, data: Sales): Product[];
  headline(rows: Product[], total: number, slots: Slots, data: Sales): string;
  empty: string; tone?: Answer["tone"]; columns?: Column[]; row?(product: Product): Record<string, string | number | null>;
}

function listIntent(spec: ListSpec): Intent {
  return {
    id: spec.id, group: "sales", title: spec.title, questions: spec.questions, keywords: spec.keywords, permissions: BOTH,
    slots: [periodSpec(), ...(spec.withMetric ? [metricSpec] : []), topNSpec],
    async run(ctx, slots) {
      const period = slots.period!;
      const data = await load(ctx, period);
      if (isEmpty(data)) return emptyAnswer(data, period);
      const all = spec.pick(data.items, slots, data);
      if (!all.length) return { headline: spec.empty.replace("{period}", period.label), tone: "good", empty: true, basis: basisOf(data, period), actions: actions(period) };
      const rows = all.slice(0, slots.topN);
      return {
        headline: spec.headline(rows, all.length, slots, data), tone: spec.tone ?? "info",
        table: { columns: spec.columns ?? PRODUCT_COLUMNS, rows: rows.map(spec.row ?? productRow), total: all.length, link: { label: "Xem tất cả sản phẩm", to: linkTo(period, "products") } },
        basis: basisOf(data, period), actions: actions(period),
      };
    },
  };
}

const ranked = (items: Product[], metric: Slots["metric"]) => [...items].sort((a, b) => metricValue(b, metric) - metricValue(a, metric));
const byChange = (items: Product[], sign: 1 | -1) => items.filter((item) => sign * num(item.changes.netRevenue.difference) > 0)
  .sort((a, b) => sign * (num(b.changes.netRevenue.difference) - num(a.changes.netRevenue.difference)));

const topProducts = listIntent({
  id: "sales.top_products", title: "Sản phẩm bán chạy nhất", withMetric: true,
  questions: ["Sản phẩm nào bán chạy nhất {period}?", "Top {topN} sản phẩm có {metric} cao nhất {period}", "Mặt hàng nào bán tốt nhất {period}?", "Sản phẩm nào mang về nhiều {metric} nhất {period}?", "Món nào bán chạy {period}?"],
  keywords: ["bán chạy", "bán tốt", "nhiều nhất", "top"],
  pick: (items, slots) => ranked(items.filter((item) => item.current.unitsSold > 0), slots.metric),
  headline: (rows, _total, slots) => `${rows[0].name} dẫn đầu ${METRIC_WORD[slots.metric]} ${slots.period!.label} với ${metricText(metricValue(rows[0], slots.metric), slots.metric)}${rows.length > 1 ? `, tiếp theo là ${rows.slice(1, 3).map((row) => row.name).join(" và ")}` : ""}.`,
  empty: "Chưa có sản phẩm nào bán được {period}.",
});

const bottomProducts = listIntent({
  id: "sales.slow_sellers", title: "Sản phẩm bán chậm nhất", 
  questions: ["Sản phẩm nào bán chậm nhất {period}?", "Mặt hàng nào bán ít nhất {period}?", "Hàng nào ế nhất {period}?", "Top {topN} sản phẩm bán kém {period}"],
  keywords: ["bán chậm", "bán ít", "ế", "kém"],
  pick: (items) => items.filter((item) => item.current.unitsSold > 0).sort((a, b) => a.current.unitsSold - b.current.unitsSold),
  headline: (rows, total, slots) => `Trong ${int(total)} sản phẩm có bán ${slots.period!.label}, ${rows[0].name} bán ít nhất (${int(rows[0].current.unitsSold)} cái).`,
  empty: "Chưa có sản phẩm nào bán được {period}.", tone: "warn",
});

const growing = listIntent({
  id: "sales.growing", title: "Sản phẩm tăng mạnh nhất",
  questions: ["Sản phẩm nào tăng doanh thu mạnh nhất {period}?", "Mặt hàng nào đang bán tốt lên {period}?", "Hàng nào tăng trưởng nhất {period} so với kỳ trước?"],
  keywords: ["tăng", "tăng trưởng", "khởi sắc"],
  pick: (items) => byChange(items, 1),
  headline: (rows, total) => `${int(total)} sản phẩm tăng doanh thu so với kỳ trước; ${rows[0].name} tăng nhiều nhất (${compact(rows[0].changes.netRevenue.difference)}).`,
  empty: "Không có sản phẩm nào tăng doanh thu {period} so với kỳ trước.",
});

const declining = listIntent({
  id: "sales.declining", title: "Sản phẩm giảm mạnh nhất",
  questions: ["Sản phẩm nào giảm doanh thu mạnh nhất {period}?", "Mặt hàng nào đang bán sa sút {period}?", "Hàng nào giảm nhiều nhất so với kỳ trước {period}?", "Vì sao doanh thu giảm, sản phẩm nào kéo xuống {period}?"],
  keywords: ["giảm", "sa sút", "tụt", "kéo xuống"],
  pick: (items) => byChange(items, -1),
  headline: (rows, total) => `${int(total)} sản phẩm giảm doanh thu so với kỳ trước; ${rows[0].name} giảm nhiều nhất (${compact(rows[0].changes.netRevenue.difference)}).`,
  empty: "Không có sản phẩm nào giảm doanh thu {period} so với kỳ trước.", tone: "warn",
});

const lossMaking = listIntent({
  id: "sales.loss_making", title: "Sản phẩm bán lỗ gộp",
  questions: ["Sản phẩm nào đang bán lỗ {period}?", "Mặt hàng nào có lợi nhuận gộp âm {period}?", "Hàng nào giá vốn cao hơn giá bán {period}?"],
  keywords: ["lỗ", "âm", "thua lỗ"],
  pick: (items) => items.filter((item) => num(item.current.grossProfit) < 0).sort((a, b) => num(a.current.grossProfit) - num(b.current.grossProfit)),
  headline: (rows, total) => `${int(total)} sản phẩm đang lỗ gộp; nặng nhất là ${rows[0].name} (${compact(rows[0].current.grossProfit)}).`,
  empty: "Không có sản phẩm nào bán lỗ gộp {period}.", tone: "bad",
});

const lowMargin = listIntent({
  id: "sales.low_margin", title: "Sản phẩm biên lợi nhuận thấp",
  questions: ["Sản phẩm nào có biên lợi nhuận thấp {period}?", "Mặt hàng nào lãi mỏng {period}?", "Hàng nào lãi ít so với doanh thu {period}?"],
  keywords: ["biên", "lãi mỏng", "lãi thấp"],
  pick: (items, _slots, data) => {
    const store = data.totals.current.marginPercent === null ? null : num(data.totals.current.marginPercent);
    const total = num(data.totals.current.netRevenue);
    if (store === null) return [];
    return items.filter((item) => item.current.marginPercent !== null && num(item.current.marginPercent) <= store - 10 && num(item.current.netRevenue) >= total * 0.02)
      .sort((a, b) => num(a.current.marginPercent!) - num(b.current.marginPercent!));
  },
  headline: (rows, total, _slots, data) => `${int(total)} sản phẩm có biên thấp hơn mức chung (${percent(data.totals.current.marginPercent)}) ít nhất 10 điểm %; thấp nhất là ${rows[0].name} (${percent(rows[0].current.marginPercent)}).`,
  empty: "Không có sản phẩm nào có biên thấp rõ rệt {period}.", tone: "warn",
});

const highReturns = listIntent({
  id: "sales.high_returns", title: "Sản phẩm bị trả nhiều",
  questions: ["Sản phẩm nào bị trả nhiều nhất {period}?", "Mặt hàng nào có tỷ lệ trả hàng cao {period}?", "Hàng nào khách hay trả lại {period}?"],
  keywords: ["trả hàng", "hoàn trả", "đổi trả"],
  pick: (items) => items.filter((item) => item.current.unitsSold >= 5 && item.current.unitsReturned / item.current.unitsSold >= 0.15)
    .sort((a, b) => b.current.unitsReturned / b.current.unitsSold - a.current.unitsReturned / a.current.unitsSold),
  headline: (rows, total) => `${int(total)} sản phẩm bị trả từ 15% số lượng bán; cao nhất là ${rows[0].name} (${int(rows[0].current.unitsReturned)}/${int(rows[0].current.unitsSold)} cái).`,
  empty: "Không có sản phẩm nào bị trả từ 15% số lượng bán {period}.", tone: "warn",
  columns: [{ key: "name", label: "Sản phẩm" }, { key: "units", label: "Đã bán", kind: "number" }, { key: "returned", label: "Đã trả", kind: "number" }, { key: "rate", label: "Tỷ lệ trả", kind: "percent" }, { key: "refund", label: "Tiền hoàn", kind: "money" }],
  row: (product) => ({ name: product.name, units: product.current.unitsSold, returned: product.current.unitsReturned, rate: (product.current.unitsReturned * 100) / product.current.unitsSold, refund: num(product.current.refundAmount) }),
});

const revenue: Intent = {
  id: "sales.revenue", group: "sales", title: "Doanh thu", permissions: BOTH, slots: [periodSpec()],
  questions: ["Doanh thu {period} là bao nhiêu?", "{period} bán được bao nhiêu tiền?", "Cửa hàng thu được bao nhiêu {period}?", "Tổng doanh thu {period}", "Doanh thu {period} so với kỳ trước thế nào?", "Tình hình bán hàng {period} ra sao?"],
  keywords: ["doanh thu", "bán được", "thu được", "doanh số"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await load(ctx, period);
    if (isEmpty(data)) return emptyAnswer(data, period);
    const { current, previous, changes } = data.totals;
    const loss = num(current.grossProfit) < 0;
    return {
      headline: `Doanh thu thuần ${period.label} là ${compact(current.netRevenue)}, ${changePhrase(changes.netRevenue)} so với kỳ liền trước.`,
      tone: num(changes.netRevenue.difference) < 0 ? "warn" : "good",
      kpis: [
        { label: "Doanh thu thuần", value: compact(current.netRevenue), sub: `Kỳ trước: ${compact(previous.netRevenue)} · ${changeChip(changes.netRevenue)}` },
        { label: loss ? "Lỗ gộp" : "Lợi nhuận gộp", value: compact(loss ? current.grossProfit.slice(1) : current.grossProfit), sub: `Kỳ trước: ${compact(previous.grossProfit)} · ${changeChip(changes.grossProfit)}`, tone: loss ? "bad" : undefined },
        { label: "Đã bán (chưa trừ hàng trả)", value: int(current.unitsSold), sub: `Kỳ trước: ${int(previous.unitsSold)} · ${changeChip(changes.unitsSold)}` },
        { label: "Hàng trả", value: int(current.unitsReturned), sub: `Kỳ trước: ${int(previous.unitsReturned)}` },
      ],
      chart: {
        kind: "line", unit: "money", title: `Doanh thu thuần theo ${data.trend.granularity === "week" ? "tuần" : "ngày"}`, compareLabel: "Kỳ trước",
        points: data.trend.points.map((point) => ({ label: day(point.current.from), value: num(point.current.netRevenue), compare: num(point.previous.netRevenue) })),
      },
      basis: basisOf(data, period), actions: actions(period),
    };
  },
};

const profit: Intent = {
  id: "sales.profit", group: "sales", title: "Lợi nhuận gộp", permissions: BOTH, slots: [periodSpec(), topNSpec],
  questions: ["Lợi nhuận gộp {period} là bao nhiêu?", "{period} lãi gộp được bao nhiêu?", "Biên lợi nhuận {period} thế nào?", "Cửa hàng lãi bao nhiêu {period}?", "Sản phẩm nào đem lại nhiều lãi nhất {period}?"],
  keywords: ["lợi nhuận", "lãi", "lời", "biên"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await load(ctx, period);
    if (isEmpty(data)) return emptyAnswer(data, period);
    const { current, previous, changes } = data.totals;
    const loss = num(current.grossProfit) < 0;
    const top = data.items.filter((item) => num(item.current.grossProfit) > 0).sort((a, b) => num(b.current.grossProfit) - num(a.current.grossProfit));
    return {
      headline: `${loss ? "Lỗ gộp" : "Lợi nhuận gộp"} ${period.label} là ${compact(loss ? current.grossProfit.slice(1) : current.grossProfit)}${current.marginPercent === null ? "" : `, biên ${percent(current.marginPercent)}`}, ${changePhrase(changes.grossProfit)} so với kỳ liền trước.`,
      tone: loss ? "bad" : num(changes.grossProfit.difference) < 0 ? "warn" : "good",
      kpis: [
        { label: "Lợi nhuận gộp", value: compact(current.grossProfit), sub: `Kỳ trước: ${compact(previous.grossProfit)} · ${changeChip(changes.grossProfit)}`, tone: loss ? "bad" : undefined },
        { label: "Biên lợi nhuận gộp", value: percent(current.marginPercent), sub: `Kỳ trước: ${percent(previous.marginPercent)}` },
        { label: "Doanh thu thuần", value: compact(current.netRevenue), sub: `Giá vốn: ${compact(current.netCogs)}` },
      ],
      table: top.length ? { columns: PRODUCT_COLUMNS, rows: top.slice(0, slots.topN).map(productRow), total: top.length, link: { label: "Xem tất cả sản phẩm", to: linkTo(period, "products") } } : undefined,
      basis: { ...basisOf(data, period), notes: [...basisOf(data, period).notes, "Lợi nhuận gộp = doanh thu thuần − giá vốn; chưa trừ chi phí vận hành nên không phải lãi ròng."] },
      actions: actions(period),
    };
  },
};

const compare: Intent = {
  id: "sales.compare", group: "sales", title: "So với kỳ trước", permissions: BOTH, slots: [periodSpec()],
  questions: ["{period} so với kỳ trước thế nào?", "Doanh thu và lợi nhuận {period} thay đổi ra sao?", "Vì sao doanh thu {period} thay đổi?", "{period} bán tốt hơn hay kém hơn kỳ trước?"],
  keywords: ["so với", "kỳ trước", "thay đổi", "tăng giảm"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await load(ctx, period);
    if (isEmpty(data)) return emptyAnswer(data, period);
    const { changes } = data.totals;
    const rows: Array<{ name: string; now: number; before: number; change: string }> = ([["grossSales", "Tiền hàng"], ["discountAmount", "Giảm giá"], ["refundAmount", "Hoàn tiền"], ["netRevenue", "Doanh thu thuần"], ["netCogs", "Giá vốn"]] as const)
      .map(([key, label]) => ({ name: label, now: num(data.components[key].current), before: num(data.components[key].previous), change: changeChip(changeOf(num(data.components[key].current), num(data.components[key].previous))) }));
    rows.push({ name: "Lợi nhuận gộp", now: num(data.totals.current.grossProfit), before: num(data.totals.previous.grossProfit), change: changeChip(changes.grossProfit) });
    return {
      headline: `So với kỳ liền trước, doanh thu thuần ${changePhrase(changes.netRevenue)} và lợi nhuận gộp ${changePhrase(changes.grossProfit)}.`,
      tone: num(changes.netRevenue.difference) < 0 || num(changes.grossProfit.difference) < 0 ? "warn" : "good",
      table: { columns: [{ key: "name", label: "Khoản mục" }, { key: "now", label: period.label, kind: "money" }, { key: "before", label: "Kỳ trước", kind: "money" }, { key: "change", label: "Thay đổi", kind: "change" }], rows, total: rows.length },
      basis: basisOf(data, period), actions: [{ label: "Xem vì sao thay đổi", to: linkTo(period, "why") }, ...actions(period)],
      followUps: [{ label: "Sản phẩm nào kéo giảm?", intent: "sales.declining", slots: { period: period.preset, from: period.from, to: period.to } }],
    };
  },
};

const byCategory: Intent = {
  id: "sales.by_category", group: "sales", title: "Doanh thu theo nhóm hàng", permissions: BOTH, slots: [periodSpec(), topNSpec],
  questions: ["Nhóm hàng nào bán tốt nhất {period}?", "Doanh thu theo nhóm hàng {period}", "Nhóm hàng nào đem lại nhiều doanh thu nhất {period}?", "Nhóm sản phẩm nào lãi nhiều nhất {period}?"],
  keywords: ["nhóm hàng", "danh mục", "loại hàng"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await load(ctx, period);
    if (isEmpty(data)) return emptyAnswer(data, period);
    const groups = new Map<string, { units: number; revenue: number; profit: number; before: number }>();
    for (const item of data.items) {
      const key = item.category ?? "Chưa phân nhóm";
      const group = groups.get(key) ?? { units: 0, revenue: 0, profit: 0, before: 0 };
      group.units += item.current.unitsSold; group.revenue += num(item.current.netRevenue); group.profit += num(item.current.grossProfit); group.before += num(item.previous.netRevenue);
      groups.set(key, group);
    }
    const all = [...groups.entries()].sort((a, b) => b[1].revenue - a[1].revenue);
    const total = all.reduce((sum, [, group]) => sum + group.revenue, 0);
    const [leader, lead] = all[0];
    return {
      headline: `Nhóm "${leader}" dẫn đầu ${period.label} với ${compact(lead.revenue)}${total > 0 ? ` (${percent((lead.revenue * 100) / total)} doanh thu)` : ""}.`, tone: "info",
      table: { columns: [{ key: "name", label: "Nhóm hàng" }, { key: "units", label: "Đã bán", kind: "number" }, { key: "revenue", label: "Doanh thu", kind: "money" }, { key: "profit", label: "Lãi gộp", kind: "money" }, { key: "change", label: "So với kỳ trước", kind: "change" }],
        rows: all.slice(0, slots.topN).map(([name, group]) => ({ name, units: group.units, revenue: group.revenue, profit: group.profit, change: changeChip(changeOf(group.revenue, group.before)) })), total: all.length },
      basis: basisOf(data, period), actions: actions(period),
    };
  },
};

const discounts: Intent = {
  id: "sales.discounts", group: "sales", title: "Giảm giá đã cho khách", permissions: BOTH, slots: [periodSpec(), topNSpec],
  questions: ["Đã giảm giá cho khách bao nhiêu {period}?", "Tiền giảm giá {period} là bao nhiêu?", "Sản phẩm nào bị giảm giá nhiều nhất {period}?", "Khuyến mãi làm mất bao nhiêu doanh thu {period}?"],
  keywords: ["giảm giá", "khuyến mãi", "chiết khấu", "ưu đãi"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await load(ctx, period);
    if (isEmpty(data)) return emptyAnswer(data, period);
    const { current, previous } = data.totals;
    const gross = num(current.grossSales);
    const top = data.items.filter((item) => num(item.current.discountAmount) > 0).sort((a, b) => num(b.current.discountAmount) - num(a.current.discountAmount));
    const discount = num(current.discountAmount);
    return {
      headline: discount === 0 ? `Không có khoản giảm giá nào ${period.label}.` : `Đã giảm giá ${compact(discount)} ${period.label}${gross > 0 ? `, bằng ${percent((discount * 100) / gross)} tiền hàng` : ""}.`,
      tone: "info", empty: discount === 0,
      kpis: [{ label: "Giảm giá đã cho", value: compact(discount), sub: `Kỳ trước: ${compact(previous.discountAmount)}` }, { label: "Tiền hàng trước giảm giá", value: compact(gross) }],
      table: top.length ? { columns: [{ key: "name", label: "Sản phẩm" }, { key: "discount", label: "Giảm giá", kind: "money" }, { key: "share", label: "% tiền hàng", kind: "percent" }],
        rows: top.slice(0, slots.topN).map((item) => ({ name: item.name, discount: num(item.current.discountAmount), share: num(item.current.grossSales) > 0 ? (num(item.current.discountAmount) * 100) / num(item.current.grossSales) : null })), total: top.length } : undefined,
      basis: basisOf(data, period), actions: [{ label: "Quản lý khuyến mãi", to: "/promotions" }, ...actions(period)],
    };
  },
};

const start = (iso: string) => new Date(`${iso}T00:00:00.000+07:00`);
const PAY_LABEL: Record<string, string> = { CASH: "Tiền mặt", BANK_TRANSFER: "Chuyển khoản", PROMOTION: "Đơn 0 ₫ (khuyến mãi)" };

const payments: Intent = {
  id: "sales.payment_methods", group: "sales", title: "Doanh thu theo hình thức thanh toán", permissions: BOTH, slots: [periodSpec()],
  questions: ["Khách thanh toán bằng gì nhiều nhất {period}?", "Thu tiền mặt và chuyển khoản {period} là bao nhiêu?", "Tỷ lệ chuyển khoản {period} thế nào?", "Doanh thu theo hình thức thanh toán {period}"],
  keywords: ["thanh toán", "tiền mặt", "chuyển khoản"],
  async run(ctx, slots) {
    const period = slots.period!;
    const rows = await prisma.$queryRaw<Array<{ method: string; amount: number; orders: number }>>`
      SELECT p."payment_method" AS "method", COALESCE(SUM(p."amount"), 0)::float8 AS "amount", COUNT(DISTINCT o."id")::int AS "orders"
      FROM "order_payments" p JOIN "orders" o ON o."id" = p."order_id"
      WHERE o."business_id" = ${ctx.businessId}::uuid AND o."status" = 'COMPLETED'
        AND o."created_at" >= ${start(period.from)} AND o."created_at" < ${start(addDays(period.to, 1))}
      GROUP BY p."payment_method" ORDER BY SUM(p."amount") DESC
    `;
    const basis = { sources: ["Thanh toán của đơn hàng đã hoàn tất"], period: `${period.label} (${range(period.from, period.to)})`, notes: ["Tổng tiền khách thanh toán, chưa trừ tiền hoàn cho hàng trả."] };
    if (!rows.length) return { headline: `Chưa có thanh toán nào ${period.label}.`, tone: "info", empty: true, basis, actions: [{ label: "Xem đơn hàng", to: "/app/orders" }] };
    const total = rows.reduce((sum, row) => sum + row.amount, 0);
    const lead = rows[0];
    return {
      headline: `${PAY_LABEL[lead.method] ?? lead.method} chiếm nhiều nhất ${period.label}: ${compact(lead.amount)}${total > 0 ? ` (${percent((lead.amount * 100) / total)})` : ""}.`, tone: "info",
      table: { columns: [{ key: "method", label: "Hình thức" }, { key: "orders", label: "Số đơn", kind: "number" }, { key: "amount", label: "Số tiền", kind: "money" }, { key: "share", label: "Tỷ trọng", kind: "percent" }],
        rows: rows.map((row) => ({ method: PAY_LABEL[row.method] ?? row.method, orders: row.orders, amount: row.amount, share: total > 0 ? (row.amount * 100) / total : null })), total: rows.length },
      basis, actions: [{ label: "Xem đơn hàng", to: "/app/orders" }],
    };
  },
};

const hours: Intent = {
  id: "sales.busy_hours", group: "sales", title: "Giờ đông khách", permissions: BOTH, slots: [periodSpec("Kỳ", "last_30_days")],
  questions: ["Giờ nào đông khách nhất {period}?", "Khung giờ nào bán chạy nhất {period}?", "Cửa hàng đông nhất lúc mấy giờ {period}?"],
  keywords: ["giờ", "khung giờ", "đông khách", "cao điểm"],
  async run(ctx, slots) {
    const period = slots.period!;
    const rows = await prisma.$queryRaw<Array<{ hour: number; orders: number; amount: number }>>`
      SELECT EXTRACT(HOUR FROM o."created_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS "hour", COUNT(*)::int AS "orders", COALESCE(SUM(o."total_net_amount"), 0)::float8 AS "amount"
      FROM "orders" o WHERE o."business_id" = ${ctx.businessId}::uuid AND o."status" = 'COMPLETED'
        AND o."created_at" >= ${start(period.from)} AND o."created_at" < ${start(addDays(period.to, 1))}
      GROUP BY 1 ORDER BY 1
    `;
    const basis = { sources: [SOURCE], period: `${period.label} (${range(period.from, period.to)})`, notes: ["Giờ theo múi giờ của cửa hàng (UTC+7), tính theo thời điểm tạo đơn."] };
    if (!rows.length) return { headline: `Chưa có đơn hàng nào ${period.label}.`, tone: "info", empty: true, basis, actions: [] };
    const peak = [...rows].sort((a, b) => b.orders - a.orders)[0];
    const byHour = new Map(rows.map((row) => [row.hour, row]));
    const from = Math.min(...rows.map((row) => row.hour));
    const to = Math.max(...rows.map((row) => row.hour));
    return {
      headline: `Đông khách nhất lúc ${peak.hour}h–${peak.hour + 1}h với ${int(peak.orders)} đơn (${compact(peak.amount)}) ${period.label}.`, tone: "info",
      chart: { kind: "bars", unit: "number", title: "Số đơn theo giờ", points: Array.from({ length: to - from + 1 }, (_, index) => ({ label: `${from + index}h`, value: byHour.get(from + index)?.orders ?? 0 })) },
      basis, actions: [{ label: "Xem đơn hàng", to: "/app/orders" }],
    };
  },
};

async function orderTotals(ctx: Ctx, from: string, to: string) {
  const rows = await prisma.$queryRaw<Array<{ orders: number; net: number }>>`
    SELECT COUNT(*)::int AS "orders", COALESCE(SUM(o."total_net_amount"), 0)::float8 AS "net"
    FROM "orders" o WHERE o."business_id" = ${ctx.businessId}::uuid AND o."status" = 'COMPLETED'
      AND o."created_at" >= ${start(from)} AND o."created_at" < ${start(addDays(to, 1))}`;
  return rows[0] ?? { orders: 0, net: 0 };
}

const orders: Intent = {
  id: "sales.orders", group: "sales", title: "Số đơn và giá trị trung bình mỗi đơn", permissions: BOTH, slots: [periodSpec()],
  questions: ["{period} có bao nhiêu đơn hàng?", "Giá trị trung bình mỗi đơn {period} là bao nhiêu?", "Số đơn {period} so với kỳ trước thế nào?", "Mỗi đơn bán được bao nhiêu tiền {period}?"],
  keywords: ["đơn hàng", "số đơn", "trung bình", "mỗi đơn"],
  async run(ctx, slots) {
    const period = slots.period!;
    const previousTo = addDays(period.from, -1);
    const previousFrom = addDays(period.from, -period.days);
    const [now, before] = await Promise.all([orderTotals(ctx, period.from, period.to), orderTotals(ctx, previousFrom, previousTo)]);
    const basis = { sources: [SOURCE], period: `${period.label} (${range(period.from, period.to)}), so với ${range(previousFrom, previousTo)}`, notes: ["Giá trị đơn là tiền khách phải trả sau giảm giá, chưa trừ hàng trả."] };
    if (now.orders === 0) return { headline: `Chưa có đơn hàng nào ${period.label}.`, tone: "info", empty: true, basis, actions: [] };
    const average = now.net / now.orders;
    const change = changeOf(now.orders, before.orders);
    return {
      headline: `${period.label.charAt(0).toUpperCase()}${period.label.slice(1)} có ${int(now.orders)} đơn, trung bình ${dong(average)}/đơn; số đơn ${changePhrase(change)} so với kỳ liền trước.`, tone: "info",
      kpis: [{ label: "Số đơn", value: int(now.orders), sub: `Kỳ trước: ${int(before.orders)} · ${changeChip(change)}` }, { label: "Giá trị trung bình mỗi đơn", value: dong(average), sub: before.orders ? `Kỳ trước: ${dong(before.net / before.orders)}` : undefined }, { label: "Tổng tiền các đơn", value: compact(now.net) }],
      basis, actions: [{ label: "Xem đơn hàng", to: "/app/orders" }],
    };
  },
};

const item: Intent = {
  id: "sales.item", group: "sales", title: "Kết quả bán của một mã hàng", permissions: BOTH, slots: [itemSpec, periodSpec()],
  questions: ["{item} bán được bao nhiêu {period}?", "{item} bán thế nào {period}?", "Doanh thu của {item} {period} là bao nhiêu?", "Lợi nhuận của {item} {period}?"],
  keywords: ["mã", "sản phẩm", "bán được"],
  async run(ctx, slots) {
    const period = slots.period!;
    const variant = await prisma.productVariant.findFirst({ where: { id: slots.item!, businessId: ctx.businessId, template: { businessId: ctx.businessId } }, select: { id: true, sku: true, templateId: true, template: { select: { name: true } } } });
    if (!variant) throw new HttpError(404, "Không tìm thấy mã hàng trong cửa hàng.");
    const data = await load(ctx, period);
    const product = data.items.find((entry) => entry.id === variant.templateId);
    const sku = product?.variants.find((entry) => entry.id === variant.id);
    const name = `${variant.template.name} (${variant.sku})`;
    const basis = basisOf(data, period);
    const links = [{ label: "Mô phỏng giá bán", to: `/app/scenarios?variant=${variant.id}` }, { label: "Xem phân tích bán hàng", to: linkTo(period, "products") }];
    if (!sku || (sku.current.unitsSold === 0 && sku.previous.unitsSold === 0)) return { headline: `${name} chưa bán được cái nào ${period.label} và ở kỳ liền trước.`, tone: "info", empty: true, basis, actions: links };
    const { current, previous, changes } = sku;
    return {
      headline: `${name} bán ${int(current.unitsSold)} cái ${period.label}, doanh thu ${compact(current.netRevenue)} (${changePhrase(changes.netRevenue)} so với kỳ trước), lợi nhuận gộp ${compact(current.grossProfit)}.`,
      tone: num(changes.netRevenue.difference) < 0 ? "warn" : "info",
      kpis: [{ label: "Đã bán", value: int(current.unitsSold), sub: `Kỳ trước: ${int(previous.unitsSold)} · ${changeChip(changes.unitsSold)}` }, { label: "Doanh thu thuần", value: compact(current.netRevenue), sub: `Kỳ trước: ${compact(previous.netRevenue)} · ${changeChip(changes.netRevenue)}` },
        { label: "Lợi nhuận gộp", value: compact(current.grossProfit), sub: `Biên ${percent(current.marginPercent)}` }, { label: "Hàng trả", value: int(current.unitsReturned) }],
      basis, actions: links,
    };
  },
};

export const salesIntents: Intent[] = [revenue, profit, compare, topProducts, bottomProducts, growing, declining, lossMaking, lowMargin, highReturns, byCategory, discounts, payments, hours, orders, item];

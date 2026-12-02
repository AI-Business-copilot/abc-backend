import { calculateComparison, getSimulationBasis } from "../../../business-data/profit-simulation.service";
import { compact, dec, fullDay, int, percent } from "../format";
import { discountSpec, horizonSpec, itemSpec } from "../slots";
import type { Draft, Intent } from "../types";
import { variantName } from "./shared";

const BOTH = ["analytics.read", "finance.read"];
type Basis = Awaited<ReturnType<typeof getSimulationBasis>>;

const forecastTotal = (basis: Basis, horizon: number): number | null => {
  if (basis.forecast.status !== "READY") return null;
  const { d7, d14, d28 } = basis.forecast.totals;
  return Number(horizon === 7 ? d7 : horizon === 14 ? d14 : d28);
};

const forecast: Intent = {
  id: "forecast.item", group: "forecast", title: "Dự báo bán của một mã hàng", permissions: ["analytics.read"], slots: [itemSpec, horizonSpec],
  questions: ["{item} {horizon} ngày tới bán được bao nhiêu?", "Dự báo bán {item} trong {horizon} ngày tới", "{item} sắp tới bán nhanh hay chậm?", "Nhu cầu {item} {horizon} ngày tới thế nào?"],
  keywords: ["dự báo", "sắp tới", "ngày tới", "nhu cầu", "bán được bao nhiêu"],
  async run(ctx, slots) {
    const target = await variantName(ctx.businessId, slots.item!);
    const basis = await getSimulationBasis(ctx.businessId, { variantId: target.id });
    const actions = [{ label: "Xem gợi ý nhập hàng", to: `/app/replenishment?variant=${target.id}` }, { label: "Mô phỏng giá bán", to: `/app/scenarios?variant=${target.id}` }];
    const notes = ["Dự báo là số lượng dự kiến, không đảm bảo sẽ bán được."];
    if (basis.forecast.status !== "READY") {
      return { headline: `Chưa có dự báo phù hợp cho ${target.label}.`, tone: "info", empty: true, basis: { sources: ["Dự báo bán hàng của trợ lý"], notes: [basis.forecast.reason, ...notes] }, actions };
    }
    const quantity = forecastTotal(basis, slots.horizon)!;
    const pace = (basis.recent.unitsSold / basis.recent.days) * slots.horizon;
    const sellable = basis.stock.sellable;
    const gap = pace > 0 ? ((quantity - pace) * 100) / pace : null;
    const short = quantity > sellable + basis.stock.incoming;
    return {
      headline: `${target.label} dự kiến bán khoảng ${int(Math.round(quantity))} cái trong ${slots.horizon} ngày tới${gap === null ? "" : `, ${Math.abs(gap) < 1 ? "gần bằng" : gap > 0 ? "cao hơn" : "thấp hơn"} nhịp bán 28 ngày qua${Math.abs(gap) < 1 ? "" : ` (${percent(Math.abs(gap))})`}`}.${short ? " Tồn và hàng đang về có thể chưa đủ." : ""}`,
      tone: short ? "warn" : "info",
      kpis: [
        { label: `Dự báo ${slots.horizon} ngày`, value: `${int(Math.round(quantity))} cái` },
        { label: "Nhịp bán 28 ngày qua", value: `${int(Math.round(pace))} cái`, sub: `${int(basis.recent.unitsSold)} cái trong ${basis.recent.days} ngày` },
        { label: "Tồn có thể bán", value: `${int(sellable)} cái`, sub: basis.stock.incoming > 0 ? `Đang về thêm ${int(basis.stock.incoming)} cái` : undefined, tone: short ? "warn" : undefined },
      ],
      basis: { sources: ["Dự báo bán hàng của trợ lý", "Đơn hàng hoàn tất 28 ngày qua", "Tồn kho hiện tại"], period: `Dự báo từ ${fullDay(basis.forecast.start)}, dùng dữ liệu bán đến hết ${fullDay(basis.forecast.dataAsOf)}`, notes },
      actions,
      followUps: [7, 14, 28].filter((value) => value !== slots.horizon).map((value) => ({ label: `Dự báo ${value} ngày`, intent: "forecast.item", slots: { item: target.id, horizon: value } })),
    };
  },
};

const scenario: Intent = {
  id: "forecast.discount_scenario", group: "forecast", title: "Nếu giảm giá một mã hàng", permissions: BOTH, slots: [itemSpec, discountSpec, horizonSpec],
  questions: ["Nếu giảm giá {discount}% cho {item} thì lãi thế nào?", "Giảm giá {item} {discount}% trong {horizon} ngày có lời không?", "Giảm {discount}% {item} cần bán bao nhiêu để hòa vốn?", "Thử giảm giá {discount}% cho {item}"],
  keywords: ["nếu giảm", "giảm giá", "hòa vốn", "thử giá", "kịch bản"],
  async run(ctx, slots) {
    const target = await variantName(ctx.businessId, slots.item!);
    const basis = await getSimulationBasis(ctx.businessId, { variantId: target.id });
    const link = `/app/scenarios?variant=${target.id}&days=${slots.horizon}`;
    const actions = [{ label: "Mở Mô phỏng lợi nhuận", to: link }];
    const forecastQty = forecastTotal(basis, slots.horizon);
    const recentQty = Math.round((basis.recent.unitsSold / basis.recent.days) * slots.horizon);
    const quantity = forecastQty !== null && forecastQty <= 1_000_000 ? Math.round(forecastQty) : recentQty;
    const source = forecastQty !== null ? "dự báo bán của trợ lý" : "mức bán thực tế 28 ngày qua";
    const base = { price: basis.variant.basePrice, unitCost: basis.variant.costPrice };
    const recentDiscount = basis.recent.unitsSold > 0 && basis.recent.discountPercent !== null ? Number(basis.recent.discountPercent) : 0;
    const notes = ["Hệ thống không tự đoán khách mua thêm bao nhiêu khi giảm giá; kết quả giả định số lượng bán không đổi, kèm số lượng cần bán để không thua mốc.", "Lợi nhuận gộp chưa trừ chi phí vận hành."];
    const sources = ["Giá bán và giá vốn hiện tại", "Dự báo bán và thực tế 28 ngày qua"];
    if (quantity <= 0) return { headline: `${target.label} chưa có số lượng dự kiến bán để so sánh; hãy nhập số lượng ở trang Mô phỏng lợi nhuận.`, tone: "info", empty: true, basis: { sources, notes }, actions };
    if (slots.discount <= recentDiscount) return { headline: `Mức giảm ${slots.discount}% không lớn hơn mức đang giảm trung bình (${percent(recentDiscount)}), nên không tạo ra thay đổi.`, tone: "info", empty: true, basis: { sources, notes }, actions };
    const inputs = (discount: number) => ({ quantity: String(quantity), price: base.price, unitCost: base.unitCost, discountPercent: discount.toFixed(2), operatingExpense: null });
    const result = calculateComparison(inputs(recentDiscount), inputs(slots.discount));
    const diff = Number(result.changes.grossProfit.difference);
    const even = result.analysis.breakeven;
    const evenText = even.status === "REACHABLE" ? ` Cần bán ít nhất ${int(Number(even.quantity))} cái (hơn mốc ${int(quantity)} cái ${percent(even.increasePercent)}) để không thua.` : even.status === "UNREACHABLE" ? " Với mức giảm này mỗi cái bán ra không còn lãi nên bán nhiều hơn cũng không bù được." : "";
    const draft: Draft = {
      headline: `Nếu giảm giá ${dec(slots.discount)}% và vẫn bán ${int(quantity)} cái trong ${slots.horizon} ngày, lợi nhuận gộp ${diff === 0 ? "không đổi" : diff < 0 ? `giảm ${compact(-diff)}` : `tăng ${compact(diff)}`}.${evenText}`,
      tone: diff < 0 ? "warn" : "info",
      kpis: [
        { label: "Lợi nhuận gộp hiện tại", value: compact(result.baseline.grossProfit), sub: `${int(quantity)} cái theo ${source}` },
        { label: `Sau giảm ${dec(slots.discount)}%`, value: compact(result.scenario.grossProfit), tone: diff < 0 ? "warn" : undefined },
        { label: "Biên lợi nhuận gộp", value: percent(result.analysis.scenario.marginPercent), sub: `Hiện tại: ${percent(result.analysis.baseline.marginPercent)}` },
      ],
      basis: { sources, period: `${slots.horizon} ngày tới`, notes },
      actions: [...actions, { label: "Tạo khuyến mãi", to: "/promotions" }],
    };
    return draft;
  },
};

export const forecastIntents: Intent[] = [forecast, scenario];

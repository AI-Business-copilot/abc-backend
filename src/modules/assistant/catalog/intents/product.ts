import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { replenishmentService } from "../../../ai-forecast/replenishment.service";
import { addDays } from "../../../ai-insights/snapshot/build-snapshot";
import { calculateComparison, getSimulationBasis } from "../../../business-data/profit-simulation.service";
import { changeChip, changePhrase, compact, dec, dong, fullDay, int, percent } from "../format";
import { discountSpec, horizonSpec, itemSpec } from "../slots";
import type { Action, Draft, Intent } from "../types";
import { lotsToHandle } from "./lots";
import { changeOf } from "./sales";
import { incomingByVariant, soldByVariant, startOfDay, stockRows, variantName } from "./shared";

const BOTH = ["analytics.read", "finance.read"];
type Basis = Awaited<ReturnType<typeof getSimulationBasis>>;

const forecastTotal = (basis: Basis, horizon: number): number | null => {
  if (basis.forecast.status !== "READY") return null;
  const { d7, d14, d28 } = basis.forecast.totals;
  return Number(horizon === 7 ? d7 : horizon === 14 ? d14 : d28);
};

/** Units of one SKU sold on completed orders between two shop days (inclusive). */
async function unitsSold(businessId: string, variantId: string, from: string, to: string) {
  const rows = await prisma.$queryRaw<Array<{ units: number }>>`
    SELECT COALESCE(SUM(oi."quantity"), 0)::int AS "units"
    FROM "orders" o JOIN "order_items" oi ON oi."order_id" = o."id"
    WHERE o."business_id" = ${businessId}::uuid AND o."status" = 'COMPLETED' AND oi."variant_id" = ${variantId}::uuid
      AND o."created_at" >= ${startOfDay(from)} AND o."created_at" < ${startOfDay(addDays(to, 1))}`;
  return Number(rows[0]?.units ?? 0);
}

/**
 * What one SKU cost to buy: the last two receipts (unit cost, supplier, day) and the cheapest active supplier offer
 * per stock unit.
 */
async function purchaseCost(businessId: string, variantId: string) {
  const [receipts, offers] = await Promise.all([
    prisma.$queryRaw<Array<{ cost: number; supplier: string; day: string }>>`
      SELECT pri."actual_cost"::float8 AS "cost", s."name" AS "supplier", (r."received_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS "day"
      FROM "purchase_receipt_items" pri
      JOIN "purchase_receipts" r ON r."id" = pri."receipt_id" AND r."business_id" = ${businessId}::uuid AND r."status" = 'RECEIVED'
      JOIN "suppliers" s ON s."id" = r."supplier_id"
      WHERE pri."variant_id" = ${variantId}::uuid AND pri."received_qty" > 0
      ORDER BY r."received_at" DESC NULLS LAST LIMIT 2`,
    prisma.$queryRaw<Array<{ price: number; supplier: string }>>`
      SELECT sp."supply_price"::float8 AS "price", s."name" AS "supplier"
      FROM "supplier_products" sp JOIN "suppliers" s ON s."id" = sp."supplier_id"
      WHERE sp."business_id" = ${businessId}::uuid AND sp."variant_id" = ${variantId}::uuid AND sp."is_active" AND sp."supply_price" > 0
      ORDER BY sp."supply_price" ASC LIMIT 1`,
  ]);
  return { last: receipts[0] ?? null, previous: receipts[1] ?? null, cheapest: offers[0] ?? null };
}

/** "Lần nhập gần nhất 12.000 ₫ từ A (01/12/2026), tăng 5% so với lần trước; B đang chào 11.000 ₫." */
export function costSentence(cost: Awaited<ReturnType<typeof purchaseCost>>) {
  if (!cost.last) return cost.cheapest ? `Chưa nhập lần nào; giá chào thấp nhất ${dong(cost.cheapest.price)} từ ${cost.cheapest.supplier}.` : "";
  const { last, previous, cheapest } = cost;
  const rise = previous && previous.cost > 0 && last.cost !== previous.cost ? (last.cost - previous.cost) * 100 / previous.cost : null;
  const riseText = rise === null ? "" : `, ${rise > 0 ? "tăng" : "giảm"} ${percent(Math.abs(rise))} so với lần trước`;
  const cheaper = cheapest && cheapest.price < last.cost && cheapest.supplier !== last.supplier ? `; ${cheapest.supplier} đang chào ${dong(cheapest.price)}` : "";
  return `Lần nhập gần nhất ${dong(last.cost)} một sản phẩm từ ${last.supplier} (${fullDay(last.day)})${riseText}${cheaper}.`;
}

const overview: Intent = {
  id: "product.overview", group: "product", title: "Một sản phẩm đang thế nào", permissions: ["inventory.read"], slots: [itemSpec],
  hint: "Mọi thứ về một sản phẩm cụ thể: còn bao nhiêu, đủ bán mấy ngày, bán gần đây, dự báo, có cần nhập, lô cận date.",
  questions: [
    "{item} thế nào?", "{item} còn bao nhiêu hàng?", "{item} bán thế nào?", "{item} có cần nhập thêm không?", "{item} còn đủ bán mấy ngày?",
    "Dự báo bán {item}", "{item} có lô nào sắp hết hạn không?", "Nên nhập bao nhiêu {item}?",
  ],
  keywords: ["còn bao nhiêu", "tồn", "đủ bán", "bán thế nào", "dự báo", "cần nhập", "nên nhập", "sắp hết hạn", "sản phẩm"],
  async run(ctx, slots) {
    const may = (code: string) => ctx.permissions.includes(code);
    const target = await variantName(ctx.businessId, slots.item!);
    const week = { from: addDays(ctx.today, -7), to: addDays(ctx.today, -1) };
    const before = { from: addDays(ctx.today, -14), to: addDays(ctx.today, -8) };
    const [rows, sold28, incoming, now7, before7, restock, basis, lots, cost] = await Promise.all([
      stockRows(ctx.businessId, ctx.today, target.id),
      soldByVariant(ctx.businessId, ctx.today),
      incomingByVariant(ctx.businessId),
      unitsSold(ctx.businessId, target.id, week.from, week.to),
      unitsSold(ctx.businessId, target.id, before.from, before.to),
      may("analytics.read") ? replenishmentService.list(ctx.businessId, {}) : Promise.resolve(null),
      may("analytics.read") ? getSimulationBasis(ctx.businessId, { variantId: target.id }).catch(() => null) : Promise.resolve(null),
      may("inventory.lot.read") ? lotsToHandle(ctx) : Promise.resolve(null),
      may("finance.read") ? purchaseCost(ctx.businessId, target.id) : Promise.resolve(null),
    ]);
    const qty = rows[0]?.qty ?? 0;
    const rate = (sold28.get(target.id) ?? 0) / 28;
    const cover = rate > 0 ? Math.floor(qty / rate) : null;
    const coming = incoming.get(target.id) ?? 0;
    const entry = restock?.items.find((row) => row.variantId === target.id && (row.supply ? row.suggestedQty > 0 : row.status === "PENDING"));
    const forecast = basis ? forecastTotal(basis, 7) : null;
    const myLots = (lots?.all ?? []).filter((task) => task.variantId === target.id);
    const change = changeOf(now7, before7);

    const sentences = [
      qty === 0
        ? `${target.label} đang hết hàng có thể bán${coming ? `, đang về ${int(coming)}` : ""}.`
        : `${target.label} còn ${int(qty)} có thể bán${cover !== null ? `, đủ bán khoảng ${int(cover)} ngày` : ", 28 ngày qua chưa bán được"}${coming ? ` (đang về thêm ${int(coming)})` : ""}.`,
      `7 ngày qua bán ${int(now7)}${before7 || now7 ? ` (${changePhrase(change)} so với 7 ngày trước đó)` : ""}.`,
    ];
    if (entry) sentences.push(`Nên nhập ${int(entry.suggestedQty)}${entry.supplierName ? ` từ ${entry.supplierName}` : ""}${entry.orderByDate ? `, đặt trước ${fullDay(entry.orderByDate)}` : ""}.`);
    else if (restock) sentences.push("Chưa cần nhập thêm.");
    const costText = cost ? costSentence(cost) : "";
    if (costText) sentences.push(costText);
    const firstLot = myLots[0];
    if (firstLot) sentences.push(`Lô ${firstLot.lotNumber}: ${firstLot.todo.charAt(0).toLocaleLowerCase("vi")}${firstLot.todo.slice(1)}.`);

    const actions: Action[] = [];
    if (firstLot?.step === "RETURN") actions.push({ label: "Lập phiếu trả NCC", to: `/purchases/returns?lotItemId=${encodeURIComponent(firstLot.lotItemId)}` });
    if (entry) actions.push({ label: "Xem gợi ý nhập", to: `/app/replenishment?variant=${target.id}` });
    actions.push({ label: "Mô phỏng giá bán", to: `/app/scenarios?variant=${target.id}` });

    return {
      headline: sentences.join(" "),
      tone: qty === 0 || firstLot?.step === "RETURN" || entry?.urgency === "CRITICAL" ? "bad" : entry || myLots.length || (cover !== null && cover < 14) ? "warn" : "good",
      kpis: [
        { label: "Có thể bán", value: int(qty), sub: cover !== null ? `Đủ bán khoảng ${int(cover)} ngày` : "28 ngày qua chưa bán được", tone: qty === 0 ? "bad" : undefined },
        { label: "Bán 7 ngày qua", value: int(now7), sub: `7 ngày trước ${int(before7)} · ${changeChip(change)}` },
        forecast !== null
          ? { label: "Dự báo 7 ngày tới", value: int(Math.round(forecast)), sub: forecast > qty + coming ? "Tồn và hàng đang về có thể không đủ" : undefined, tone: forecast > qty + coming ? "warn" as const : undefined }
          : { label: "Đang về", value: int(coming), sub: "Từ đơn đặt mua đã xác nhận" },
      ],
      table: myLots.length ? {
        columns: [{ key: "lot", label: "Lô" }, { key: "expires", label: "Hết hạn", kind: "date" }, { key: "qty", label: "Còn", kind: "number" }, { key: "todo", label: "Cần làm" }],
        rows: myLots.slice(0, 5).map((task) => ({ lot: task.lotNumber, expires: task.expires, qty: task.quantity, todo: task.todo })), total: myLots.length,
        link: { label: "Xem lô hàng", to: `/inventory/lots?q=${encodeURIComponent(target.sku)}` },
      } : undefined,
      basis: {
        sources: ["Tồn kho hiện tại", "Đơn hàng hoàn tất", ...(restock ? ["Gợi ý nhập hàng"] : []), ...(forecast !== null ? ["Dự báo bán hàng"] : []), ...(lots ? ["Lô hàng"] : []), ...(costText ? ["Phiếu nhập kho và giá chào của nhà cung cấp"] : [])],
        notes: ["Có thể bán không gồm hàng hỏng, lô hết hạn hoặc lô đã đến mốc xử lý.", "Đủ bán ước tính theo tốc độ bán 28 ngày qua, chưa tính mùa vụ hay khuyến mãi."],
      },
      actions: actions.slice(0, 2),
      followUps: may("finance.read") && may("analytics.read") ? [{ label: "Nếu giảm giá 10% thì sao?", intent: "product.discount", slots: { item: target.id, discount: 10 } }] : [],
    };
  },
};

const discount: Intent = {
  id: "product.discount", group: "product", title: "Nếu giảm giá một sản phẩm", permissions: BOTH, slots: [itemSpec, discountSpec, horizonSpec],
  hint: "Thử giảm giá một sản phẩm: lãi thay đổi thế nào, cần bán bao nhiêu để không thua.",
  questions: [
    "Nếu giảm giá {discount}% cho {item} thì lãi thế nào?", "Giảm giá {item} {discount}% trong {horizon} ngày có lời không?", "Giảm {discount}% {item} cần bán bao nhiêu để hòa vốn?",
    "Thử giảm giá {discount}% cho {item}", "Giảm {discount}% cho {item} có lợi không?", "Nếu hạ giá {item} {discount}% thì lợi nhuận đổi thế nào?",
  ],
  keywords: ["nếu giảm", "giảm giá", "hòa vốn", "thử giá", "hạ giá", "khuyến mãi"],
  async run(ctx, slots) {
    const target = await variantName(ctx.businessId, slots.item!);
    const basis = await getSimulationBasis(ctx.businessId, { variantId: target.id });
    const actions = [{ label: "Mở mô phỏng lợi nhuận", to: `/app/scenarios?variant=${target.id}&days=${slots.horizon}` }];
    const forecastQty = forecastTotal(basis, slots.horizon);
    const recentQty = Math.round((basis.recent.unitsSold / basis.recent.days) * slots.horizon);
    const quantity = forecastQty !== null && forecastQty <= 1_000_000 ? Math.round(forecastQty) : recentQty;
    const source = forecastQty !== null ? "dự báo bán" : "mức bán 28 ngày qua";
    const base = { price: basis.variant.basePrice, unitCost: basis.variant.costPrice };
    const recentDiscount = basis.recent.unitsSold > 0 && basis.recent.discountPercent !== null ? Number(basis.recent.discountPercent) : 0;
    const notes = ["Giả định số lượng bán không đổi khi giảm giá, kèm số lượng cần bán để không thua.", "Lợi nhuận gộp chưa trừ chi phí vận hành."];
    const sources = ["Giá bán và giá vốn hiện tại", "Dự báo bán và thực tế 28 ngày qua"];
    if (quantity <= 0) return { headline: `${target.label} chưa có số lượng dự kiến bán để so sánh; hãy nhập số lượng ở trang mô phỏng lợi nhuận.`, tone: "info", empty: true, basis: { sources, notes }, actions };
    if (slots.discount <= recentDiscount) return { headline: `Mức giảm ${slots.discount}% không lớn hơn mức đang giảm trung bình (${percent(recentDiscount)}), nên không tạo ra thay đổi.`, tone: "info", empty: true, basis: { sources, notes }, actions };
    const inputs = (value: number) => ({ quantity: String(quantity), price: base.price, unitCost: base.unitCost, discountPercent: value.toFixed(2), operatingExpense: null });
    const result = calculateComparison(inputs(recentDiscount), inputs(slots.discount));
    const diff = Number(result.changes.grossProfit.difference);
    const even = result.analysis.breakeven;
    const evenText = even.status === "REACHABLE" ? ` Cần bán ít nhất ${int(Number(even.quantity))} (hơn ${int(quantity)} là ${percent(even.increasePercent)}) để không thua.` : even.status === "UNREACHABLE" ? " Với mức giảm này mỗi sản phẩm bán ra không còn lãi nên bán nhiều hơn cũng không bù được." : "";
    const draft: Draft = {
      headline: `Nếu giảm giá ${dec(slots.discount)}% và vẫn bán ${int(quantity)} trong ${slots.horizon} ngày, lãi gộp ${diff === 0 ? "không đổi" : diff < 0 ? `giảm ${compact(-diff)}` : `tăng ${compact(diff)}`}.${evenText}`,
      tone: diff < 0 ? "warn" : "info",
      kpis: [
        { label: "Lãi gộp hiện tại", value: compact(result.baseline.grossProfit), sub: `${int(quantity)} sản phẩm theo ${source}` },
        { label: `Sau giảm ${dec(slots.discount)}%`, value: compact(result.scenario.grossProfit), tone: diff < 0 ? "warn" : undefined },
        { label: "Biên lãi gộp", value: percent(result.analysis.scenario.marginPercent), sub: `Hiện tại ${percent(result.analysis.baseline.marginPercent)}` },
      ],
      basis: { sources, period: `${slots.horizon} ngày tới`, notes },
      actions: [...actions, { label: "Tạo khuyến mãi", to: "/promotions" }],
    };
    return draft;
  },
};

export const productIntents: Intent[] = [overview, discount];

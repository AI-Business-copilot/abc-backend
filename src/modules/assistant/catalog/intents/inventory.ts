import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { compact, dec, int, percent } from "../format";
import { itemSpec, topNSpec } from "../slots";
import type { Column, Intent } from "../types";
import { SEVERITY_LABEL, findings, incomingByVariant, insightBasis, metric, soldByVariant, stockRows, variantName, type InsightRow } from "./shared";

const STOCK_READ = ["inventory.read"];
const INSIGHT_SOURCE = "Phân tích tồn kho và dự báo bán hàng";
const link = (to: string, label: string) => ({ label, to });

const item: Intent = {
  id: "inventory.item", group: "inventory", title: "Tồn kho của một mã hàng", permissions: STOCK_READ, slots: [itemSpec],
  questions: ["{item} còn bao nhiêu hàng?", "Tồn kho {item} là bao nhiêu?", "{item} còn đủ bán mấy ngày?", "Kiểm tra tồn kho {item}", "{item} có sắp hết không?", "Còn bao nhiêu {item} trong kho?"],
  keywords: ["còn bao nhiêu", "tồn", "tồn kho", "sắp hết", "đủ bán"],
  async run(ctx, slots) {
    const target = await variantName(ctx.businessId, slots.item!);
    const [rows, sold, incoming] = await Promise.all([stockRows(ctx.businessId, ctx.today, target.id, ctx.finance), soldByVariant(ctx.businessId, ctx.today), incomingByVariant(ctx.businessId)]);
    const row = rows[0];
    const qty = row?.qty ?? 0;
    const units = sold.get(target.id) ?? 0;
    const rate = units / 28;
    const cover = rate > 0 ? Math.floor(qty / rate) : null;
    const coming = incoming.get(target.id) ?? 0;
    const lead = row?.leadTime ?? 0;
    const short = cover !== null && lead > 0 && cover < lead && coming === 0;
    const damaged = Math.max(0, (row?.physical ?? 0) - qty);
    return {
      headline: qty === 0
        ? `${target.label} đang hết hàng có thể bán${coming > 0 ? `, đang về thêm ${int(coming)} cái` : ""}.`
        : `${target.label} còn ${int(qty)} cái có thể bán${cover !== null ? `, đủ bán khoảng ${int(cover)} ngày theo tốc độ bán 28 ngày qua` : ", chưa ghi nhận bán trong 28 ngày qua"}.`,
      tone: qty === 0 || short ? "bad" : cover !== null && cover < 14 ? "warn" : "good",
      kpis: [
        { label: "Có thể bán", value: `${int(qty)} cái`, tone: qty === 0 ? "bad" : undefined, sub: damaged > 0 ? `Còn ${int(damaged)} cái hỏng, hết hạn hoặc không dùng được` : undefined },
        { label: "Đang về", value: `${int(coming)} cái`, sub: "Từ đơn đặt mua đã xác nhận" },
        { label: "Bán trung bình", value: `${dec(rate)} cái/ngày`, sub: `${int(units)} cái trong 28 ngày qua` },
        { label: "Đủ bán", value: cover === null ? "—" : `${int(cover)} ngày`, sub: lead > 0 ? `Thời gian nhập hàng: ${int(lead)} ngày` : undefined, tone: short ? "bad" : undefined },
      ],
      basis: { sources: ["Tồn kho hiện tại", "Đơn hàng hoàn tất 28 ngày qua", "Đơn đặt mua đang về"], notes: ["Tồn có thể bán không gồm hàng hỏng, lô hết hạn hoặc lô không dùng được.", "Đủ bán ước tính theo tốc độ bán trung bình, chưa tính mùa vụ hay khuyến mãi."] },
      actions: [link(`/app/replenishment?variant=${target.id}`, "Xem gợi ý nhập hàng"), link(`/app/scenarios?variant=${target.id}`, "Mô phỏng giá bán"), link(`/inventory/lots?q=${encodeURIComponent(target.sku)}`, "Xem lô hàng")],
      followUps: [{ label: "Dự báo bán 7 ngày tới", intent: "forecast.item", slots: { item: target.id, horizon: 7 } }, { label: "Lịch sử nhập xuất", intent: "inventory.movements", slots: { item: target.id } }],
    };
  },
};

const insightColumns: Column[] = [{ key: "name", label: "Sản phẩm" }, { key: "sku", label: "Mã" }, { key: "stock", label: "Tồn bán được", kind: "number" }, { key: "cover", label: "Đủ bán (ngày)", kind: "number" }, { key: "level", label: "Mức độ" }];
const insightRow = (row: InsightRow) => ({ name: row.productName, sku: row.sku, stock: metric(row, "stockAvailable"), cover: metric(row, "daysOfCover"), level: SEVERITY_LABEL[row.severity] ?? row.severity });

function insightIntent(spec: { id: string; title: string; questions: string[]; keywords: string[]; query: { group?: string; type?: string }; headline(total: number, first: InsightRow): string; empty: string; tone: "warn" | "bad"; columns?: Column[]; row?(row: InsightRow): Record<string, string | number | null> }): Intent {
  return {
    id: spec.id, group: "inventory", title: spec.title, questions: spec.questions, keywords: spec.keywords, permissions: ["analytics.read"], slots: [topNSpec],
    async run(ctx, slots) {
      const { analysis, items } = await findings(ctx.businessId, spec.query, slots.topN, ctx.finance);
      const current = items.filter((row) => row.current);
      const basis = insightBasis(analysis, INSIGHT_SOURCE);
      const actions = [link("/app/today", "Mở Cảnh báo & ưu tiên")];
      if (!analysis || current.length === 0) {
        const stale = items.length > current.length;
        return { headline: !analysis ? "Chưa có lần phân tích nào, nên chưa thể trả lời." : stale ? "Các cảnh báo hiện có đã cũ so với lần phân tích mới nhất, hãy chạy lại phân tích." : spec.empty, tone: !analysis || stale ? "warn" : "good", empty: true, basis, actions };
      }
      return {
        headline: spec.headline(current.length, current[0]), tone: spec.tone,
        table: { columns: spec.columns ?? insightColumns, rows: current.slice(0, slots.topN).map(spec.row ?? insightRow), total: current.length, link: link("/app/today", "Xem tất cả ở Cảnh báo & ưu tiên") },
        basis, actions: [...actions, link("/app/replenishment", "Xem gợi ý nhập hàng")],
      };
    },
  };
}

const valueColumns: Column[] = [{ key: "name", label: "Sản phẩm" }, { key: "sku", label: "Mã" }, { key: "stock", label: "Tồn bán được", kind: "number" }, { key: "cover", label: "Đủ bán (ngày)", kind: "number" }, { key: "value", label: "Giá trị cần chú ý", kind: "money" }];
const valueRow = (row: InsightRow) => ({ name: row.productName, sku: row.sku, stock: metric(row, "stockAvailable"), cover: metric(row, "daysOfCover"), value: row.valueAtRisk });

const lowStock = insightIntent({
  id: "inventory.low_stock", title: "Hàng sắp hết", query: { group: "out_of_stock" },
  questions: ["Mã nào sắp hết hàng?", "Hàng nào có nguy cơ hết trước khi hàng mới về?", "Những sản phẩm nào cần nhập gấp?", "Có mặt hàng nào sắp hết không?", "Top {topN} hàng sắp hết"],
  keywords: ["sắp hết", "hết hàng", "thiếu hàng", "cạn", "nhập gấp"],
  headline: (total, first) => `${int(total)} mã hàng có nguy cơ hết hàng; gấp nhất là ${first.productName}${metric(first, "daysOfCover") === null ? "" : ` (đủ bán ${int(metric(first, "daysOfCover")!)} ngày)`}.`,
  empty: "Hiện chưa có mã hàng nào có nguy cơ hết hàng.", tone: "bad",
});

const overstock = insightIntent({
  id: "inventory.overstock", title: "Hàng tồn quá nhiều", query: { type: "OVERSTOCK" },
  questions: ["Mã nào đang tồn quá nhiều?", "Hàng nào nhập dư, bán không kịp?", "Sản phẩm nào nên ngừng nhập thêm?", "Có mặt hàng nào tồn nhiều không?"],
  keywords: ["tồn nhiều", "dư", "tồn quá", "ngừng nhập"],
  headline: (total, first) => `${int(total)} mã hàng đang tồn nhiều so với tốc độ bán; đáng chú ý nhất là ${first.productName}${first.valueAtRisk ? ` (khoảng ${compact(first.valueAtRisk)} vốn đang nằm kho)` : ""}.`,
  empty: "Hiện chưa có mã hàng nào tồn quá nhiều.", tone: "warn", columns: valueColumns, row: valueRow,
});

const slowMoving = insightIntent({
  id: "inventory.slow_moving", title: "Hàng bán chậm", query: { type: "SLOW_MOVING" },
  questions: ["Mã nào lâu rồi không bán được?", "Hàng nào bán chậm, nằm kho lâu?", "Sản phẩm nào đang ế?", "Có hàng nào không ai mua không?"],
  keywords: ["bán chậm", "ế", "lâu không bán", "không bán được"],
  headline: (total, first) => `${int(total)} mã hàng đang bán chậm; ${first.productName}${metric(first, "daysWithoutSale") === null ? "" : ` đã ${int(metric(first, "daysWithoutSale")!)} ngày chưa bán được`}.`,
  empty: "Hiện chưa có mã hàng nào bán chậm bất thường.", tone: "warn", columns: valueColumns, row: valueRow,
});

const outOfStock: Intent = {
  id: "inventory.out_of_stock", group: "inventory", title: "Hàng đang hết nhưng vẫn có người mua", permissions: STOCK_READ, slots: [topNSpec],
  questions: ["Mã nào đang hết hàng?", "Hiện có những mặt hàng nào hết hàng?", "Hàng nào đã hết mà vẫn bán chạy?", "Danh sách hàng hết kho"],
  keywords: ["hết hàng", "đã hết", "hết kho", "không còn"],
  async run(ctx, slots) {
    const [rows, sold] = await Promise.all([stockRows(ctx.businessId, ctx.today, undefined, ctx.finance), soldByVariant(ctx.businessId, ctx.today, 60)]);
    const gone = rows.filter((row) => row.qty === 0 && (sold.get(row.id) ?? 0) > 0).sort((a, b) => (sold.get(b.id) ?? 0) - (sold.get(a.id) ?? 0));
    const basis = { sources: ["Tồn kho hiện tại", "Đơn hàng hoàn tất 60 ngày qua"], notes: ["Chỉ liệt kê mã đang hoạt động, hết hàng có thể bán và đã bán được trong 60 ngày qua."] };
    if (!gone.length) return { headline: "Hiện không có mã hàng nào đang hết mà vẫn có người mua gần đây.", tone: "good", empty: true, basis, actions: [] };
    return {
      headline: `${int(gone.length)} mã hàng đang hết hàng có thể bán dù đã bán được trong 60 ngày qua; ${gone[0].name} bán nhiều nhất (${int(sold.get(gone[0].id) ?? 0)} cái).`, tone: "bad",
      table: { columns: [{ key: "name", label: "Sản phẩm" }, { key: "sku", label: "Mã" }, { key: "sold", label: "Đã bán 60 ngày", kind: "number" }], rows: gone.slice(0, slots.topN).map((row) => ({ name: row.name, sku: row.sku, sold: sold.get(row.id) ?? 0 })), total: gone.length },
      basis, actions: [link("/app/replenishment", "Xem gợi ý nhập hàng")],
    };
  },
};

const value: Intent = {
  id: "inventory.value", group: "inventory", title: "Giá trị tồn kho", permissions: ["inventory.read", "finance.read"], slots: [topNSpec],
  questions: ["Giá trị tồn kho hiện tại là bao nhiêu?", "Kho đang giữ bao nhiêu tiền hàng?", "Vốn nằm trong kho là bao nhiêu?", "Giá trị tồn kho theo nhóm hàng"],
  keywords: ["giá trị tồn", "vốn", "tiền hàng", "tổng tồn"],
  async run(ctx, slots) {
    const rows = await stockRows(ctx.businessId, ctx.today, undefined, ctx.finance);
    const total = rows.reduce((sum, row) => sum + row.qty * row.cost, 0);
    const units = rows.reduce((sum, row) => sum + row.qty, 0);
    const groups = new Map<string, { units: number; value: number }>();
    for (const row of rows) {
      const key = row.category ?? "Chưa phân nhóm";
      const group = groups.get(key) ?? { units: 0, value: 0 };
      group.units += row.qty; group.value += row.qty * row.cost; groups.set(key, group);
    }
    const all = [...groups.entries()].filter(([, group]) => group.units > 0).sort((a, b) => b[1].value - a[1].value);
    const basis = { sources: ["Tồn kho hiện tại", "Giá vốn trong danh mục sản phẩm"], notes: ["Giá trị = số lượng có thể bán × giá vốn hiện tại trong danh mục, không gồm hàng hỏng hoặc hết hạn."] };
    if (!all.length) return { headline: "Kho hiện không có hàng có thể bán.", tone: "info", empty: true, basis, actions: [] };
    return {
      headline: `Tồn kho có thể bán gồm ${int(units)} cái, trị giá khoảng ${compact(total)} theo giá vốn.`, tone: "info",
      kpis: [{ label: "Giá trị tồn kho", value: compact(total) }, { label: "Số lượng có thể bán", value: int(units) }, { label: "Số mã còn hàng", value: int(rows.filter((row) => row.qty > 0).length), sub: `trên ${int(rows.length)} mã đang hoạt động` }],
      table: { columns: [{ key: "name", label: "Nhóm hàng" }, { key: "units", label: "Số lượng", kind: "number" }, { key: "value", label: "Giá trị", kind: "money" }, { key: "share", label: "Tỷ trọng", kind: "percent" }],
        rows: all.slice(0, slots.topN).map(([name, group]) => ({ name, units: group.units, value: group.value, share: total > 0 ? (group.value * 100) / total : null })), total: all.length },
      basis, actions: [link("/app/products", "Xem sản phẩm và tồn kho")],
      followUps: [{ label: "Mã nào giữ nhiều vốn nhất?", intent: "inventory.top_value", slots: {} }],
    };
  },
};

const topValue: Intent = {
  id: "inventory.top_value", group: "inventory", title: "Mã hàng giữ nhiều vốn nhất", permissions: ["inventory.read", "finance.read"], slots: [topNSpec],
  questions: ["Mã nào đang giữ nhiều vốn nhất trong kho?", "Top {topN} mã hàng có giá trị tồn cao nhất", "Hàng nào chiếm nhiều tiền vốn nhất?"],
  keywords: ["nhiều vốn", "giá trị cao", "chiếm vốn"],
  async run(ctx, slots) {
    const [rows, sold] = await Promise.all([stockRows(ctx.businessId, ctx.today, undefined, ctx.finance), soldByVariant(ctx.businessId, ctx.today)]);
    const total = rows.reduce((sum, row) => sum + row.qty * row.cost, 0);
    const top = rows.filter((row) => row.qty > 0 && row.cost > 0).sort((a, b) => b.qty * b.cost - a.qty * a.cost);
    const basis = { sources: ["Tồn kho hiện tại", "Giá vốn trong danh mục sản phẩm"], notes: ["Giá trị = số lượng có thể bán × giá vốn hiện tại."] };
    if (!top.length) return { headline: "Chưa có mã hàng nào có giá trị tồn để xếp hạng.", tone: "info", empty: true, basis, actions: [] };
    const lead = top[0];
    return {
      headline: `${lead.name} đang giữ nhiều vốn nhất: ${compact(lead.qty * lead.cost)}${total > 0 ? ` (${percent((lead.qty * lead.cost * 100) / total)} giá trị kho)` : ""}.`, tone: "info",
      table: { columns: [{ key: "name", label: "Sản phẩm" }, { key: "sku", label: "Mã" }, { key: "qty", label: "Tồn", kind: "number" }, { key: "value", label: "Giá trị", kind: "money" }, { key: "sold", label: "Bán 28 ngày", kind: "number" }],
        rows: top.slice(0, slots.topN).map((row) => ({ name: row.name, sku: row.sku, qty: row.qty, value: row.qty * row.cost, sold: sold.get(row.id) ?? 0 })), total: top.length },
      basis, actions: [link("/app/today", "Mở Cảnh báo & ưu tiên")],
    };
  },
};

const LEDGER_LABEL: Record<string, string> = { PURCHASE_RECEIPT: "Nhập hàng", POS_SALE: "Bán hàng", CUSTOMER_RETURN: "Khách trả hàng", VENDOR_RETURN: "Trả nhà cung cấp", SCRAP_DISPOSAL: "Hủy hàng", SCRAP_PHYSICALLY_DISPOSED: "Hủy hàng" };

const movements: Intent = {
  id: "inventory.movements", group: "inventory", title: "Lịch sử nhập xuất của một mã hàng", permissions: STOCK_READ, slots: [itemSpec, topNSpec],
  questions: ["Lịch sử nhập xuất của {item} thế nào?", "{item} gần đây nhập và xuất ra sao?", "{item} có biến động kho gì gần đây?", "Xem sổ kho của {item}"],
  keywords: ["lịch sử", "nhập xuất", "sổ kho", "biến động kho"],
  async run(ctx, slots) {
    const target = await variantName(ctx.businessId, slots.item!);
    const rows = await prisma.$queryRaw<Array<{ at: Date; type: string; change: number; after: number }>>`
      SELECT l."created_at" AS "at", l."transaction_type" AS "type", l."quantity_changed" AS "change", l."balance_after" AS "after"
      FROM "inventory_ledger" l WHERE l."business_id" = ${ctx.businessId}::uuid AND l."variant_id" = ${target.id}::uuid
      ORDER BY l."created_at" DESC LIMIT ${slots.topN * 2}`;
    const basis = { sources: ["Sổ kho"], notes: ["Mỗi dòng là một lần thay đổi tồn; số dư sau là tồn của mã hàng sau lần đó."] };
    const actions = [link(`/app/products`, "Xem sản phẩm và tồn kho")];
    if (!rows.length) return { headline: `${target.label} chưa có biến động kho nào.`, tone: "info", empty: true, basis, actions };
    const fmt = new Intl.DateTimeFormat("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    const bought = rows.filter((row) => row.change > 0).reduce((sum, row) => sum + row.change, 0);
    const out = rows.filter((row) => row.change < 0).reduce((sum, row) => sum + row.change, 0);
    return {
      headline: `${int(rows.length)} biến động gần nhất của ${target.label}: nhập vào ${int(bought)}, xuất ra ${int(-out)}; tồn hiện ghi nhận ${int(rows[0].after)}.`, tone: "info",
      table: { columns: [{ key: "at", label: "Thời điểm" }, { key: "type", label: "Loại" }, { key: "change", label: "Thay đổi", kind: "number" }, { key: "after", label: "Tồn sau", kind: "number" }],
        rows: rows.map((row) => ({ at: fmt.format(row.at), type: LEDGER_LABEL[row.type] ?? row.type, change: row.change, after: row.after })), total: rows.length },
      basis, actions,
    };
  },
};

export const inventoryIntents: Intent[] = [item, lowStock, outOfStock, overstock, slowMoving, value, topValue, movements];

import { Prisma } from "@prisma/client";

import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { addDays } from "../../../ai-insights/snapshot/build-snapshot";
import { compact, fullDay, int } from "../format";
import { daysSpec, topNSpec } from "../slots";
import type { Cell, Intent } from "../types";
import { SEVERITY_LABEL, findings, insightBasis, metric } from "./shared";

const LOT_READ = ["inventory.lot.read"];
const LOT_ACTIONS = [{ label: "Xem lô hàng", to: "/inventory/lots" }];

interface LotRow { sku: string; name: string; lot: string; expires: string; qty: number; cost: number }

async function lots(businessId: string, where: Prisma.Sql, finance = true): Promise<LotRow[]> {
  const rows = await prisma.$queryRaw<LotRow[]>`
    SELECT pv."sku", pt."name", pl."lot_number" AS "lot", (li."expiration_date")::text AS "expires",
           SUM(GREATEST(ib."quantity_on_hand" - ib."damaged_quantity", 0))::int AS "qty", pv."cost_price"::float8 AS "cost"
    FROM "inventory_balances" ib
    JOIN "product_lot_items" li ON li."id" = ib."lot_item_id"
    JOIN "product_lots" pl ON pl."id" = li."lot_id"
    JOIN "product_variants" pv ON pv."id" = ib."variant_id" AND pv."business_id" = ib."business_id"
    JOIN "product_templates" pt ON pt."id" = pv."template_id" AND pt."business_id" = pv."business_id"
    WHERE ib."business_id" = ${businessId}::uuid AND ${where}
    GROUP BY pv."sku", pt."name", pl."lot_number", li."expiration_date", pv."cost_price"
    HAVING SUM(GREATEST(ib."quantity_on_hand" - ib."damaged_quantity", 0)) > 0
    ORDER BY li."expiration_date", pt."name"`;
  // F10: gia von chi Owner duoc xem.
  return finance ? rows : rows.map((row) => ({ ...row, cost: 0 }));
}

const within = (today: string, days: number) => Prisma.sql`li."status" IN ('HEALTHY', 'WARNING') AND li."expiration_date" >= ${today}::date AND li."expiration_date" <= ${addDays(today, days)}::date`;
const daysLeft = (today: string, expires: string) => Math.round((Date.parse(`${expires}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);

const expiring: Intent = {
  id: "lots.expiring", group: "lots", title: "Lô sắp hết hạn", permissions: LOT_READ, slots: [daysSpec(30, [7, 14, 30, 60]), topNSpec],
  questions: ["Lô nào sắp hết hạn trong {days} ngày tới?", "Hàng nào sắp hết hạn?", "Có lô hàng nào hết hạn trong {days} ngày tới không?", "Danh sách lô cần bán gấp vì sắp hết hạn", "Top {topN} lô gần hết hạn nhất"],
  keywords: ["hết hạn", "sắp hết hạn", "hạn dùng", "date", "cận date"],
  async run(ctx, slots) {
    const rows = await lots(ctx.businessId, within(ctx.today, slots.days), ctx.finance);
    const basis = { sources: ["Lô hàng còn tồn"], period: `Hết hạn từ hôm nay đến ${fullDay(addDays(ctx.today, slots.days))}`, notes: ["Chỉ tính lô còn tồn, chưa hết hạn và đang dùng được."] };
    if (!rows.length) return { headline: `Không có lô nào còn tồn sẽ hết hạn trong ${slots.days} ngày tới.`, tone: "good", empty: true, basis, actions: LOT_ACTIONS };
    const units = rows.reduce((sum, row) => sum + row.qty, 0);
    const first = rows[0];
    return {
      headline: `${int(rows.length)} lô (${int(units)} cái) sẽ hết hạn trong ${slots.days} ngày tới; gần nhất là ${first.name}, lô ${first.lot}, còn ${int(daysLeft(ctx.today, first.expires))} ngày.`, tone: daysLeft(ctx.today, first.expires) <= 7 ? "bad" : "warn",
      table: { columns: [{ key: "name", label: "Sản phẩm" }, { key: "lot", label: "Lô" }, { key: "expires", label: "Hết hạn", kind: "date" }, { key: "left", label: "Còn (ngày)", kind: "number" }, { key: "qty", label: "Còn tồn", kind: "number" }],
        rows: rows.slice(0, slots.topN).map((row) => ({ name: row.name, lot: row.lot, expires: row.expires, left: daysLeft(ctx.today, row.expires), qty: row.qty })), total: rows.length, link: { label: "Xem tất cả lô hàng", to: "/inventory/lots" } },
      basis, actions: [...LOT_ACTIONS, { label: "Tạo khuyến mãi cho lô", to: "/promotions" }],
      followUps: [{ label: "Giá trị có nguy cơ hủy?", intent: "lots.value_at_risk", slots: { days: slots.days } }],
    };
  },
};

const expired: Intent = {
  id: "lots.expired", group: "lots", title: "Lô đã hết hạn còn tồn", permissions: LOT_READ, slots: [topNSpec],
  questions: ["Còn lô nào đã hết hạn mà vẫn nằm trong kho không?", "Hàng hết hạn chưa xử lý là gì?", "Lô nào quá hạn rồi?", "Danh sách hàng quá hạn cần hủy"],
  keywords: ["đã hết hạn", "quá hạn", "hết date"],
  async run(ctx, slots) {
    const rows = await lots(ctx.businessId, Prisma.sql`li."expiration_date" < ${ctx.today}::date`);
    const basis = { sources: ["Lô hàng còn tồn"], notes: ["Tồn của lô đã quá hạn không được tính vào hàng có thể bán."] };
    if (!rows.length) return { headline: "Không còn lô quá hạn nào nằm trong kho.", tone: "good", empty: true, basis, actions: LOT_ACTIONS };
    const units = rows.reduce((sum, row) => sum + row.qty, 0);
    return {
      headline: `${int(rows.length)} lô (${int(units)} cái) đã quá hạn nhưng vẫn còn trong kho, cần kiểm tra và xử lý.`, tone: "bad",
      table: { columns: [{ key: "name", label: "Sản phẩm" }, { key: "lot", label: "Lô" }, { key: "expires", label: "Đã hết hạn", kind: "date" }, { key: "qty", label: "Còn tồn", kind: "number" }],
        rows: rows.slice(0, slots.topN).map((row) => ({ name: row.name, lot: row.lot, expires: row.expires, qty: row.qty })), total: rows.length },
      basis, actions: [...LOT_ACTIONS, { label: "Xem phiếu hủy hàng", to: "/app/products" }],
    };
  },
};

const atRiskValue: Intent = {
  id: "lots.value_at_risk", group: "lots", title: "Giá trị hàng sắp hết hạn", permissions: ["inventory.lot.read", "finance.read"], slots: [daysSpec(30, [7, 14, 30, 60])],
  questions: ["Hàng sắp hết hạn trong {days} ngày tới trị giá bao nhiêu?", "Có thể mất bao nhiêu tiền nếu hàng hết hạn không bán kịp?", "Giá trị lô sắp hết hạn là bao nhiêu?"],
  keywords: ["trị giá", "mất bao nhiêu", "thiệt hại", "giá trị hết hạn"],
  async run(ctx, slots) {
    const rows = await lots(ctx.businessId, within(ctx.today, slots.days), ctx.finance);
    const basis = { sources: ["Lô hàng còn tồn", "Giá vốn trong danh mục sản phẩm"], period: `Hết hạn từ hôm nay đến ${fullDay(addDays(ctx.today, slots.days))}`, notes: ["Giá trị tính theo giá vốn, là mức tối đa có thể mất nếu không bán hết trước mốc xử lý và nhà cung cấp không nhận trả."] };
    if (!rows.length) return { headline: `Không có lô nào hết hạn trong ${slots.days} ngày tới.`, tone: "good", empty: true, basis, actions: LOT_ACTIONS };
    const total = rows.reduce((sum, row) => sum + row.qty * row.cost, 0);
    const ranked = [...rows].sort((a, b) => b.qty * b.cost - a.qty * a.cost);
    return {
      headline: `Hàng hết hạn trong ${slots.days} ngày tới trị giá khoảng ${compact(total)} theo giá vốn; lớn nhất là ${ranked[0].name} (${compact(ranked[0].qty * ranked[0].cost)}).`, tone: "warn",
      kpis: [{ label: "Giá trị theo giá vốn", value: compact(total) }, { label: "Số lô", value: int(rows.length) }, { label: "Số lượng", value: int(rows.reduce((sum, row) => sum + row.qty, 0)) }],
      table: { columns: [{ key: "name", label: "Sản phẩm" }, { key: "lot", label: "Lô" }, { key: "expires", label: "Hết hạn", kind: "date" }, { key: "value", label: "Giá trị", kind: "money" }],
        rows: ranked.slice(0, 5).map((row) => ({ name: row.name, lot: row.lot, expires: row.expires, value: row.qty * row.cost })), total: rows.length },
      basis, actions: LOT_ACTIONS,
    };
  },
};

const risk: Intent = {
  id: "lots.sell_through_risk", group: "lots", title: "Lô có nguy cơ không bán hết trước mốc xử lý", permissions: ["analytics.read"], slots: [topNSpec],
  questions: ["Lô nào có nguy cơ không bán hết trước khi hết hạn?", "Hàng nào bán không kịp trước hạn dùng?", "Lô nào cần đẩy bán gấp?"],
  keywords: ["không bán hết", "bán không kịp", "đẩy bán", "nguy cơ hủy"],
  async run(ctx, slots) {
    const { analysis, items } = await findings(ctx.businessId, { group: "expiry" }, slots.topN, ctx.finance);
    const current = items.filter((row) => row.current);
    const basis = insightBasis(analysis, "Phân tích hạn dùng và tốc độ bán");
    const actions = [{ label: "Mở Cảnh báo & ưu tiên", to: "/app/today" }, ...LOT_ACTIONS];
    if (!analysis || !current.length) return { headline: !analysis ? "Chưa có lần phân tích nào, nên chưa thể trả lời." : "Hiện chưa có lô nào có nguy cơ không bán hết trước mốc xử lý.", tone: !analysis ? "warn" : "good", empty: true, basis, actions };
    const row = (item: (typeof current)[number]): Record<string, Cell> => ({ name: item.productName, lot: item.lotNumber, expires: item.expirationDate, atRisk: metric(item, "atRiskQty"), level: SEVERITY_LABEL[item.severity] ?? item.severity });
    return {
      headline: `${int(current.length)} lô có nguy cơ không bán hết trước mốc xử lý (từ mốc đó phải trả nhà cung cấp hoặc cách ly); đáng chú ý nhất là ${current[0].productName}${current[0].lotNumber ? `, lô ${current[0].lotNumber}` : ""}.`, tone: "warn",
      table: { columns: [{ key: "name", label: "Sản phẩm" }, { key: "lot", label: "Lô" }, { key: "expires", label: "Hết hạn", kind: "date" }, { key: "atRisk", label: "Còn tại mốc xử lý", kind: "number" }, { key: "level", label: "Mức độ" }], rows: current.slice(0, slots.topN).map(row), total: current.length },
      basis, actions,
    };
  },
};

export const lotIntents: Intent[] = [expiring, expired, atRiskValue, risk];

import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { addDays } from "../../../ai-insights/snapshot/build-snapshot";
import { replenishmentService } from "../../../ai-forecast/replenishment.service";
import { compact, fullDay, int } from "../format";
import { itemSpec, periodSpec, topNSpec } from "../slots";
import type { Intent } from "../types";
import { startOfDay, variantName } from "./shared";

const MONEY = ["inventory.read", "finance.read"];
const PO_STATUS: Record<string, string> = { DRAFT: "Nháp, chờ duyệt", ORDERED: "Đã đặt mua", PARTIALLY_RECEIVED: "Nhận một phần" };
const URGENCY: Record<string, string> = { CRITICAL: "Rất gấp", HIGH: "Gấp", MEDIUM: "Cần chú ý", LOW: "Thấp" };
const range = (from: string, to: string) => (from === to ? fullDay(from) : `${fullDay(from)} – ${fullDay(to)}`);

const toOrder: Intent = {
  id: "purchasing.to_order", group: "purchasing", title: "Cần nhập gì", permissions: ["analytics.read"], slots: [topNSpec],
  questions: ["Hôm nay cần nhập hàng gì?", "Mã nào cần nhập thêm?", "Gợi ý nhập hàng hiện tại là gì?", "Nên đặt hàng những mặt hàng nào?", "Top {topN} mã cần nhập gấp nhất"],
  keywords: ["cần nhập", "nhập thêm", "đặt hàng", "nhập hàng", "gợi ý nhập"],
  async run(_ctx, slots) {
    const data = await replenishmentService.list(_ctx.businessId, {});
    // Products still short once the stock and the orders on the way are counted, with the quantity still missing.
    const pending = data.items.filter((entry) => (entry.supply ? entry.suggestedQty > 0 : entry.status === "PENDING"));
    const basis = { sources: ["Gợi ý nhập hàng từ phân tích tồn kho và dự báo"], period: data.forecastAsOf ? `Dữ liệu bán đến hết ${fullDay(data.forecastAsOf)}` : undefined, notes: data.forecastReady ? [] : ["Dự báo chưa sẵn sàng nên một số gợi ý có thể chưa đầy đủ."] };
    const actions = [{ label: "Mở Gợi ý nhập hàng", to: "/app/replenishment" }];
    if (!pending.length) return { headline: "Hiện chưa có mã hàng nào cần nhập thêm.", tone: "good", empty: true, basis, actions };
    const amount = data.summary.pendingAmount;
    const lead = pending[0];
    return {
      headline: `${int(pending.length)} mã hàng cần cân nhắc nhập, ước tính ${compact(amount)}; gấp nhất là ${lead.productName} (nên nhập ${int(lead.suggestedQty)} cái${lead.orderByDate ? `, đặt trước ${fullDay(lead.orderByDate)}` : ""}).`,
      tone: pending.some((entry) => entry.urgency === "CRITICAL") ? "bad" : "warn",
      table: { columns: [{ key: "name", label: "Sản phẩm" }, { key: "qty", label: "Nên nhập", kind: "number" }, { key: "supplier", label: "Nhà cung cấp" }, { key: "by", label: "Đặt trước", kind: "date" }, { key: "level", label: "Mức độ" }],
        rows: pending.slice(0, slots.topN).map((entry) => ({ name: entry.productName, qty: entry.suggestedQty, supplier: entry.supplierName, by: entry.orderByDate, level: URGENCY[entry.urgency] ?? entry.urgency })), total: pending.length, link: { label: "Xem và tạo đơn nhập", to: "/app/replenishment" } },
      basis, actions,
    };
  },
};

const suggestion: Intent = {
  id: "purchasing.item_suggestion", group: "purchasing", title: "Gợi ý nhập của một mã hàng", permissions: ["analytics.read"], slots: [itemSpec],
  questions: ["{item} có cần nhập thêm không?", "Nên nhập bao nhiêu {item}?", "Gợi ý nhập hàng cho {item}", "{item} nên đặt hàng khi nào?"],
  keywords: ["nên nhập", "bao nhiêu", "đặt khi nào"],
  async run(ctx, slots) {
    const target = await variantName(ctx.businessId, slots.item!);
    const data = await replenishmentService.list(ctx.businessId, {});
    const entry = data.items.find((row) => row.variantId === target.id);
    const basis = { sources: ["Gợi ý nhập hàng từ phân tích tồn kho và dự báo"], notes: ["Số lượng gợi ý = nhu cầu trong thời gian đặt và chờ hàng + tồn an toàn − (tồn bán được + hàng đang về). Tồn và đơn đang về được đọc tại thời điểm hỏi."] };
    const actions = [{ label: "Xem căn cứ gợi ý", to: `/app/replenishment?variant=${target.id}` }];
    if (!entry) return { headline: `${target.label} hiện chưa có gợi ý nhập: tồn và hàng đang về được đánh giá là đủ cho thời gian tới.`, tone: "good", empty: true, basis, actions };
    const supply = entry.supply;
    if (supply?.state === "COVERED") {
      const reason = supply.onOrder > 0 ? `hàng đang về ${int(supply.onOrder)} cái đã đủ cho thời gian tới` : "tồn kho đủ cho thời gian tới";
      return { headline: `${target.label} hiện không cần nhập thêm: ${reason}.`, tone: "good", empty: true, basis, actions };
    }
    if (supply && entry.suggestedQty === 0) {
      const timing = supply.state === "ORDER_LATE" ? "nhưng về sau ngày dự kiến hết hàng" : "nhưng về sát ngày dự kiến hết hàng";
      return { headline: `${target.label} đã có ${int(supply.onOrder)} cái đang về, ${timing}. Hãy xác nhận ngày giao với nhà cung cấp.`, tone: "warn", basis, actions };
    }
    const ordered = supply ? false : entry.status === "ORDERED";
    const partly = supply && supply.onOrder > 0 ? ` (đã đặt ${int(supply.onOrder)} cái, đây là phần còn thiếu)` : "";
    return {
      headline: ordered ? `${target.label} đã có đơn nhập${entry.poCode ? ` ${entry.poCode}` : ""}.` : `Nên cân nhắc nhập ${int(entry.suggestedQty)} cái ${target.label}${partly}${entry.supplierName ? ` từ ${entry.supplierName}` : ""}${entry.orderByDate ? `, đặt trước ${fullDay(entry.orderByDate)}` : ""}.`,
      tone: ordered ? "info" : entry.urgency === "CRITICAL" ? "bad" : "warn",
      kpis: [{ label: "Nên nhập", value: `${int(entry.suggestedQty)} cái` }, { label: "Ước tính chi phí", value: compact(entry.amount) }, { label: "Mức độ", value: URGENCY[entry.urgency] ?? entry.urgency }, { label: "Có thể hết hàng", value: entry.stockoutDate ? fullDay(entry.stockoutDate) : "Chưa xác định" }],
      basis, actions,
    };
  },
};

interface PoRow { id: string; code: string; supplier: string; status: string; expected: string | null; remaining: number; amount: number }

async function orders(businessId: string, statuses: string[], today: string, lateOnly: boolean): Promise<PoRow[]> {
  const rows = await prisma.$queryRaw<PoRow[]>`
    SELECT po."id", po."po_code" AS "code", s."name" AS "supplier", po."status", (po."expected_delivery_date")::text AS "expected",
           COALESCE(SUM(poi."ordered_qty" - poi."received_qty"), 0)::int AS "remaining",
           COALESCE(SUM((poi."ordered_qty" - poi."received_qty") * poi."unit_price"), 0)::float8 AS "amount"
    FROM "purchase_orders" po JOIN "suppliers" s ON s."id" = po."supplier_id"
    LEFT JOIN "purchase_order_items" poi ON poi."po_id" = po."id"
    WHERE po."business_id" = ${businessId}::uuid AND po."status" = ANY(${statuses})
    GROUP BY po."id", s."name" ORDER BY po."expected_delivery_date" NULLS LAST, po."po_code"`;
  return lateOnly ? rows.filter((row) => row.expected !== null && row.expected < today && row.remaining > 0) : rows;
}

const poColumns = [{ key: "code", label: "Đơn" }, { key: "supplier", label: "Nhà cung cấp" }, { key: "status", label: "Trạng thái" }, { key: "expected", label: "Dự kiến về", kind: "date" as const }, { key: "remaining", label: "Còn chờ", kind: "number" as const }, { key: "amount", label: "Giá trị còn chờ", kind: "money" as const }];
const poRow = (row: PoRow) => ({ code: row.code, supplier: row.supplier, status: PO_STATUS[row.status] ?? row.status, expected: row.expected, remaining: row.remaining, amount: row.amount });
const PO_BASIS = { sources: ["Đơn đặt mua"], notes: ["Giá trị còn chờ = số lượng chưa nhận × đơn giá đặt."] };
const PO_ACTIONS = [{ label: "Xem đơn đặt mua", to: "/purchases" }];

const inTransit: Intent = {
  id: "purchasing.in_transit", group: "purchasing", title: "Đơn nhập đang về", permissions: MONEY, slots: [topNSpec],
  questions: ["Đang có đơn nhập nào chưa về?", "Hàng nào đang trên đường về?", "Những đơn đặt mua nào chưa nhận đủ?", "Khi nào hàng về?"],
  keywords: ["đang về", "chưa về", "chờ hàng", "đơn đặt mua", "trên đường"],
  async run(ctx, slots) {
    const rows = await orders(ctx.businessId, ["ORDERED", "PARTIALLY_RECEIVED"], ctx.today, false);
    if (!rows.length) return { headline: "Hiện không có đơn nhập nào đang chờ hàng về.", tone: "info", empty: true, basis: PO_BASIS, actions: PO_ACTIONS };
    const late = rows.filter((row) => row.expected !== null && row.expected < ctx.today).length;
    return {
      headline: `${int(rows.length)} đơn nhập đang chờ hàng, trị giá còn chờ ${compact(rows.reduce((sum, row) => sum + row.amount, 0))}${late ? `; ${int(late)} đơn đã quá ngày dự kiến` : ""}.`, tone: late ? "warn" : "info",
      table: { columns: poColumns, rows: rows.slice(0, slots.topN).map(poRow), total: rows.length, link: { label: "Xem tất cả đơn", to: "/purchases" } }, basis: PO_BASIS, actions: PO_ACTIONS,
    };
  },
};

const late: Intent = {
  id: "purchasing.late", group: "purchasing", title: "Đơn nhập trễ hẹn", permissions: MONEY, slots: [topNSpec],
  questions: ["Đơn nhập nào đang trễ hẹn?", "Nhà cung cấp nào giao hàng chậm?", "Hàng nào quá ngày dự kiến mà chưa về?"],
  keywords: ["trễ", "chậm", "quá hạn giao", "quá ngày"],
  async run(ctx, slots) {
    const rows = await orders(ctx.businessId, ["ORDERED", "PARTIALLY_RECEIVED"], ctx.today, true);
    if (!rows.length) return { headline: "Không có đơn nhập nào trễ hẹn.", tone: "good", empty: true, basis: PO_BASIS, actions: PO_ACTIONS };
    return {
      headline: `${int(rows.length)} đơn nhập đã quá ngày dự kiến mà chưa nhận đủ; trễ nhất là ${rows[0].code} của ${rows[0].supplier} (dự kiến ${fullDay(rows[0].expected!)}).`, tone: "bad",
      table: { columns: poColumns, rows: rows.slice(0, slots.topN).map(poRow), total: rows.length }, basis: PO_BASIS, actions: PO_ACTIONS,
    };
  },
};

const drafts: Intent = {
  id: "purchasing.drafts", group: "purchasing", title: "Đơn nhập nháp chờ duyệt", permissions: MONEY, slots: [topNSpec],
  questions: ["Có đơn nhập nháp nào chờ xác nhận không?", "Đơn đặt mua nào chưa duyệt?", "Danh sách đơn nháp"],
  keywords: ["nháp", "chờ duyệt", "chưa duyệt", "chưa xác nhận"],
  async run(ctx, slots) {
    const rows = await orders(ctx.businessId, ["DRAFT"], ctx.today, false);
    if (!rows.length) return { headline: "Không có đơn nhập nháp nào chờ xác nhận.", tone: "good", empty: true, basis: PO_BASIS, actions: PO_ACTIONS };
    return {
      headline: `${int(rows.length)} đơn nhập nháp đang chờ xác nhận, tổng ${compact(rows.reduce((sum, row) => sum + row.amount, 0))}. Hàng của đơn nháp chưa được tính là đang về.`, tone: "warn",
      table: { columns: poColumns, rows: rows.slice(0, slots.topN).map(poRow), total: rows.length }, basis: PO_BASIS, actions: PO_ACTIONS,
    };
  },
};

const spend: Intent = {
  id: "purchasing.spend", group: "purchasing", title: "Chi tiêu nhập hàng", permissions: MONEY, slots: [periodSpec("Kỳ", "this_month"), topNSpec],
  questions: ["{period} đã chi bao nhiêu để nhập hàng?", "Tổng tiền nhập hàng {period}", "Nhập hàng từ nhà cung cấp nào nhiều nhất {period}?", "Đã nhập hàng bao nhiêu {period}?"],
  keywords: ["chi", "tiền nhập", "nhập hàng", "chi phí nhập"],
  async run(ctx, slots) {
    const period = slots.period!;
    const rows = await prisma.$queryRaw<Array<{ supplier: string; receipts: number; total: number; paid: number }>>`
      SELECT s."name" AS "supplier", COUNT(*)::int AS "receipts", SUM(r."total_amount")::float8 AS "total", SUM(r."paid_amount")::float8 AS "paid"
      FROM "purchase_receipts" r JOIN "suppliers" s ON s."id" = r."supplier_id"
      WHERE r."business_id" = ${ctx.businessId}::uuid AND r."status" = 'RECEIVED'
        AND r."received_at" >= ${startOfDay(period.from)} AND r."received_at" < ${startOfDay(addDays(period.to, 1))}
      GROUP BY s."name" ORDER BY SUM(r."total_amount") DESC`;
    const basis = { sources: ["Phiếu nhập kho đã nhận"], period: `${period.label} (${range(period.from, period.to)})`, notes: ["Tính theo ngày nhận hàng, chưa trừ hàng trả nhà cung cấp."] };
    const actions = [{ label: "Xem phiếu nhập", to: "/purchases" }];
    if (!rows.length) return { headline: `Chưa có phiếu nhập nào ${period.label}.`, tone: "info", empty: true, basis, actions };
    const total = rows.reduce((sum, row) => sum + row.total, 0);
    const paid = rows.reduce((sum, row) => sum + row.paid, 0);
    return {
      headline: `${period.label.charAt(0).toUpperCase()}${period.label.slice(1)} đã nhập hàng trị giá ${compact(total)} từ ${int(rows.length)} nhà cung cấp; nhiều nhất là ${rows[0].supplier} (${compact(rows[0].total)}).`, tone: "info",
      kpis: [{ label: "Tổng giá trị nhập", value: compact(total) }, { label: "Đã thanh toán", value: compact(paid) }, { label: "Còn nợ", value: compact(total - paid), tone: total - paid > 0 ? "warn" : undefined }],
      table: { columns: [{ key: "supplier", label: "Nhà cung cấp" }, { key: "receipts", label: "Số phiếu", kind: "number" }, { key: "total", label: "Giá trị", kind: "money" }, { key: "paid", label: "Đã trả", kind: "money" }],
        rows: rows.slice(0, slots.topN), total: rows.length },
      basis, actions,
    };
  },
};

const debt: Intent = {
  id: "purchasing.supplier_debt", group: "purchasing", title: "Công nợ nhà cung cấp", permissions: MONEY, slots: [topNSpec],
  questions: ["Đang nợ nhà cung cấp nào bao nhiêu?", "Tổng công nợ nhà cung cấp là bao nhiêu?", "Nhà cung cấp nào mình nợ nhiều nhất?", "Còn phải trả tiền cho ai?"],
  keywords: ["công nợ", "nợ", "phải trả", "trả tiền"],
  async run(ctx, slots) {
    const rows = await prisma.supplier.findMany({ where: { businessId: ctx.businessId, debtAmount: { gt: 0 } }, select: { name: true, phone: true, debtAmount: true }, orderBy: { debtAmount: "desc" } });
    const basis = { sources: ["Công nợ ghi nhận ở từng nhà cung cấp"], notes: ["Công nợ = tiền hàng đã nhập − đã thanh toán − hàng trả nhà cung cấp, được hệ thống cập nhật mỗi lần nhập hoặc thanh toán."] };
    const actions = [{ label: "Xem nhà cung cấp", to: "/purchases/suppliers" }];
    if (!rows.length) return { headline: "Hiện không có khoản nợ nhà cung cấp nào.", tone: "good", empty: true, basis, actions };
    const total = rows.reduce((sum, row) => sum + Number(row.debtAmount), 0);
    return {
      headline: `Đang nợ ${int(rows.length)} nhà cung cấp, tổng ${compact(total)}; nhiều nhất là ${rows[0].name} (${compact(Number(rows[0].debtAmount))}).`, tone: "warn",
      kpis: [{ label: "Tổng công nợ", value: compact(total) }, { label: "Số nhà cung cấp còn nợ", value: int(rows.length) }],
      table: { columns: [{ key: "name", label: "Nhà cung cấp" }, { key: "phone", label: "Điện thoại" }, { key: "debt", label: "Còn nợ", kind: "money" }], rows: rows.slice(0, slots.topN).map((row) => ({ name: row.name, phone: row.phone, debt: Number(row.debtAmount) })), total: rows.length },
      basis, actions,
    };
  },
};

const unpaid: Intent = {
  id: "purchasing.unpaid_receipts", group: "purchasing", title: "Phiếu nhập chưa thanh toán đủ", permissions: MONEY, slots: [topNSpec],
  questions: ["Phiếu nhập nào chưa thanh toán đủ?", "Còn phiếu nhập nào đang nợ?", "Danh sách phiếu nhập còn nợ"],
  keywords: ["phiếu nhập", "chưa thanh toán", "còn nợ", "chưa trả"],
  async run(ctx, slots) {
    const rows = await prisma.$queryRaw<Array<{ code: string; supplier: string; at: string; total: number; debt: number }>>`
      SELECT r."receipt_code" AS "code", s."name" AS "supplier", (r."received_at")::date::text AS "at", r."total_amount"::float8 AS "total", r."debt_amount"::float8 AS "debt"
      FROM "purchase_receipts" r JOIN "suppliers" s ON s."id" = r."supplier_id"
      WHERE r."business_id" = ${ctx.businessId}::uuid AND r."status" = 'RECEIVED' AND COALESCE(r."debt_amount", 0) > 0
      ORDER BY r."debt_amount" DESC, r."received_at"`;
    const basis = { sources: ["Phiếu nhập kho đã nhận"], notes: ["Còn nợ = tổng tiền phiếu − số đã thanh toán."] };
    const actions = [{ label: "Xem phiếu nhập", to: "/purchases" }];
    if (!rows.length) return { headline: "Tất cả phiếu nhập đã được thanh toán đủ.", tone: "good", empty: true, basis, actions };
    return {
      headline: `${int(rows.length)} phiếu nhập còn nợ, tổng ${compact(rows.reduce((sum, row) => sum + row.debt, 0))}; lớn nhất là ${rows[0].code} của ${rows[0].supplier} (${compact(rows[0].debt)}).`, tone: "warn",
      table: { columns: [{ key: "code", label: "Phiếu" }, { key: "supplier", label: "Nhà cung cấp" }, { key: "at", label: "Ngày nhận", kind: "date" }, { key: "total", label: "Tổng tiền", kind: "money" }, { key: "debt", label: "Còn nợ", kind: "money" }], rows: rows.slice(0, slots.topN), total: rows.length },
      basis, actions,
    };
  },
};

export const purchasingIntents: Intent[] = [toOrder, suggestion, inTransit, late, drafts, spend, debt, unpaid];

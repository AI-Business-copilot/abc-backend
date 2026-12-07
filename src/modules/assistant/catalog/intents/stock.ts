import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { replenishmentService } from "../../../ai-forecast/replenishment.service";
import { compact, fullDay, int, percent } from "../format";
import { LIST_ROWS, rankSpec } from "../slots";
import type { Cell, Intent } from "../types";
import { soldByVariant, stockRows } from "./shared";

const shopDay = (value: Date) => new Date(value.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
const SCOPE: Record<string, string> = { FULL_STORE: "toàn cửa hàng", CATEGORY: "theo danh mục", SHELF: "theo kệ", MANUAL: "chọn mã" };

const toOrder: Intent = {
  id: "stock.to_order", group: "stock", title: "Cần nhập gì", permissions: ["analytics.read"], slots: [],
  hint: "Hàng sắp hết hoặc đã hết cần nhập thêm: nhập bao nhiêu, từ nhà cung cấp nào, đặt trước ngày nào.",
  questions: [
    "Cần nhập hàng gì?", "Mã nào sắp hết hàng?", "Hàng nào đang hết hàng?", "Nên đặt hàng những mặt hàng nào?",
    "Mã nào cần nhập gấp nhất?", "Có mặt hàng nào sắp hết không?", "Gợi ý nhập hàng hiện tại là gì?", "Hàng gì sắp hết?",
  ],
  keywords: ["cần nhập", "nhập thêm", "đặt hàng", "nhập hàng", "gợi ý nhập", "sắp hết", "hết hàng", "thiếu hàng", "nhập gấp"],
  async run(ctx, slots) {
    const data = await replenishmentService.list(ctx.businessId, {});
    // Products still short once the stock and the orders on the way are counted, with the quantity still missing.
    const pending = data.items.filter((entry) => (entry.supply ? entry.suggestedQty > 0 : entry.status === "PENDING"));
    const basis = {
      sources: ["Gợi ý nhập hàng từ phân tích tồn kho và dự báo"], period: data.forecastAsOf ? `Dữ liệu bán đến hết ${fullDay(data.forecastAsOf)}` : undefined,
      notes: ["Số nên nhập đã trừ tồn có thể bán và hàng đang về.", ...(data.forecastReady ? [] : ["Dự báo chưa sẵn sàng nên một số gợi ý có thể chưa đầy đủ."])],
    };
    const actions = [{ label: "Mở gợi ý nhập hàng", to: "/app/replenishment" }];
    if (!pending.length) return { headline: "Hiện chưa có mã hàng nào cần nhập thêm.", tone: "good", empty: true, basis, actions };
    const lead = pending[0];
    const critical = pending.filter((entry) => entry.urgency === "CRITICAL").length;
    const money = ctx.permissions.includes("finance.read");
    return {
      headline: `${int(pending.length)} mã hàng cần nhập${critical ? `, ${int(critical)} mã rất gấp` : ""}${money ? `, ước tính ${compact(data.summary.pendingAmount)}` : ""}; gấp nhất là ${lead.productName} (nên nhập ${int(lead.suggestedQty)}${lead.orderByDate ? `, đặt trước ${fullDay(lead.orderByDate)}` : ""}).`,
      tone: critical ? "bad" : "warn",
      table: {
        columns: [{ key: "name", label: "Sản phẩm" }, { key: "qty", label: "Nên nhập", kind: "number" }, { key: "out", label: "Có thể hết", kind: "date" }, { key: "by", label: "Đặt trước", kind: "date" }, { key: "supplier", label: "Nhà cung cấp" }],
        rows: pending.slice(0, LIST_ROWS).map((entry) => ({ name: entry.productName, qty: entry.suggestedQty, out: entry.stockoutDate, by: entry.orderByDate, supplier: entry.supplierName ?? "Chưa có" })),
        total: pending.length, link: { label: "Xem và tạo đơn nhập", to: "/app/replenishment" },
      },
      basis, actions,
      followUps: [{ label: "Đơn nhập nào đang chờ?", intent: "stock.pending_orders", slots: {} }],
    };
  },
};

/** Days a stock lasts at the pace of the last 28 days; null when nothing sold. */
const coverOf = (qty: number, sold28: number) => (sold28 > 0 ? Math.round(qty / (sold28 / 28)) : null);
const SLOW_DAYS = 60;

const tiedCapital: Intent = {
  id: "stock.tied_capital", group: "stock", title: "Hàng giữ vốn, bán chậm", permissions: ["inventory.read", "finance.read"], slots: [rankSpec("mã hàng")],
  hint: "Giá trị tồn kho và hàng tồn nhiều hoặc bán chậm đang giữ vốn, nên ngừng nhập hoặc đẩy bán.",
  questions: [
    "Hàng nào đang giữ vốn, bán chậm?", "Kho đang giữ bao nhiêu tiền hàng?", "Giá trị tồn kho hiện tại là bao nhiêu?", "Mã nào đang tồn quá nhiều?",
    "Hàng nào bán chậm, nằm kho lâu?", "Sản phẩm nào nên ngừng nhập thêm?", "Hàng nào lâu rồi không bán được?",
  ],
  keywords: ["giữ vốn", "vốn", "giá trị tồn", "tồn kho", "tồn nhiều", "tồn quá", "bán chậm", "ế", "nằm kho", "ngừng nhập", "không bán được"],
  async run(ctx, slots) {
    const [rows, sold] = await Promise.all([stockRows(ctx.businessId, ctx.today), soldByVariant(ctx.businessId, ctx.today)]);
    const held = rows.filter((row) => row.qty > 0 && row.cost > 0).map((row) => {
      const units = sold.get(row.id) ?? 0;
      return { ...row, value: row.qty * row.cost, units, cover: coverOf(row.qty, units) };
    });
    const total = held.reduce((sum, row) => sum + row.value, 0);
    const slow = held.filter((row) => row.cover === null || row.cover > SLOW_DAYS).sort((a, b) => b.value - a.value);
    const slowValue = slow.reduce((sum, row) => sum + row.value, 0);
    const basis = {
      sources: ["Tồn kho hiện tại", "Giá vốn trong danh mục sản phẩm", "Đơn hàng hoàn tất 28 ngày qua"],
      notes: [`Bán chậm: không bán được trong 28 ngày qua, hoặc tồn đủ bán hơn ${SLOW_DAYS} ngày theo tốc độ đó.`, "Giá trị = số lượng có thể bán × giá vốn hiện tại; không gồm hàng hỏng hoặc hết hạn."],
    };
    const actions = [{ label: "Mở Cảnh báo & ưu tiên", to: "/app/today" }, { label: "Tạo khuyến mãi", to: "/promotions" }];
    if (!held.length) return { headline: "Kho hiện không có hàng có thể bán.", tone: "info", empty: true, basis, actions: [{ label: "Xem tồn kho", to: "/inventory" }] };
    const kpis = [
      { label: "Giá trị tồn kho", value: compact(total), sub: `${int(held.length)} mã còn hàng` },
      { label: "Vốn ở hàng bán chậm", value: compact(slowValue), sub: total > 0 ? `${percent((slowValue * 100) / total)} giá trị kho` : undefined, tone: slowValue > total * 0.3 ? "warn" as const : undefined },
      { label: "Số mã bán chậm", value: int(slow.length) },
    ];
    if (!slow.length) return { headline: `Kho đang giữ ${compact(total)} vốn; chưa có mã nào bán chậm (mọi mã đều bán hết trong vòng ${SLOW_DAYS} ngày).`, tone: "good", kpis, basis, actions: [{ label: "Xem tồn kho", to: "/inventory" }] };
    return {
      headline: `Kho đang giữ ${compact(total)} vốn; ${compact(slowValue)} (${percent(total > 0 ? (slowValue * 100) / total : 0)}) nằm ở ${int(slow.length)} mã bán chậm, nhiều nhất là ${slow[0].name} (${compact(slow[0].value)}).`,
      tone: slowValue > total * 0.3 ? "warn" : "info",
      kpis,
      table: {
        columns: [{ key: "name", label: "Sản phẩm" }, { key: "sku", label: "Mã" }, { key: "value", label: "Vốn đang giữ", kind: "money" }, { key: "sold", label: "Bán 28 ngày", kind: "number" }, { key: "cover", label: "Đủ bán" }],
        rows: slow.slice(0, slots.topN).map((row) => ({ name: row.name, sku: row.sku, value: row.value, sold: row.units, cover: row.cover === null ? "Không bán được" : `${int(row.cover)} ngày` })),
        total: slow.length,
      },
      basis, actions,
    };
  },
};

export interface PendingOrder { id: string; code: string; supplier: string; status: string; expected: string | null; remaining: number; amount: number; state: "LATE" | "DRAFT" | "ON_THE_WAY" }

/** Purchase orders still open: drafts waiting for approval and orders not fully received, late ones first. */
export async function pendingOrders(businessId: string, today: string): Promise<PendingOrder[]> {
  const rows = await prisma.$queryRaw<Array<Omit<PendingOrder, "state">>>`
    SELECT po."id", po."po_code" AS "code", s."name" AS "supplier", po."status", (po."expected_delivery_date")::text AS "expected",
           COALESCE(SUM(poi."ordered_qty" - poi."received_qty"), 0)::int AS "remaining",
           COALESCE(SUM((poi."ordered_qty" - poi."received_qty") * poi."unit_price"), 0)::float8 AS "amount"
    FROM "purchase_orders" po JOIN "suppliers" s ON s."id" = po."supplier_id"
    LEFT JOIN "purchase_order_items" poi ON poi."po_id" = po."id"
    WHERE po."business_id" = ${businessId}::uuid AND po."status" IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED')
    GROUP BY po."id", s."name" ORDER BY po."expected_delivery_date" NULLS LAST, po."po_code"`;
  const rank = { LATE: 0, DRAFT: 1, ON_THE_WAY: 2 } as const;
  return rows
    .map((row): PendingOrder => ({
      ...row, remaining: Number(row.remaining), amount: Number(row.amount),
      state: row.status === "DRAFT" ? "DRAFT" : row.expected !== null && row.expected < today && Number(row.remaining) > 0 ? "LATE" : "ON_THE_WAY",
    }))
    .sort((a, b) => rank[a.state] - rank[b.state]);
}

const STATE: Record<PendingOrder["state"], string> = { LATE: "Trễ hẹn", DRAFT: "Nháp, chờ duyệt", ON_THE_WAY: "Đang về" };

const pending: Intent = {
  id: "stock.pending_orders", group: "stock", title: "Đơn nhập đang chờ", permissions: ["inventory.read", "finance.read"], slots: [],
  hint: "Đơn đặt mua chưa xong: đơn trễ hẹn, đơn nháp chờ duyệt, đơn đang về và khi nào về.",
  questions: [
    "Đơn nhập nào đang chờ?", "Hàng đặt đã về chưa?", "Đơn nhập nào đang trễ hẹn?", "Có đơn nhập nháp nào chờ duyệt không?",
    "Nhà cung cấp nào giao hàng chậm?", "Khi nào hàng về?", "Những đơn đặt mua nào chưa nhận đủ?",
  ],
  keywords: ["đang về", "chưa về", "chờ hàng", "đơn đặt mua", "trễ hẹn", "giao chậm", "nháp", "chờ duyệt", "đơn nhập"],
  async run(ctx, slots) {
    const rows = await pendingOrders(ctx.businessId, ctx.today);
    const basis = { sources: ["Đơn đặt mua"], notes: ["Giá trị còn chờ = số lượng chưa nhận × đơn giá đặt. Hàng của đơn nháp chưa được tính là đang về."] };
    const actions = [{ label: "Xem đơn đặt mua", to: "/purchases" }];
    if (!rows.length) return { headline: "Không có đơn nhập nào đang chờ: không có đơn nháp, đơn đang về hay trễ hẹn.", tone: "good", empty: true, basis, actions };
    const count = (state: PendingOrder["state"]) => rows.filter((row) => row.state === state);
    const [late, drafts, coming] = [count("LATE"), count("DRAFT"), count("ON_THE_WAY")];
    const sum = (list: PendingOrder[]) => compact(list.reduce((total, row) => total + row.amount, 0));
    const parts = [late.length ? `${int(late.length)} đơn trễ hẹn` : "", drafts.length ? `${int(drafts.length)} đơn nháp chờ duyệt` : "", coming.length ? `${int(coming.length)} đơn đang về` : ""].filter(Boolean);
    return {
      headline: `${parts.join(", ")}.${late.length ? ` Trễ nhất là ${late[0].code} của ${late[0].supplier} (dự kiến ${fullDay(late[0].expected!)}).` : ""}`,
      tone: late.length ? "bad" : drafts.length ? "warn" : "info",
      kpis: [
        { label: "Trễ hẹn", value: int(late.length), sub: late.length ? `Còn chờ ${sum(late)}` : undefined, tone: late.length ? "bad" : undefined },
        { label: "Nháp chờ duyệt", value: int(drafts.length), sub: drafts.length ? sum(drafts) : undefined, tone: drafts.length ? "warn" : undefined },
        { label: "Đang về", value: int(coming.length), sub: coming.length ? `Còn chờ ${sum(coming)}` : undefined },
      ],
      table: {
        columns: [{ key: "code", label: "Đơn" }, { key: "supplier", label: "Nhà cung cấp" }, { key: "state", label: "Tình trạng" }, { key: "expected", label: "Dự kiến về", kind: "date" }, { key: "amount", label: "Giá trị còn chờ", kind: "money" }],
        rows: rows.slice(0, LIST_ROWS).map((row) => ({ code: row.code, supplier: row.supplier, state: STATE[row.state], expected: row.expected, amount: row.amount })),
        total: rows.length, link: { label: "Xem tất cả đơn", to: "/purchases" },
      },
      basis, actions,
    };
  },
};

const auditDiff: Intent = {
  id: "stock.audit_diff", group: "stock", title: "Kiểm kê lệch bao nhiêu", permissions: ["inventory.read"], slots: [],
  hint: "Kết quả lần kiểm kê gần nhất: thiếu hay thừa bao nhiêu so với sổ sách, mã nào lệch nhiều nhất, hàng hỏng đếm được.",
  questions: [
    "Lần kiểm kê gần nhất lệch bao nhiêu?", "Kiểm kê có thiếu hàng không?", "Kiểm kho lệch bao nhiêu so với sổ sách?", "Mã nào bị thiếu khi kiểm kê?",
    "Kiểm kê mất bao nhiêu hàng?", "Kết quả kiểm kho thế nào?", "Có bị thất thoát hàng không?", "Có bị mất hàng không?",
  ],
  keywords: ["kiểm kê", "kiểm kho", "lệch", "thất thoát", "thiếu hàng khi kiểm", "sổ sách", "đếm hàng", "mất hàng", "mất cắp"],
  async run(ctx, slots) {
    const money = ctx.permissions.includes("finance.read");
    const actions = [{ label: "Xem kiểm kê", to: "/inventory/audit" }];
    const basis = { sources: ["Phiếu kiểm kê đã hoàn tất", "Điều chỉnh tồn kho sau kiểm kê"], notes: ["Lệch = số đếm được − số trên sổ lúc bắt đầu đếm; đã được điều chỉnh vào tồn kho khi duyệt."] as string[] };
    const audit = await prisma.stockAudit.findFirst({
      where: { businessId: ctx.businessId, status: "DONE" }, orderBy: { completedAt: "desc" },
      select: { id: true, auditCode: true, completedAt: true, scopeType: true, category: { select: { name: true } } },
    });
    if (!audit) return { headline: "Chưa có lần kiểm kê nào hoàn tất.", tone: "info", empty: true, basis, actions: [{ label: "Tạo phiếu kiểm kê", to: "/inventory/audit/create" }] };
    const rows = await prisma.$queryRaw<Array<{ name: string; sku: string; diff: number; value: number; damaged: number }>>`
      SELECT pt."name", pv."sku", COALESCE(l."diff", 0)::int AS "diff", COALESCE(l."value", 0)::float8 AS "value", COALESCE(i."damaged", 0)::int AS "damaged"
      FROM (SELECT "variant_id", SUM("counted_damaged_qty") AS "damaged" FROM "stock_audit_items" WHERE "audit_id" = ${audit.id}::uuid GROUP BY "variant_id") i
      FULL JOIN (
        SELECT "variant_id", SUM("quantity_changed") AS "diff", SUM("quantity_changed" * "unit_cost") AS "value"
        FROM "inventory_ledger" WHERE "business_id" = ${ctx.businessId}::uuid AND "reference_doc_type" = 'STOCK_AUDIT' AND "reference_doc_id" = ${audit.id}::uuid
        GROUP BY "variant_id"
      ) l ON l."variant_id" = i."variant_id"
      JOIN "product_variants" pv ON pv."id" = COALESCE(l."variant_id", i."variant_id") AND pv."business_id" = ${ctx.businessId}::uuid
      JOIN "product_templates" pt ON pt."id" = pv."template_id"`;
    const counted = rows.length;
    const short = rows.filter((row) => row.diff < 0);
    const over = rows.filter((row) => row.diff > 0);
    const damaged = rows.reduce((sum, row) => sum + row.damaged, 0);
    const shortQty = -short.reduce((sum, row) => sum + row.diff, 0);
    const overQty = over.reduce((sum, row) => sum + row.diff, 0);
    const shortValue = -short.reduce((sum, row) => sum + row.value, 0);
    const overValue = over.reduce((sum, row) => sum + row.value, 0);
    const when = audit.completedAt ? shopDay(audit.completedAt) : null;
    const scope = audit.category?.name ? `danh mục ${audit.category.name}` : SCOPE[audit.scopeType] ?? "";
    const intro = `Lần kiểm kê gần nhất (${audit.auditCode}${when ? `, ${fullDay(when)}` : ""}${scope ? `, ${scope}` : ""}) đếm ${int(counted)} mã`;
    const damagedText = damaged ? `; đếm được ${int(damaged)} sản phẩm hỏng` : "";
    basis.notes.push(...(money ? ["Giá trị tính theo giá vốn lúc điều chỉnh."] : []));
    if (!short.length && !over.length) {
      return { headline: `${intro}, khớp sổ sách, không lệch${damagedText}.`, tone: damaged ? "warn" : "good", empty: !damaged, basis, actions };
    }
    const shortText = short.length ? `thiếu ${int(shortQty)} sản phẩm ở ${int(short.length)} mã${money ? ` (${compact(shortValue)})` : ""}` : "không thiếu";
    const overText = over.length ? `thừa ${int(overQty)} sản phẩm ở ${int(over.length)} mã${money ? ` (${compact(overValue)})` : ""}` : "không thừa";
    const worst = [...rows].filter((row) => row.diff !== 0).sort((a, b) => a.diff - b.diff || Math.abs(b.value) - Math.abs(a.value));
    const tableRows: Array<Record<string, Cell>> = worst.slice(0, LIST_ROWS).map((row) => ({ name: row.name, sku: row.sku, diff: row.diff, ...(money ? { value: row.value } : {}), damaged: row.damaged }));
    return {
      headline: `${intro}: ${shortText}, ${overText}${damagedText}.${short.length > 1 ? ` Thiếu nhiều nhất là ${short.sort((a, b) => a.diff - b.diff)[0].name}.` : short.length ? ` Mã thiếu: ${short[0].name}.` : ""}`,
      tone: short.length ? "warn" : "info",
      kpis: [
        { label: "Thiếu so với sổ", value: `${int(shortQty)} sản phẩm`, sub: money ? `Trị giá ${compact(shortValue)}` : `${int(short.length)} mã`, tone: short.length ? "warn" : undefined },
        { label: "Thừa so với sổ", value: `${int(overQty)} sản phẩm`, sub: money ? `Trị giá ${compact(overValue)}` : `${int(over.length)} mã` },
        { label: "Hàng hỏng đếm được", value: `${int(damaged)} sản phẩm`, sub: `Trong ${int(counted)} mã đã đếm`, tone: damaged ? "warn" : undefined },
      ],
      table: {
        columns: [
          { key: "name", label: "Sản phẩm" }, { key: "sku", label: "Mã" }, { key: "diff", label: "Lệch", kind: "number" },
          ...(money ? [{ key: "value", label: "Giá trị lệch", kind: "money" as const }] : []), { key: "damaged", label: "Hỏng", kind: "number" },
        ],
        rows: tableRows, total: worst.length, link: { label: "Xem phiếu kiểm kê", to: `/inventory/audit/${audit.id}` },
      },
      basis, actions: [{ label: "Xem phiếu kiểm kê", to: `/inventory/audit/${audit.id}` }],
    };
  },
};

export const stockIntents: Intent[] = [toOrder, tiedCapital, pending, auditDiff];

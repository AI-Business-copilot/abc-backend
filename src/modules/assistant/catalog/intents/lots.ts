import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { LotService, type LotAttentionItem } from "../../../inventory/services/lot.service";
import { LotStatusService } from "../../../inventory/services/lot-status.service";
import { cap, compact, fullDay, int } from "../format";
import { stockLoss } from "../profit-factors";
import { LIST_ROWS, periodSpec } from "../slots";
import type { Cell, Ctx, Intent } from "../types";
import { loadSales } from "./sales";
import { findings, insightBasis, metric } from "./shared";

const lotService = new LotService(new LotStatusService());
const iso = (value: Date | string) => (typeof value === "string" ? value : value.toISOString()).slice(0, 10);

/** One lot that needs the owner now, with what to do about it in a few words. */
export interface LotTask {
  lotItemId: string; productName: string; sku: string; lotNumber: string; expires: string; quantity: number; variantId: string;
  kind: LotAttentionItem["kind"];
  /** RETURN: it can still go back to the supplier (until `deadline`). HANDLE: quarantine or scrap. WAIT: already handled, waiting. */
  step: "RETURN" | "HANDLE" | "WAIT";
  deadline: string | null; returnable: number; todo: string;
}

function taskOf(item: LotAttentionItem): LotTask {
  const handling = item.lotHandling;
  const base = { lotItemId: item.lotItemId, productName: item.productName, sku: item.sku, lotNumber: item.lotNumber, expires: iso(item.expirationDate), quantity: item.quantity, variantId: item.variantId, kind: item.kind };
  const returnable = handling?.return.returnableQty ?? 0;
  const deadline = handling?.return.deadline ?? null;
  if (item.kind !== "EXPIRED" && handling?.nextAction === "RETURN" && returnable > 0) {
    const refund = handling.return.refundPct !== null ? `, hoàn ${int(handling.return.refundPct)}%` : "";
    return { ...base, step: "RETURN", deadline, returnable, todo: `Trả ${int(returnable)} cho ${handling.return.supplier?.name ?? "NCC"}${deadline ? ` trước hết ${fullDay(deadline)}` : ""}${refund}` };
  }
  if (item.handling === "PENDING") return { ...base, step: "WAIT", deadline, returnable, todo: "Phiếu hủy đang chờ duyệt" };
  if (item.kind === "EXPIRED") return { ...base, step: "HANDLE", deadline, returnable, todo: item.handling === "REDO" ? "Hết hạn, lập lại phiếu hủy" : "Hết hạn, lập phiếu hủy" };
  if (handling?.nextAction === "WAIT_RETURN") return { ...base, step: "WAIT", deadline, returnable, todo: `Đã cách ly, chờ đến hạn trả NCC${handling.return.opensOn ? ` (từ ${fullDay(handling.return.opensOn)})` : ""}` };
  if (item.kind === "UNSELLABLE") return { ...base, step: "HANDLE", deadline, returnable, todo: "Không còn được bán, kiểm tra và xử lý" };
  return { ...base, step: "HANDLE", deadline, returnable, todo: `Đến mốc xử lý, cách ly ${int(handling?.onShelf ?? item.quantity)} còn trên kệ` };
}

/** The lots that need handling now, those that can still go back to the supplier first (nearest deadline first). */
export async function lotsToHandle(ctx: Pick<Ctx, "businessId">) {
  const attention = await lotService.getLotAttention(ctx.businessId, { take: 100 });
  const tasks = attention.items.map(taskOf);
  const returnable = tasks.filter((task) => task.step === "RETURN").sort((a, b) => (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999"));
  const handle = tasks.filter((task) => task.step === "HANDLE");
  const waiting = tasks.filter((task) => task.step === "WAIT");
  return { returnable, handle, waiting, all: [...returnable, ...handle, ...waiting] };
}

const toHandle: Intent = {
  id: "lots.to_handle", group: "lots", title: "Lô cận date, hết hạn cần xử lý", permissions: ["inventory.lot.read"], slots: [],
  hint: "Lô hàng cận date hoặc hết hạn: lô còn trả nhà cung cấp được và hạn chót, lô cần cách ly hoặc hủy, lô sắp đến mốc mà bán không kịp.",
  questions: [
    "Lô nào cần xử lý?", "Hàng nào sắp hết hạn?", "Lô nào còn trả nhà cung cấp được?", "Còn lô nào đã hết hạn mà chưa xử lý không?",
    "Hàng cận date phải xử lý thế nào?", "Lô nào bán không kịp trước hạn dùng?", "Hàng hết hạn trị giá bao nhiêu?", "Hàng nào đã hết hạn?",
  ],
  keywords: ["hết hạn", "sắp hết hạn", "cận date", "hạn dùng", "date", "quá hạn", "trả nhà cung cấp", "cách ly", "hủy", "lô"],
  async run(ctx, slots) {
    const may = (code: string) => ctx.permissions.includes(code);
    const [lots, risk] = await Promise.all([
      lotsToHandle(ctx),
      may("analytics.read") ? findings(ctx.businessId, { group: "expiry" }, 20) : Promise.resolve(null),
    ]);
    // Lots that have not reached their mark yet but will not sell out before it (the lots at the mark are listed above).
    const soon = (risk?.items ?? []).filter((row) => row.current && row.reasonCode !== "AT_HANDLING_MARK" && !lots.all.some((task) => task.lotNumber === row.lotNumber && task.sku === row.sku));
    const costs = may("finance.read") && lots.all.length
      ? new Map((await prisma.productVariant.findMany({ where: { id: { in: [...new Set(lots.all.map((task) => task.variantId))] }, businessId: ctx.businessId }, select: { id: true, costPrice: true } })).map((row) => [row.id, Number(row.costPrice ?? 0)]))
      : null;
    const value = costs ? lots.all.filter((task) => task.step !== "WAIT").reduce((sum, task) => sum + task.quantity * (costs.get(task.variantId) ?? 0), 0) : null;
    const basis = {
      sources: ["Lô hàng còn tồn", "Chính sách trả hàng của nhà cung cấp", ...(risk ? ["Phân tích hạn dùng và tốc độ bán"] : [])],
      notes: [
        "Mốc xử lý là số ngày trước hạn dùng mà lô phải ngừng bán để trả nhà cung cấp hoặc cách ly.",
        ...(value !== null ? ["Giá trị tính theo giá vốn hiện tại, là phần có thể mất nếu không trả được nhà cung cấp."] : []),
        ...(risk ? insightBasis(risk.analysis, "").notes : []),
      ],
    };
    const actions = [{ label: "Xem lô hàng", to: "/inventory/lots" }];
    if (!lots.all.length && !soon.length) return { headline: "Không có lô nào cần xử lý: chưa lô nào đến mốc cận date hay hết hạn.", tone: "good", empty: true, basis, actions };

    const parts: string[] = [];
    if (lots.returnable.length) parts.push(`${int(lots.returnable.length)} lô còn trả NCC được (hạn chót sớm nhất ${lots.returnable[0].deadline ? fullDay(lots.returnable[0].deadline) : "chưa rõ"})`);
    if (lots.handle.length) parts.push(`${int(lots.handle.length)} lô cần cách ly hoặc hủy`);
    if (soon.length) parts.push(`${int(soon.length)} lô sắp đến mốc mà bán không kịp`);
    if (lots.waiting.length) parts.push(`${int(lots.waiting.length)} lô đã xử lý, đang chờ`);
    const rows: Array<Record<string, Cell>> = [
      ...lots.all.map((task) => ({ name: task.productName, lot: task.lotNumber, expires: task.expires, qty: task.quantity, todo: task.todo })),
      ...soon.map((row) => ({ name: row.productName, lot: row.lotNumber, expires: row.expirationDate, qty: metric(row, "atRiskQty"), todo: "Sắp đến mốc, bán không kịp: đẩy bán hoặc khuyến mãi" })),
    ];
    const first = lots.returnable[0];
    return {
      headline: `${parts.join("; ")}.${value ? ` Hàng cần xử lý trị giá khoảng ${compact(value)} theo giá vốn.` : ""}`,
      tone: lots.returnable.length || lots.handle.some((task) => task.kind === "EXPIRED") ? "bad" : "warn",
      kpis: [
        { label: "Còn trả NCC được", value: `${int(lots.returnable.length)} lô`, sub: first?.deadline ? `Sớm nhất hết ${fullDay(first.deadline)}` : undefined, tone: lots.returnable.length ? "bad" : undefined },
        { label: "Cần cách ly hoặc hủy", value: `${int(lots.handle.length)} lô`, sub: value !== null ? `Trị giá ${compact(value)}` : undefined, tone: lots.handle.length ? "warn" : undefined },
        { label: "Sắp đến mốc, bán không kịp", value: risk ? `${int(soon.length)} lô` : "—", sub: risk ? undefined : "Cần quyền xem phân tích" },
      ],
      table: {
        columns: [{ key: "name", label: "Sản phẩm" }, { key: "lot", label: "Lô" }, { key: "expires", label: "Hết hạn", kind: "date" }, { key: "qty", label: "Còn", kind: "number" }, { key: "todo", label: "Cần làm" }],
        rows: rows.slice(0, LIST_ROWS), total: rows.length, link: { label: "Xem tất cả lô", to: "/inventory/lots" },
      },
      basis,
      followUps: [{ label: "Tháng này mất bao nhiêu vì hủy, trả NCC?", intent: "lots.loss", slots: { period: "this_month" } }],
      actions: first ? [{ label: "Lập phiếu trả NCC", to: `/purchases/returns?lotItemId=${encodeURIComponent(first.lotItemId)}` }, ...actions] : soon.length && !lots.all.length ? [{ label: "Tạo khuyến mãi", to: "/promotions" }, ...actions] : actions,
    };
  },
};

const range = (from: string, to: string) => (from === to ? fullDay(from) : `${fullDay(from)} – ${fullDay(to)}`);

const loss: Intent = {
  id: "lots.loss", group: "lots", title: "Mất bao nhiêu vì hủy hàng, trả NCC", permissions: ["analytics.read", "finance.read"], slots: [periodSpec("Kỳ", "this_month", ["last_7_days", "last_30_days", "this_week", "last_week", "this_month", "last_month"])],
  hint: "Số tiền đã mất trong một kỳ vì hủy hàng hết hạn, hỏng và trả hàng cận date cho nhà cung cấp mà không được hoàn đủ, theo từng sản phẩm.",
  questions: [
    "{period} mất bao nhiêu vì hàng hết hạn?", "Hủy hàng {period} mất bao nhiêu tiền?", "Trả nhà cung cấp {period} bị mất bao nhiêu?", "Sản phẩm nào bị hủy nhiều nhất {period}?",
    "Thiệt hại do hàng hết hạn {period} là bao nhiêu?", "{period} mất bao nhiêu vì hủy hàng và trả hàng?",
  ],
  keywords: ["mất vì hủy", "thiệt hại", "tổn thất", "hủy hàng", "bị hủy", "mất vốn", "hoàn tiền nhà cung cấp"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await loadSales(ctx, period);
    const now = stockLoss(data, "current");
    const before = stockLoss(data, "previous");
    const impact = data.lotImpact;
    const basis = {
      sources: ["Phiếu hủy hàng đã duyệt", "Phiếu trả nhà cung cấp"],
      period: `${period.label} (${range(period.from, period.to)}), so với kỳ liền trước ${range(data.ranges.previous.from, data.ranges.previous.to)}`,
      notes: ["Hủy hàng mất = giá vốn hàng hủy − tiền được bồi thường.", "Trả nhà cung cấp mất = giá vốn hàng trả − tiền nhà cung cấp hoàn."],
    };
    const actions = [{ label: "Xem phân tích bán hàng", to: `/app/sales-results?from=${period.from}&to=${period.to}` }];
    const products = (impact?.products ?? [])
      .map((row) => ({ row, scrap: Number(row.loss.current.value), vendor: Number(row.vendorReturn.current.loss) }))
      .filter((entry) => entry.row.loss.current.units > 0 || entry.row.vendorReturn.current.units > 0)
      .sort((a, b) => b.scrap + b.vendor - (a.scrap + a.vendor));
    if (!impact || !products.length) {
      return { headline: `${cap(period.label)} không mất gì vì hủy hàng hay trả nhà cung cấp${before.total > 0 ? ` (kỳ trước mất ${compact(before.total / 100)})` : ""}.`, tone: "good", empty: true, basis, actions };
    }
    const scrap = impact.loss.current;
    const vendor = impact.vendorReturn.current;
    const parts = [
      scrap.units ? `hủy ${int(scrap.units)} sản phẩm mất ${compact(now.scrap / 100)}` : "",
      vendor.units ? `trả NCC ${int(vendor.units)} sản phẩm mất ${compact(now.vendor / 100)} (NCC hoàn ${compact(vendor.refund)})` : "",
    ].filter(Boolean).join("; ");
    const first = products[0];
    const change = now.total - before.total;
    return {
      headline: `${cap(period.label)} mất ${compact(now.total / 100)} vì hàng tồn: ${parts}.${first.scrap + first.vendor > 0 ? ` Mất nhiều nhất là ${first.row.productName} (${compact(first.scrap + first.vendor)}).` : ""}`,
      tone: change > 0 ? "bad" : "warn",
      kpis: [
        { label: "Tổng mất", value: compact(now.total / 100), sub: `Kỳ trước ${compact(before.total / 100)}`, tone: change > 0 ? "bad" : undefined },
        { label: "Hủy hàng", value: compact(now.scrap / 100), sub: `${int(scrap.units)} sản phẩm · ${int(scrap.orders)} phiếu` },
        { label: "Trả NCC", value: compact(now.vendor / 100), sub: `${int(vendor.units)} sản phẩm · NCC hoàn ${compact(vendor.refund)}` },
      ],
      table: {
        columns: [
          { key: "name", label: "Sản phẩm" }, { key: "scrapped", label: "Hủy", kind: "number" }, { key: "scrap", label: "Mất do hủy", kind: "money" },
          { key: "returned", label: "Trả NCC", kind: "number" }, { key: "vendor", label: "Mất khi trả NCC", kind: "money" },
        ],
        rows: products.slice(0, LIST_ROWS).map((entry) => ({ name: entry.row.productName, scrapped: entry.row.loss.current.units, scrap: entry.scrap, returned: entry.row.vendorReturn.current.units, vendor: entry.vendor })),
        total: products.length, link: { label: "Xem chi tiết", to: `/app/sales-results?from=${period.from}&to=${period.to}` },
      },
      basis, actions,
      followUps: [{ label: "Lô nào cần xử lý?", intent: "lots.to_handle", slots: {} }],
    };
  },
};

export const lotIntents: Intent[] = [toHandle, loss];

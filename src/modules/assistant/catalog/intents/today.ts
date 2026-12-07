import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { replenishmentService } from "../../../ai-forecast/replenishment.service";
import { addDays } from "../../../ai-insights/snapshot/build-snapshot";
import { cap, changeChip, changePhrase, compact, day, fullDay, int } from "../format";
import { profitLeft } from "../profit-factors";
import { resolvePeriod } from "../slots";
import type { Action, Cell, FollowUp, Intent } from "../types";
import { changeOf, loadSales } from "./sales";
import { lotsToHandle } from "./lots";
import { pendingOrders } from "./stock";
import { startOfDay } from "./shared";

const BOTH = ["analytics.read", "finance.read"];
const timeOf = (date: Date) => new Intl.DateTimeFormat("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit" }).format(date);

/** Completed orders between two moments: how many, and what customers paid after discounts (before any return). */
async function ordersBetween(businessId: string, from: Date, to: Date) {
  const rows = await prisma.$queryRaw<Array<{ orders: number; net: number }>>`
    SELECT COUNT(*)::int AS "orders", COALESCE(SUM(o."total_net_amount"), 0)::float8 AS "net"
    FROM "orders" o WHERE o."business_id" = ${businessId}::uuid AND o."status" = 'COMPLETED'
      AND o."created_at" >= ${from} AND o."created_at" < ${to}`;
  return { orders: Number(rows[0]?.orders ?? 0), net: Number(rows[0]?.net ?? 0) };
}

/** Customer returns completed between two moments: how many slips, and what was refunded. */
async function returnsBetween(businessId: string, from: Date, to: Date) {
  const rows = await prisma.$queryRaw<Array<{ slips: number; refund: number }>>`
    SELECT COUNT(*)::int AS "slips", COALESCE(SUM(r."total_refund_amount"), 0)::float8 AS "refund"
    FROM "customer_returns" r WHERE r."business_id" = ${businessId}::uuid AND r."status" = 'COMPLETED'
      AND r."created_at" >= ${from} AND r."created_at" < ${to}`;
  return { slips: Number(rows[0]?.slips ?? 0), refund: Number(rows[0]?.refund ?? 0) };
}

const overview: Intent = {
  id: "today.overview", group: "today", title: "Hôm nay cửa hàng thế nào", permissions: BOTH, slots: [],
  hint: "Tình hình chung hôm nay so với hôm qua, và 7 ngày gần đây so với 7 ngày trước đó.",
  questions: [
    "Hôm nay cửa hàng thế nào?", "Tình hình cửa hàng hôm nay ra sao?", "Tổng quan cửa hàng hôm nay", "Hôm nay bán so với hôm qua thế nào?",
    "Tóm tắt tình hình kinh doanh gần đây", "Tình hình buôn bán mấy hôm nay thế nào?",
  ],
  keywords: ["tổng quan", "tình hình", "tóm tắt", "hôm nay thế nào", "so với hôm qua", "buôn bán"],
  async run(ctx) {
    const now = new Date();
    const todayStart = startOfDay(ctx.today);
    const elapsed = now.getTime() - todayStart.getTime();
    const yesterdayStart = startOfDay(addDays(ctx.today, -1));
    const week = resolvePeriod("last_7_days", {}, ctx.today);
    const [today, sameTime, yesterday, sales, returned] = await Promise.all([
      ordersBetween(ctx.businessId, todayStart, now),
      ordersBetween(ctx.businessId, yesterdayStart, new Date(yesterdayStart.getTime() + elapsed)),
      ordersBetween(ctx.businessId, yesterdayStart, todayStart),
      loadSales(ctx, week),
      returnsBetween(ctx.businessId, todayStart, now),
    ]);
    const clock = timeOf(now);
    const vsYesterday = changeOf(today.net, sameTime.net);
    const left = profitLeft(sales, "current");
    const leftBefore = profitLeft(sales, "previous");
    const weekRevenue = sales.totals.current.netRevenue;
    const todayText = today.orders === 0
      ? `Đến ${clock} hôm nay chưa có đơn nào${sameTime.orders ? ` (cùng giờ hôm qua đã có ${int(sameTime.orders)} đơn)` : ""}.`
      : `Đến ${clock} hôm nay bán được ${compact(today.net)} (${int(today.orders)} đơn), ${sameTime.net > 0 ? `${changePhrase(vsYesterday)} so với cùng giờ hôm qua` : "cùng giờ hôm qua chưa bán được"}.`;
    const returnText = returned.slips ? ` Khách trả hàng ${int(returned.slips)} phiếu, đã hoàn ${compact(returned.refund)}.` : "";
    const weekText = `7 ngày qua doanh thu ${compact(weekRevenue)} (${changePhrase(sales.totals.changes.netRevenue)} so với 7 ngày trước đó), ${left < 0 ? `lỗ ${compact(-left / 100)}` : `lãi còn lại ${compact(left / 100)}`}.`;
    const weekDown = Number(sales.totals.changes.netRevenue.difference) < 0 || left < leftBefore;
    return {
      headline: `${todayText}${returnText} ${weekText}`,
      tone: today.net < sameTime.net || weekDown ? "warn" : "good",
      kpis: [
        { label: `Hôm nay đến ${clock}`, value: compact(today.net), sub: `${int(today.orders)} đơn · cùng giờ hôm qua ${compact(sameTime.net)}${sameTime.net > 0 ? ` (${changeChip(vsYesterday)})` : ""}${returned.slips ? ` · khách trả hoàn ${compact(returned.refund)}` : ""}` },
        { label: "Cả ngày hôm qua", value: compact(yesterday.net), sub: `${int(yesterday.orders)} đơn` },
        { label: "7 ngày qua", value: compact(weekRevenue), sub: `7 ngày trước ${compact(sales.totals.previous.netRevenue)} · ${changeChip(sales.totals.changes.netRevenue)} · lãi còn lại ${compact(left / 100)}` },
      ],
      chart: {
        kind: "line", unit: "money", title: "Doanh thu từng ngày: 7 ngày qua so với 7 ngày trước đó", compareLabel: "7 ngày trước đó",
        points: sales.trend.points.map((point) => ({ label: day(point.current.from), value: Number(point.current.netRevenue), compare: Number(point.previous.netRevenue) })),
      },
      basis: {
        sources: ["Đơn hàng đã hoàn tất tại quầy", "Phiếu khách trả hàng", "Phiếu hủy hàng đã duyệt", "Phiếu trả nhà cung cấp"],
        period: `Hôm nay ${fullDay(ctx.today)} đến ${clock}, so với cùng giờ hôm qua; 7 ngày ${fullDay(week.from)} – ${fullDay(week.to)} so với 7 ngày trước đó`,
        notes: [
          "Tiền hôm nay là khách đã trả sau giảm giá, chưa trừ hàng trả. Doanh thu 7 ngày đã trừ hàng trả.",
          "Lãi còn lại = lợi nhuận gộp − phần mất do hủy hàng và trả nhà cung cấp; chưa trừ chi phí vận hành.",
        ],
      },
      actions: [{ label: "Xem phân tích bán hàng", to: `/app/sales-results?from=${week.from}&to=${week.to}` }],
      followUps: [
        { label: "Có việc gì cần làm ngay?", intent: "today.todo", slots: {} },
        { label: "Vì sao lãi 7 ngày qua thay đổi?", intent: "sales.overview", slots: { period: "last_7_days" } },
      ],
    };
  },
};

interface Task { what: string; detail: string; count: number; urgent: boolean; action: Action; follow?: FollowUp }

const todo: Intent = {
  id: "today.todo", group: "today", title: "Việc cần làm ngay", permissions: ["analytics.read"], slots: [],
  hint: "Những việc chủ cửa hàng cần xử lý bây giờ: nhập hàng sắp hết, lô cận date hoặc hết hạn, phiếu hủy chờ duyệt, đơn nhập trễ hoặc chờ duyệt.",
  questions: [
    "Có việc gì cần làm ngay?", "Hôm nay cần xử lý những việc gì?", "Việc nào cần xử lý gấp?", "Có gì cần chú ý không?",
    "Có cảnh báo nào cần xử lý không?", "Việc ưu tiên của cửa hàng là gì?", "Hôm nay cần làm gì?",
  ],
  keywords: ["việc cần làm", "cần xử lý", "cảnh báo", "chú ý", "ưu tiên", "xử lý gấp", "việc gì"],
  async run(ctx) {
    const may = (code: string) => ctx.permissions.includes(code);
    const [restock, lots, scrapPending, orders] = await Promise.all([
      replenishmentService.list(ctx.businessId, {}),
      may("inventory.lot.read") ? lotsToHandle(ctx) : Promise.resolve(null),
      may("inventory.read") ? prisma.scrapOrder.count({ where: { businessId: ctx.businessId, status: "PENDING" } }) : Promise.resolve(0),
      may("inventory.read") ? pendingOrders(ctx.businessId, ctx.today) : Promise.resolve([]),
    ]);
    const tasks: Task[] = [];
    const short = restock.items.filter((entry) => (entry.supply ? entry.suggestedQty > 0 : entry.status === "PENDING"));
    if (short.length) {
      const critical = short.filter((entry) => entry.urgency === "CRITICAL").length;
      tasks.push({
        what: "Nhập hàng sắp hết", count: short.length, urgent: critical > 0,
        detail: `${int(short.length)} mã cần nhập${critical ? `, ${int(critical)} mã rất gấp` : ""}; gấp nhất là ${short[0].productName}${short[0].orderByDate ? ` (đặt trước ${fullDay(short[0].orderByDate)})` : ""}`,
        action: { label: "Mở gợi ý nhập hàng", to: "/app/replenishment" }, follow: { label: "Cần nhập gì?", intent: "stock.to_order", slots: {} },
      });
    }
    if (lots) {
      const { returnable, handle } = lots;
      if (returnable.length) {
        const first = returnable[0];
        tasks.push({
          what: "Trả hàng cận date cho NCC", count: returnable.length, urgent: true,
          detail: `${int(returnable.length)} lô còn trả được; sớm nhất ${first.productName} (lô ${first.lotNumber}) hạn chót ${first.deadline ? fullDay(first.deadline) : "chưa rõ"}`,
          action: { label: "Lập phiếu trả NCC", to: `/purchases/returns?lotItemId=${encodeURIComponent(first.lotItemId)}` }, follow: { label: "Lô nào cần xử lý?", intent: "lots.to_handle", slots: {} },
        });
      }
      if (handle.length) {
        tasks.push({
          what: "Cách ly hoặc hủy lô cận date, hết hạn", count: handle.length, urgent: handle.some((lot) => lot.kind === "EXPIRED"),
          detail: `${int(handle.length)} lô đã đến mốc xử lý hoặc hết hạn mà chưa xử lý xong`,
          action: { label: "Xem lô cần xử lý", to: "/inventory/lots" }, follow: { label: "Lô nào cần xử lý?", intent: "lots.to_handle", slots: {} },
        });
      }
    }
    if (scrapPending > 0) {
      tasks.push({ what: "Duyệt phiếu hủy", count: scrapPending, urgent: false, detail: `${int(scrapPending)} phiếu hủy hàng đang chờ chủ cửa hàng duyệt`, action: { label: "Xem phiếu hủy", to: "/inventory/scrap" } });
    }
    const late = orders.filter((order) => order.state === "LATE");
    const drafts = orders.filter((order) => order.state === "DRAFT");
    if (late.length || drafts.length) {
      tasks.push({
        what: "Theo dõi đơn nhập", count: late.length + drafts.length, urgent: late.length > 0,
        detail: [late.length ? `${int(late.length)} đơn trễ hẹn` : "", drafts.length ? `${int(drafts.length)} đơn nháp chờ duyệt` : ""].filter(Boolean).join(", "),
        action: { label: "Xem đơn nhập", to: "/purchases" }, follow: { label: "Đơn nhập nào đang chờ?", intent: "stock.pending_orders", slots: {} },
      });
    }
    tasks.sort((a, b) => Number(b.urgent) - Number(a.urgent));
    const basis = { sources: ["Gợi ý nhập hàng", "Lô hàng và chính sách trả hàng của nhà cung cấp", "Phiếu hủy hàng", "Đơn đặt mua"], notes: ["Tồn kho, lô và đơn nhập được đọc tại thời điểm hỏi; gợi ý nhập dựa trên lần phân tích gần nhất."] };
    if (!tasks.length) return { headline: "Hiện không có việc gì cần xử lý gấp.", tone: "good", empty: true, basis, actions: [{ label: "Mở Cảnh báo & ưu tiên", to: "/app/today" }] };
    const follows = [...new Map(tasks.flatMap((task) => (task.follow ? [[task.follow.intent, task.follow] as const] : []))).values()];
    return {
      headline: `Có ${int(tasks.length)} việc cần làm: ${tasks.map((task) => task.what.toLocaleLowerCase("vi").replace(/ncc/g, "NCC")).join("; ")}.`,
      tone: tasks.some((task) => task.urgent) ? "bad" : "warn",
      table: {
        columns: [{ key: "what", label: "Việc" }, { key: "detail", label: "Chi tiết" }],
        rows: tasks.map((task): Record<string, Cell> => ({ what: cap(task.what), detail: task.detail })), total: tasks.length,
        link: { label: "Mở Cảnh báo & ưu tiên", to: "/app/today" },
      },
      basis,
      actions: tasks.slice(0, 2).map((task) => task.action),
      followUps: follows.slice(0, 3),
    };
  },
};

export const todayIntents: Intent[] = [overview, todo];

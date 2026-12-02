import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { fullDay, int } from "../format";
import { topNSpec } from "../slots";
import type { Intent } from "../types";
import { latestAnalysis } from "./shared";

const CATALOG = ["products.read"];
const ACTIONS = [{ label: "Xem sản phẩm và tồn kho", to: "/app/products" }];

const missingCost: Intent = {
  id: "data.missing_cost", group: "data", title: "Mã hàng thiếu giá vốn", permissions: CATALOG, slots: [topNSpec],
  questions: ["Mã nào chưa có giá vốn?", "Sản phẩm nào giá vốn bằng 0?", "Hàng nào thiếu giá vốn nên tính lãi chưa đúng?"],
  keywords: ["giá vốn", "thiếu giá", "bằng 0"],
  async run(ctx, slots) {
    const rows = await prisma.$queryRaw<Array<{ name: string; sku: string; price: number }>>`
      SELECT pt."name", pv."sku", pv."base_price"::float8 AS "price"
      FROM "product_variants" pv JOIN "product_templates" pt ON pt."id" = pv."template_id" AND pt."business_id" = pv."business_id"
      WHERE pv."business_id" = ${ctx.businessId}::uuid AND COALESCE(pv."is_active", TRUE) AND COALESCE(pt."is_active", TRUE) AND COALESCE(pv."cost_price", 0) = 0
      ORDER BY pt."name", pv."sku"`;
    const basis = { sources: ["Danh mục sản phẩm"], notes: ["Mã hàng thiếu giá vốn làm lợi nhuận gộp bị tính cao hơn thực tế."] };
    if (!rows.length) return { headline: "Tất cả mã hàng đang hoạt động đều đã có giá vốn.", tone: "good", empty: true, basis, actions: ACTIONS };
    return {
      headline: `${int(rows.length)} mã hàng đang hoạt động chưa có giá vốn, nên lợi nhuận của các mã này có thể bị tính chưa đúng.`, tone: "warn",
      table: { columns: [{ key: "name", label: "Sản phẩm" }, { key: "sku", label: "Mã" }, { key: "price", label: "Giá bán", kind: "money" }], rows: rows.slice(0, slots.topN), total: rows.length }, basis, actions: ACTIONS,
    };
  },
};

const noSupplier: Intent = {
  id: "data.no_supplier", group: "data", title: "Mã hàng chưa có nhà cung cấp", permissions: CATALOG, slots: [topNSpec],
  questions: ["Mã nào chưa có nhà cung cấp?", "Sản phẩm nào chưa gắn nhà cung cấp nên chưa tạo được đơn nhập?", "Hàng nào chưa biết nhập từ đâu?"],
  keywords: ["nhà cung cấp", "chưa gắn", "nhập từ đâu"],
  async run(ctx, slots) {
    const rows = await prisma.$queryRaw<Array<{ name: string; sku: string }>>`
      SELECT pt."name", pv."sku"
      FROM "product_variants" pv JOIN "product_templates" pt ON pt."id" = pv."template_id" AND pt."business_id" = pv."business_id"
      WHERE pv."business_id" = ${ctx.businessId}::uuid AND COALESCE(pv."is_active", TRUE) AND COALESCE(pt."is_active", TRUE)
        AND NOT EXISTS (SELECT 1 FROM "supplier_products" sp WHERE sp."variant_id" = pv."id" AND sp."business_id" = pv."business_id" AND COALESCE(sp."is_active", TRUE))
      ORDER BY pt."name", pv."sku"`;
    const basis = { sources: ["Danh mục sản phẩm", "Sản phẩm của nhà cung cấp"], notes: ["Mã hàng chưa có nhà cung cấp thì gợi ý nhập không thể tạo đơn tự động."] };
    const actions = [{ label: "Xem nhà cung cấp", to: "/purchases/suppliers" }];
    if (!rows.length) return { headline: "Tất cả mã hàng đang hoạt động đều đã có nhà cung cấp.", tone: "good", empty: true, basis, actions };
    return {
      headline: `${int(rows.length)} mã hàng đang hoạt động chưa có nhà cung cấp nào, nên chưa thể tạo đơn nhập tự động cho các mã này.`, tone: "warn",
      table: { columns: [{ key: "name", label: "Sản phẩm" }, { key: "sku", label: "Mã" }], rows: rows.slice(0, slots.topN), total: rows.length }, basis, actions,
    };
  },
};

const freshness: Intent = {
  id: "data.freshness", group: "data", title: "Dữ liệu cập nhật đến khi nào", permissions: ["analytics.read"], slots: [],
  questions: ["Dữ liệu phân tích cập nhật đến khi nào?", "Trợ lý đang dùng dữ liệu của ngày nào?", "Lần phân tích gần nhất là khi nào?", "Dữ liệu có mới không?"],
  keywords: ["cập nhật", "mới nhất", "phân tích gần nhất", "dữ liệu ngày"],
  async run(ctx) {
    const [analysis, order] = await Promise.all([latestAnalysis(ctx.businessId), prisma.order.findFirst({ where: { businessId: ctx.businessId, status: "COMPLETED" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } })]);
    const orderText = order?.createdAt ? new Intl.DateTimeFormat("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", dateStyle: "short", timeStyle: "short" }).format(order.createdAt) : null;
    const basis = { sources: ["Lần phân tích gần nhất", "Đơn hàng"], notes: ["Số liệu bán hàng trong các câu trả lời khác luôn đọc trực tiếp từ đơn hàng, không phụ thuộc lần phân tích."] };
    const actions = [{ label: "Mở Cảnh báo & ưu tiên", to: "/app/today" }];
    if (!analysis) return { headline: "Chưa có lần phân tích nào hoàn tất. Hãy chạy phân tích ở mục Cảnh báo & ưu tiên.", tone: "warn", basis, actions };
    return {
      headline: `Lần phân tích gần nhất lúc ${analysis.at}, dùng dữ liệu bán đến hết ${fullDay(analysis.dataAsOf)}${analysis.stale ? " và đã khá cũ" : ""}.${orderText ? ` Đơn hàng gần nhất lúc ${orderText}.` : ""}`,
      tone: analysis.stale ? "warn" : "good", basis, actions,
    };
  },
};

export const dataIntents: Intent[] = [missingCost, noSupplier, freshness];

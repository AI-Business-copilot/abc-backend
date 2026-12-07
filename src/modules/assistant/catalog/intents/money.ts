import { prisma } from "../../../../shared/infrastructure/database/prisma.client";
import { addDays } from "../../../ai-insights/snapshot/build-snapshot";
import { cap, compact, fullDay, int, signed } from "../format";
import { profitLeft } from "../profit-factors";
import { LIST_ROWS, periodSpec, REAL_PROFIT_PERIODS } from "../slots";
import type { Cell, Intent } from "../types";
import { loadSales } from "./sales";
import { startOfDay } from "./shared";

const MONEY = ["inventory.read", "finance.read"];
const range = (from: string, to: string) => (from === to ? fullDay(from) : `${fullDay(from)} – ${fullDay(to)}`);

const debt: Intent = {
  id: "money.supplier_debt", group: "money", title: "Công nợ nhà cung cấp", permissions: MONEY, slots: [],
  hint: "Đang nợ nhà cung cấp nào bao nhiêu, và các phiếu nhập chưa thanh toán đủ.",
  questions: [
    "Đang nợ nhà cung cấp bao nhiêu?", "Tổng công nợ nhà cung cấp là bao nhiêu?", "Nhà cung cấp nào mình nợ nhiều nhất?", "Còn phải trả tiền cho ai?",
    "Phiếu nhập nào chưa thanh toán đủ?", "Còn phiếu nhập nào đang nợ?",
  ],
  keywords: ["công nợ", "nợ", "phải trả", "trả tiền", "chưa thanh toán", "còn nợ"],
  async run(ctx, slots) {
    const [suppliers, receipts] = await Promise.all([
      prisma.supplier.findMany({ where: { businessId: ctx.businessId, debtAmount: { gt: 0 } }, select: { id: true, name: true, phone: true, debtAmount: true }, orderBy: { debtAmount: "desc" } }),
      prisma.$queryRaw<Array<{ supplierId: string; receipts: number; oldest: string | null }>>`
        SELECT r."supplier_id" AS "supplierId", COUNT(*)::int AS "receipts", MIN(r."received_at")::date::text AS "oldest"
        FROM "purchase_receipts" r
        WHERE r."business_id" = ${ctx.businessId}::uuid AND r."status" = 'RECEIVED' AND COALESCE(r."debt_amount", 0) > 0
        GROUP BY r."supplier_id"`,
    ]);
    const basis = { sources: ["Công nợ ghi nhận ở từng nhà cung cấp", "Phiếu nhập kho chưa thanh toán đủ"], notes: ["Công nợ = tiền hàng đã nhập − đã thanh toán − tiền hàng trả nhà cung cấp."] };
    const actions = [{ label: "Xem nhà cung cấp", to: "/purchases/suppliers" }];
    if (!suppliers.length) return { headline: "Hiện không nợ nhà cung cấp nào.", tone: "good", empty: true, basis, actions };
    const bySupplier = new Map(receipts.map((row) => [row.supplierId, row]));
    const total = suppliers.reduce((sum, row) => sum + Number(row.debtAmount), 0);
    const unpaid = receipts.reduce((sum, row) => sum + Number(row.receipts), 0);
    const oldest = receipts.map((row) => row.oldest).filter((value): value is string => Boolean(value)).sort()[0];
    return {
      headline: `Đang nợ ${int(suppliers.length)} nhà cung cấp, tổng ${compact(total)}; nhiều nhất là ${suppliers[0].name} (${compact(Number(suppliers[0].debtAmount))}).`,
      tone: "warn",
      kpis: [
        { label: "Tổng công nợ", value: compact(total), sub: `${int(suppliers.length)} nhà cung cấp` },
        // Receipts are only shown when some are recorded as unpaid; the debt may also come from older entries.
        ...(unpaid ? [{ label: "Phiếu nhập còn nợ", value: int(unpaid), sub: oldest ? `Cũ nhất nhận ngày ${fullDay(oldest)}` : undefined }] : []),
      ],
      table: {
        columns: [
          { key: "name", label: "Nhà cung cấp" }, { key: "debt", label: "Còn nợ", kind: "money" },
          ...(unpaid ? [{ key: "receipts", label: "Phiếu còn nợ", kind: "number" as const }, { key: "oldest", label: "Phiếu cũ nhất", kind: "date" as const }] : []),
          { key: "phone", label: "Điện thoại" },
        ],
        rows: suppliers.slice(0, LIST_ROWS).map((row) => ({ name: row.name, debt: Number(row.debtAmount), receipts: Number(bySupplier.get(row.id)?.receipts ?? 0), oldest: bySupplier.get(row.id)?.oldest ?? null, phone: row.phone })),
        total: suppliers.length,
      },
      basis, actions,
    };
  },
};

const spend: Intent = {
  id: "money.purchase_spend", group: "money", title: "Tiền nhập hàng", permissions: MONEY, slots: [periodSpec("Kỳ", "this_month")],
  hint: "Đã nhập hàng bao nhiêu tiền trong một kỳ, từ nhà cung cấp nào, đã trả bao nhiêu.",
  questions: [
    "{period} đã chi bao nhiêu để nhập hàng?", "Tổng tiền nhập hàng {period}", "Nhập hàng từ nhà cung cấp nào nhiều nhất {period}?",
    "Đã nhập hàng bao nhiêu tiền {period}?", "{period} nhập hàng hết bao nhiêu?", "Chi phí nhập hàng {period} là bao nhiêu?",
  ],
  keywords: ["chi", "tiền nhập", "chi phí nhập", "đã nhập", "nhập hàng hết"],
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
    const total = rows.reduce((sum, row) => sum + Number(row.total), 0);
    const paid = rows.reduce((sum, row) => sum + Number(row.paid), 0);
    return {
      headline: rows.length === 1
        ? `${cap(period.label)} đã nhập hàng ${compact(total)} từ ${rows[0].supplier}, đã trả ${compact(paid)}.`
        : `${cap(period.label)} đã nhập hàng ${compact(total)} từ ${int(rows.length)} nhà cung cấp, đã trả ${compact(paid)}; nhiều nhất là ${rows[0].supplier} (${compact(Number(rows[0].total))}).`,
      tone: "info",
      kpis: [{ label: "Tiền hàng nhập", value: compact(total) }, { label: "Đã trả", value: compact(paid) }, { label: "Còn nợ", value: compact(total - paid), tone: total - paid > 0 ? "warn" : undefined }],
      table: {
        columns: [{ key: "supplier", label: "Nhà cung cấp" }, { key: "receipts", label: "Số phiếu", kind: "number" }, { key: "total", label: "Tiền hàng", kind: "money" }, { key: "paid", label: "Đã trả", kind: "money" }],
        rows: rows.slice(0, LIST_ROWS).map((row) => ({ supplier: row.supplier, receipts: Number(row.receipts), total: Number(row.total), paid: Number(row.paid) })), total: rows.length,
      },
      basis, actions,
      followUps: [{ label: "Đang nợ nhà cung cấp bao nhiêu?", intent: "money.supplier_debt", slots: {} }],
    };
  },
};

/**
 * What the shop paid out to run itself between two shop days, by kind: the cash book's expense vouchers, the expenses
 * paid from the drawer during shifts, and the wages paid. Paying suppliers is left out (the goods are already in the
 * cost of what was sold), and so are refunds to customers (already taken off revenue).
 */
export async function expensesBetween(businessId: string, from: string, to: string) {
  const start = startOfDay(from);
  const end = startOfDay(addDays(to, 1));
  const rows = await prisma.$queryRaw<Array<{ label: string; kind: "expense" | "payroll"; total: number }>>`
    SELECT x."label", x."kind", SUM(x."amount")::float8 AS "total" FROM (
      SELECT COALESCE((SELECT c."name" FROM "cash_voucher_categories" c WHERE c."business_id" = v."business_id" AND c."direction" = 'OUT' AND c."code" = v."category" LIMIT 1), v."category") AS "label",
             'expense' AS "kind", v."amount"
      FROM "cash_vouchers" v
      WHERE v."business_id" = ${businessId}::uuid AND v."direction" = 'OUT' AND v."status" = 'COMPLETED'
        AND v."category" NOT IN ('CUSTOMER_REFUND', 'SUPPLIER_PAYMENT') AND v."created_at" >= ${start} AND v."created_at" < ${end}
      UNION ALL
      SELECT CASE t."category" WHEN 'CASH_EXPENSE' THEN 'Chi tiền mặt trong ca' ELSE 'Chi khác trong ca' END, 'expense', t."amount"
      FROM "cash_transactions" t
      WHERE t."business_id" = ${businessId}::uuid AND t."transaction_type" = 'OUT' AND t."category" IN ('CASH_EXPENSE', 'OTHER_OUT')
        AND t."created_at" >= ${start} AND t."created_at" < ${end}
      UNION ALL
      SELECT 'Lương nhân viên', 'payroll', p."amount"
      FROM "hr_payroll_payments" p
      WHERE p."business_id" = ${businessId}::uuid AND p."paid_at" >= ${from}::date AND p."paid_at" <= ${to}::date
    ) x
    GROUP BY x."label", x."kind" ORDER BY SUM(x."amount") DESC`;
  const items = rows.map((row) => ({ label: row.label, kind: row.kind, total: Number(row.total) })).filter((row) => row.total > 0);
  const expense = items.filter((row) => row.kind === "expense").reduce((sum, row) => sum + row.total, 0);
  const payroll = items.filter((row) => row.kind === "payroll").reduce((sum, row) => sum + row.total, 0);
  return { items, expense, payroll, total: expense + payroll };
}

const profitText = (value: number) => (value < 0 ? `lỗ ${compact(-value)}` : `lãi ${compact(value)}`);

const realProfit: Intent = {
  id: "money.real_profit", group: "money", title: "Lãi thực sau chi phí", permissions: ["analytics.read", "finance.read"], slots: [periodSpec("Kỳ", "this_month", REAL_PROFIT_PERIODS)],
  hint: "Lãi thực sự còn lại của một kỳ sau khi trừ chi phí vận hành (phiếu chi, chi trong ca) và lương nhân viên.",
  questions: [
    "Lãi thực {period} sau chi phí là bao nhiêu?", "{period} trừ hết chi phí còn lãi bao nhiêu?", "Lãi ròng {period} là bao nhiêu?", "{period} thực sự lời bao nhiêu?",
    "Chi phí cửa hàng {period} hết bao nhiêu?", "Sau khi trả lương và chi phí còn lại bao nhiêu?", "Chi phí vận hành {period} là bao nhiêu?", "Tiền lương {period} hết bao nhiêu?",
  ],
  keywords: ["lãi thực", "lãi ròng", "lợi nhuận ròng", "lời thực", "sau chi phí", "trừ chi phí", "chi phí vận hành", "chi phí cửa hàng", "tiền lương", "trả lương", "lương"],
  async run(ctx, slots) {
    const period = slots.period!;
    const data = await loadSales(ctx, period);
    const [now, before] = await Promise.all([
      expensesBetween(ctx.businessId, period.from, period.to),
      expensesBetween(ctx.businessId, data.ranges.previous.from, data.ranges.previous.to),
    ]);
    const left = profitLeft(data, "current") / 100;
    const leftBefore = profitLeft(data, "previous") / 100;
    const real = left - now.total;
    const realBefore = leftBefore - before.total;
    const basis = {
      sources: ["Đơn hàng đã hoàn tất tại quầy", "Phiếu chi trong sổ quỹ", "Khoản chi trong ca thu ngân", "Phiếu trả lương"],
      period: `${period.label} (${range(period.from, period.to)}), so với kỳ liền trước ${range(data.ranges.previous.from, data.ranges.previous.to)}`,
      notes: [
        "Lãi thực = lãi còn lại từ bán hàng − chi phí vận hành − lương đã trả trong kỳ.",
        "Không trừ tiền trả nhà cung cấp (đã nằm trong giá vốn hàng bán) và tiền hoàn cho khách (đã trừ ở doanh thu).",
        "Chi phí tính theo ngày lập phiếu, lương theo ngày trả.",
        ...(period.to >= data.today ? ["Kỳ này chưa kết thúc nên số liệu có thể còn thay đổi."] : []),
      ],
    };
    const actions = [{ label: "Xem phân tích bán hàng", to: `/app/sales-results?from=${period.from}&to=${period.to}` }, ...(now.payroll ? [{ label: "Xem phiếu trả lương", to: "/hr/payroll/payments" }] : [])];
    const followUps = [{ label: `Vì sao lãi ${period.label} thay đổi?`, intent: "sales.overview", slots: { period: period.preset, from: period.from, to: period.to } }];
    if (!now.total) {
      return {
        headline: `${cap(period.label)} ${profitText(left)} từ bán hàng; chưa ghi chi phí hay lương nào trong kỳ nên lãi thực đang bằng lãi bán hàng. Ghi các khoản chi vào sổ quỹ để con số sát thực tế hơn.`,
        tone: "info",
        kpis: [
          { label: left < 0 ? "Lỗ từ bán hàng" : "Lãi từ bán hàng", value: compact(Math.abs(left)), sub: `Kỳ trước ${compact(leftBefore)}`, tone: left < 0 ? "bad" : undefined },
          { label: "Chi phí và lương", value: compact(0), sub: before.total ? `Kỳ trước ${compact(before.total)}` : "Chưa ghi khoản nào" },
        ],
        basis, actions, followUps,
      };
    }
    const parts = [now.expense ? `chi phí ${compact(now.expense)}` : "", now.payroll ? `lương ${compact(now.payroll)}` : ""].filter(Boolean).join(" và ");
    const rows: Array<Record<string, Cell>> = [
      { item: "Lãi còn lại từ bán hàng", value: signed(left) },
      ...now.items.map((row) => ({ item: row.label, value: signed(-row.total) })),
      { item: "Lãi thực", value: signed(real) },
    ];
    return {
      headline: `${cap(period.label)} ${real < 0 ? "lỗ thực" : "lãi thực"} ${compact(Math.abs(real))}: ${profitText(left)} từ bán hàng, trừ ${parts}.${before.total || leftBefore ? ` Kỳ trước ${realBefore < 0 ? "lỗ thực" : "lãi thực"} ${compact(Math.abs(realBefore))}.` : ""}`,
      tone: real < 0 ? "bad" : real < realBefore ? "warn" : "good",
      kpis: [
        { label: left < 0 ? "Lỗ từ bán hàng" : "Lãi từ bán hàng", value: compact(Math.abs(left)), sub: `Kỳ trước ${compact(leftBefore)}`, tone: left < 0 ? "bad" : undefined },
        { label: "Chi phí và lương", value: compact(now.total), sub: `Chi phí ${compact(now.expense)} · lương ${compact(now.payroll)}` },
        { label: real < 0 ? "Lỗ thực" : "Lãi thực", value: compact(Math.abs(real)), sub: `Kỳ trước ${compact(realBefore)}`, tone: real < 0 ? "bad" : real < realBefore ? "warn" : "good" },
      ],
      table: { columns: [{ key: "item", label: "Khoản" }, { key: "value", label: "Ảnh hưởng đến lãi", kind: "change" }], rows, total: rows.length },
      basis, actions, followUps,
    };
  },
};

export const moneyIntents: Intent[] = [realProfit, debt, spend];

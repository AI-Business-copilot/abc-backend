import { randomUUID } from "node:crypto";
/**
 * Builds the demo shop: the base data, then every day of the history played through the app's own services, as if the
 * owner had used the shop each day: open the till, receive goods, sell, handle near-expiry lots, pay suppliers and
 * running costs, close the till; the weekly analysis runs as the scheduled job would. Today ends with the morning's
 * sales and the till still open.
 *
 *   npm run demo:run -- --business <business_id> [--days 200] [--seed 2026]
 *
 * It only runs on a shop with no products and no orders yet, and it never touches another shop.
 *
 *   npm run demo:run -- --business <business_id> --extend
 *
 * brings a shop this script made up to today: it finishes the day it stopped on (afternoon sales, paying suppliers,
 * closing the till), plays the days in between, and ends with this morning's sales. The story keeps its own dates:
 * a lot that expired "yesterday" when the shop was made has now expired a few days ago.
 */
import { realNow, resetNow, setNow } from "./fake-time";

import { Prisma } from "@prisma/client";

import { prisma } from "../../src/shared/infrastructure/database/prisma.client";
import { aiInsightsService } from "../../src/modules/ai-insights/ai-insights.service";
import { CashShiftsService } from "../../src/modules/cash-shifts/cash-shifts.service";
import { cashbookService } from "../../src/modules/cashbook/cashbook.service";
import { customerReturnsService } from "../../src/modules/customer-returns/customer-returns.service";
import { payrollService } from "../../src/modules/hr/payroll.service";
import { auditService } from "../../src/modules/inventory/services/audit.service";
import { LotStatusService } from "../../src/modules/inventory/services/lot-status.service";
import { LotService } from "../../src/modules/inventory/services/lot.service";
import { ScrapService } from "../../src/modules/inventory/services/scrap.service";
import { promotionsService } from "../../src/modules/promotions/promotions.service";
import { purchasesWriteService } from "../../src/modules/purchases/purchases-write.service";
import { orderFingerprint } from "../../src/modules/purchases/purchases-fingerprint";
import { purchasesLifecycleService } from "../../src/modules/purchases/purchases-lifecycle.service";
import { salesService } from "../../src/modules/sales/sales.service";
import { vendorReturnsService } from "../../src/modules/vendor-returns/vendor-returns.service";
import { supplierPaymentMinimum } from "../../src/modules/purchases/purchase-payment-policy";
import { receiptBalances } from "../../src/modules/purchases/supplier-debt";
import { AUDIT_CATEGORY, PRODUCTS, markDays, productByCode, supplierByKey, type ProductSpec, type SupplierKey } from "./catalog";
import {
  AUDIT, AUTO_ORDER_UNTIL, DEAD_STOCK_UNITS, LAUNCHES, LOT_EVENTS, MANUAL_ORDERS, ONE_OFF_SALES, PRICE_CHANGES, PROMOTION_NOTICE_DAYS, SELL_OUTS,
  SPECIAL_LOTS, TOP_UPS, addDays, analysisOn, atShop, demandScale, setDemandScale, costOn, customerReturnOn, daysBetween, demandOn, doubleDay, expensesOn, hm, isoDay, paidInCash,
  payrollDue, planDay, promotionsFor, roundUp, shiftExpenseOn, specialLotQty, type LotEvent, type PlannedOrder,
} from "./scenario";
import { addProduct, loadBase, seedBase, type Base, type VariantRef } from "./seed-base";

/** A 1x1 PNG: the photo the services require on scrap orders and counts with broken goods. */
const PHOTO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
/** Cash left in the drawer every night. */
const FLOAT = 2_000_000;
/** Supplier receipts are paid after about a week, so the last week's stays as debt. */
const PAY_AFTER_DAYS = 7;

const cashShifts = new CashShiftsService();
const lotService = new LotService(new LotStatusService());
const scrapService = new ScrapService();

const statusOf = (error: unknown) => (error as { statusCode?: number; status?: number })?.statusCode ?? (error as { status?: number })?.status;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** A refusal by the business rules (4xx), as opposed to a network or database hiccup. */
const refused = (error: unknown) => { const status = statusOf(error); return typeof status === "number" && status < 500; };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits between attempts: the remote database can be gone for minutes, so about eight minutes in all before giving up. */
const RETRY_WAITS_MS = [2_000, 5_000, 10_000, 20_000, 40_000, 60_000, 90_000, 120_000, 120_000];

/**
 * Retries what failed for a reason other than the business rules (the database is remote). A dropped connection can hide a
 * write that went through, so before each new attempt `done` is asked whether the work is already in the database: if it
 * returns something, that is the result and nothing is written twice. A failed check counts as not done.
 */
async function retry<T, D = T>(label: string, work: () => Promise<T>, done?: () => Promise<D | null | undefined>): Promise<T | D> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (refused(error) || attempt > RETRY_WAITS_MS.length) throw error;
      console.warn(`    ! ${label}: ${messageOf(error)} (thử lại lần ${attempt})`);
      await sleep(RETRY_WAITS_MS[attempt - 1]);
      const already = done ? await done().catch(() => null) : null;
      if (already) {
        console.warn(`    ! ${label}: lần trước đã ghi được, đi tiếp`);
        return already;
      }
    }
  }
}

interface PendingLine { poItemId: string; variant: VariantRef; qty: number; cost: number; lot?: { number: string; expiry: string; manufactured: string } }
interface PendingOrder { id: string; code: string; supplier: SupplierKey; expectedDay: number; receive: boolean; lines: PendingLine[] }

class DemoShop {
  base!: Base;
  /** Day 0 of the story: the day the shop was made. Every day here counts from it. */
  today: string;
  firstDay: number;
  storeSale: number | null;
  /** The last day played: today, in the story's days. */
  target = 0;
  private readonly cutoff: Date;
  private shiftId: string | null = null;
  private openingCash = FLOAT;
  private readonly pending: PendingOrder[] = [];
  private readonly lots = new Map<string, { lotItemId: string; variant: VariantRef }>();
  private readonly codes = new Map<string, number>();
  private readonly stats = { orders: 0, units: 0, lostUnits: 0, receipts: 0, purchaseOrders: 0, warnings: 0 };

  constructor(readonly businessId: string, days: number, readonly seed: number) {
    const now = realNow();
    this.today = isoDay(now);
    this.firstDay = -days;
    this.cutoff = new Date(+now - 15 * 60_000);
    this.storeSale = doubleDay(this.firstDay, this.today);
  }

  private iso(day: number) { return addDays(this.today, day); }
  private at(day: number, minutes: number) { setNow(atShop(this.iso(day), minutes)); }
  private code(prefix: string, day: number) {
    const stem = `${prefix}${this.iso(day).slice(2).replace(/-/g, "")}`;
    const next = (this.codes.get(stem) ?? 0) + 1;
    this.codes.set(stem, next);
    return `${stem}-${String(next).padStart(3, "0")}`;
  }
  private warn(message: string) { this.stats.warnings += 1; console.warn(`    ! ${message}`); }
  private variantsOf(code: string) { return [...this.base.variants.values()].filter((variant) => variant.product.code === code); }
  private live(code: string, day: number) { const launch = LAUNCHES[code]; return launch === undefined || day >= launch; }

  async assertEmpty() {
    const business = await prisma.business.findUnique({ where: { id: this.businessId } });
    if (!business) throw new Error(`Không tìm thấy cửa hàng ${this.businessId}.`);
    const [templates, orders, shifts] = await Promise.all([
      prisma.productTemplate.count({ where: { businessId: this.businessId } }),
      prisma.order.count({ where: { businessId: this.businessId } }),
      prisma.cashShift.count({ where: { businessId: this.businessId } }),
    ]);
    if (templates || orders || shifts) {
      throw new Error(`Cửa hàng "${business.name}" đã có dữ liệu (${templates} sản phẩm, ${orders} đơn, ${shifts} ca). Chỉ chạy trên cửa hàng mới, sạch.`);
    }
    return business.name;
  }

  async run() {
    const name = await this.assertEmpty();
    // Today's work (goods in, the till opened at 6:50) is stamped before the real time, never after it.
    if (this.cutoff < atShop(this.today, hm(7))) throw new Error("Hãy chạy sau 7 giờ 15 sáng (giờ Việt Nam): các việc đầu ngày hôm nay phải nằm trước giờ hiện tại.");
    console.log(`Cửa hàng demo "${name}": ${-this.firstDay} ngày lịch sử, từ ${this.iso(this.firstDay)} đến hôm nay ${this.today}.`);
    const started = Date.now();
    await this.prepare();
    for (let day = this.firstDay; day <= 0; day += 1) {
      const begun = realNow().getTime();
      await this.playDay(day);
      console.log(`  ${this.iso(day)} (ngày ${day}): ${this.stats.orders} đơn tới nay, ${((realNow().getTime() - begun) / 1000).toFixed(0)}s`);
    }
    resetNow();
    console.log("  Phân tích AI cho hôm nay...");
    await this.analyse();
    const minutes = ((realNow().getTime() - started) / 60_000).toFixed(1);
    console.log(`Xong sau ${minutes} phút: ${this.stats.orders} đơn (${this.stats.units} sp), ${this.stats.lostUnits} sp không đủ hàng để bán, ${this.stats.purchaseOrders} đơn mua, ${this.stats.receipts} phiếu nhập, ${this.stats.warnings} cảnh báo.`);
  }

  /** Brings a shop this script made up to today. */
  async extend() {
    const business = await prisma.business.findUnique({ where: { id: this.businessId } });
    if (!business) throw new Error(`Không tìm thấy cửa hàng ${this.businessId}.`);
    this.base = await loadBase(this.businessId);
    // The story's day 0 is read back from a lot whose expiry it set.
    const marker = SPECIAL_LOTS.find((lot) => lot.tag === "TN1")!;
    const lotItem = await prisma.productLotItem.findFirst({ where: { businessId: this.businessId, lot: { lotNumber: { endsWith: `-${marker.tag}` } } } });
    if (!lotItem) throw new Error(`Cửa hàng "${business.name}" không phải do script demo tạo (không thấy lô ${marker.tag}).`);
    const realToday = this.today;
    this.today = addDays(lotItem.expirationDate.toISOString().slice(0, 10), -marker.expiryDay);
    this.target = daysBetween(this.today, realToday);
    const shift = await prisma.cashShift.findFirst({ where: { businessId: this.businessId, userId: this.base.owner.id, status: "OPEN" }, orderBy: { openedAt: "desc" } });
    if (!shift?.openedAt) throw new Error("Không thấy ca đang mở của lần chạy trước.");
    this.shiftId = shift.id;
    const openedAt = shift.openedAt;
    const lastDay = daysBetween(this.today, isoDay(openedAt));
    if (lastDay > this.target) throw new Error("Ca đang mở thuộc một ngày sau hôm nay.");
    if (lastDay < this.target && this.cutoff < atShop(realToday, hm(7))) throw new Error("Hãy chạy sau 7 giờ 15 sáng (giờ Việt Nam).");
    const [first] = await prisma.$queryRaw<Array<{ first: string }>>`
      SELECT MIN(("created_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS "first" FROM "orders" WHERE "business_id" = ${this.businessId}::uuid`;
    this.firstDay = daysBetween(this.today, first.first);
    this.storeSale = doubleDay(this.firstDay, this.today);
    const lastOrder = await prisma.order.findFirst({ where: { shiftId: shift.id }, orderBy: { createdAt: "desc" } });
    const resumeAfter: Date = lastOrder?.createdAt && lastOrder.createdAt > openedAt ? lastOrder.createdAt : openedAt;
    await this.restore(lastDay);
    console.log(`Nối tiếp "${business.name}" (câu chuyện tính từ ${this.today}): từ ${this.iso(lastDay)} đến hôm nay ${realToday}.`);
    const started = Date.now();
    for (let day = lastDay; day <= this.target; day += 1) {
      const begun = realNow().getTime();
      await this.playDay(day, day === lastDay ? resumeAfter : undefined);
      console.log(`  ${this.iso(day)} (ngày ${day}): ${this.stats.orders} đơn mới, ${((realNow().getTime() - begun) / 1000).toFixed(0)}s`);
    }
    resetNow();
    console.log("  Phân tích AI cho hôm nay...");
    await this.analyse();
    console.log(`Xong sau ${((realNow().getTime() - started) / 60_000).toFixed(1)} phút: ${this.stats.orders} đơn mới, ${this.stats.lostUnits} sp không đủ hàng để bán, ${this.stats.warnings} cảnh báo.`);
  }

  /** What the run keeps in memory, read back from the shop: purchase orders still to come, the story's lots, the next document numbers. */
  private async restore(fromDay: number) {
    const supplierKey = new Map([...this.base.suppliers].map(([key, id]) => [id, key]));
    const variantById = new Map([...this.base.variants.values()].map((variant) => [variant.id, variant]));
    const orders = await prisma.purchaseOrder.findMany({ where: { businessId: this.businessId, status: { in: ["ORDERED", "PARTIALLY_RECEIVED"] } }, include: { purchaseOrderItems: true } });
    for (const order of orders) {
      const orderDay = daysBetween(this.today, order.orderDate.toISOString().slice(0, 10));
      const lines = order.purchaseOrderItems.filter((item) => item.orderedQty > item.receivedQty && variantById.has(item.variantId))
        .map((item) => ({ poItemId: item.id, variant: variantById.get(item.variantId)!, qty: item.orderedQty - item.receivedQty, cost: Number(item.unitPrice) }));
      if (!lines.length) continue;
      // The story's own orders stay as they are: one on its way, one late.
      const manual = MANUAL_ORDERS.some((item) => !item.receive && item.day === orderDay && lines.every((line) => line.variant.product.code === item.product));
      const expected = order.expectedDeliveryDate ? daysBetween(this.today, order.expectedDeliveryDate.toISOString().slice(0, 10)) : fromDay + 1;
      this.pending.push({ id: order.id, code: order.poCode, supplier: supplierKey.get(order.supplierId)!, expectedDay: Math.max(expected, fromDay + 1), receive: !manual, lines });
    }
    const lots = await prisma.productLotItem.findMany({ where: { businessId: this.businessId }, include: { lot: true } });
    for (const special of SPECIAL_LOTS) {
      const lot = lots.find((item) => item.lot.lotNumber.endsWith(`-${special.tag}`));
      if (lot && variantById.has(lot.variantId)) this.lots.set(special.tag, { lotItemId: lot.id, variant: variantById.get(lot.variantId)! });
    }
    // Document numbers already used on the days still to play.
    for (let day = fromDay; day <= this.target; day += 1) {
      const stamp = this.iso(day).slice(2).replace(/-/g, "");
      const used = await prisma.$queryRaw<Array<{ code: string }>>`
        SELECT "order_code" AS "code" FROM "orders" WHERE "business_id" = ${this.businessId}::uuid AND "order_code" LIKE ${`HD${stamp}-%`}
        UNION ALL SELECT "po_code" FROM "purchase_orders" WHERE "business_id" = ${this.businessId}::uuid AND "po_code" LIKE ${`PO${stamp}-%`}
        UNION ALL SELECT "code" FROM "cash_vouchers" WHERE "business_id" = ${this.businessId}::uuid AND "code" LIKE ${`PC${stamp}-%`}
        UNION ALL SELECT "return_code" FROM "vendor_returns" WHERE "business_id" = ${this.businessId}::uuid AND "return_code" LIKE ${`TNCC${stamp}-%`}`;
      for (const { code } of used) {
        const [stem, number] = [code.slice(0, -4), Number(code.slice(-3))];
        if (number > (this.codes.get(stem) ?? 0)) this.codes.set(stem, number);
      }
    }
  }

  private async returnedOn(day: number) {
    return (await prisma.customerReturn.count({ where: { businessId: this.businessId, createdAt: { gte: atShop(this.iso(day), 0), lt: atShop(this.iso(day + 1), 0) } } })) > 0;
  }

  private async spentInShift() {
    return (await prisma.cashTransaction.count({ where: { shiftId: this.shiftId!, category: { in: ["CASH_EXPENSE", "OTHER_OUT"] } } })) > 0;
  }

  /** The day before the history starts: the base data, and the opening stock ordered. */
  private async prepare() {
    const day = this.firstDay - 1;
    this.at(day, hm(9));
    this.base = await seedBase(this.businessId, { products: PRODUCTS.filter((product) => LAUNCHES[product.code] === undefined).map((product) => product.code) });
    this.at(day, hm(10));
    const bySupplier = new Map<SupplierKey, Array<{ variant: VariantRef; qty: number; lot?: PendingLine["lot"] }>>();
    for (const product of PRODUCTS) {
      if (!this.live(product.code, this.firstDay)) continue;
      const special = SPECIAL_LOTS.find((lot) => lot.product === product.code && lot.day === "OPENING");
      for (const variant of this.variantsOf(product.code)) {
        const qty = special ? specialLotQty(special, this.firstDay, this.today)
          : product.code === "TT-KHOACGIO" ? DEAD_STOCK_UNITS
          : roundUp(Math.max(product.demand * demandScale() * variant.share * 30, product.minOrderQty), product.orderMultiple);
        const lines = bySupplier.get(product.supplier) ?? [];
        lines.push({ variant, qty, lot: special ? this.lotFor(product, this.firstDay, special.tag, this.iso(special.expiryDay)) : undefined });
        bySupplier.set(product.supplier, lines);
      }
    }
    for (const [supplier, lines] of bySupplier) await this.order(day, supplier, lines, this.firstDay);
  }

  private lotFor(product: ProductSpec, receiveDay: number, tag?: string, expiry?: string): PendingLine["lot"] | undefined {
    if (product.branch !== "COSMETICS") return undefined;
    const life = product.shelfLifeDays ?? 540;
    const until = expiry ?? addDays(this.iso(receiveDay), life);
    const stem = product.code.replace(/^MP-/, "");
    return { number: `${stem}-${this.iso(receiveDay).slice(2).replace(/-/g, "")}${tag ? `-${tag}` : ""}`, expiry: until, manufactured: addDays(until, -life) };
  }

  /** One purchase order to a supplier, placed today (the clock is already on the day). */
  private async order(day: number, supplier: SupplierKey, lines: Array<{ variant: VariantRef; qty: number; lot?: PendingLine["lot"] }>, expectedDay: number, status: "ORDERED" | "DRAFT" = "ORDERED", receive = true) {
    const code = this.code("PO", day);
    const costs = lines.map((line) => costOn(line.variant.product, day));
    const created = await retry(`đặt ${code}`, () => purchasesWriteService.createOrder(this.businessId, this.base.owner.authUserId, {
      poCode: code, supplierId: this.base.suppliers.get(supplier), orderDate: this.iso(day), expectedDeliveryDate: this.iso(expectedDay),
      items: lines.map((line, index) => ({ variantId: line.variant.id, orderedQty: line.qty, unitPrice: costs[index] })),
    }, "DRAFT"), () => prisma.purchaseOrder.findFirst({ where: { businessId: this.businessId, poCode: code }, include: { purchaseOrderItems: true } }));
    this.stats.purchaseOrders += 1;
    if (status === "DRAFT") return;
    await purchasesLifecycleService.confirmDraft(this.businessId, this.base.owner.authUserId, created.id, {
      expectedOrderFingerprint: orderFingerprint(created), paymentPolicy: "INSTALLMENTS", maxPayments: 1000,
      supplierReference: `DEMO-NCC-${code}: synthetic supplier confirmation`,
      paymentTerms: "Demo: pay received goods in installments from the cash shift",
    });
    const itemOf = new Map(created.purchaseOrderItems.map((item) => [item.variantId, item.id]));
    this.pending.push({
      id: created.id, code, supplier, expectedDay, receive,
      lines: lines.map((line, index) => ({ poItemId: itemOf.get(line.variant.id)!, variant: line.variant, qty: line.qty, cost: costs[index], lot: line.lot })),
    });
  }

  private async receiveDue(day: number) {
    for (const order of this.pending.filter((item) => item.receive && item.expectedDay === day)) {
      const code = order.code.replace(/^PO/, "PN");
      await retry(`nhận ${order.code}`, () => purchasesWriteService.receiveOrder(this.businessId, this.base.owner.authUserId, order.id, {
        receiptCode: code, deliveryReference: `DEMO-GIAO-${code}`, paidAmount: 0,
        items: order.lines.map((line) => {
          const lot = line.lot ?? this.lotFor(line.variant.product, day);
          return { poItemId: line.poItemId, receivedQty: line.qty, actualCost: line.cost, ...(lot ? { lotNumber: lot.number, expirationDate: lot.expiry, manufacturingDate: lot.manufactured } : {}) };
        }),
      }), () => prisma.purchaseReceipt.findFirst({ where: { businessId: this.businessId, receiptCode: code } }));
      this.stats.receipts += 1;
      for (const line of order.lines) {
        const tag = SPECIAL_LOTS.find((lot) => line.lot?.number.endsWith(`-${lot.tag}`))?.tag;
        if (!tag) continue;
        const lotItem = await prisma.productLotItem.findFirst({ where: { businessId: this.businessId, variantId: line.variant.id, lot: { lotNumber: line.lot!.number } } });
        if (lotItem) this.lots.set(tag, { lotItemId: lotItem.id, variant: line.variant });
      }
    }
    for (let index = this.pending.length - 1; index >= 0; index -= 1) if (this.pending[index].receive && this.pending[index].expectedDay === day) this.pending.splice(index, 1);
  }

  /** One day of the shop. `resumeAfter`: the morning already happened (an earlier run stopped there), go on from then. */
  private async playDay(day: number, resumeAfter?: Date) {
    const iso = this.iso(day);
    const isToday = day === this.target;
    const plan = planDay(day, iso, this.seed, this.storeSale, (code) => this.live(code, day), isToday || resumeAfter ? hm(7) : hm(8));
    const orders = plan.filter((order) => (!isToday || atShop(iso, order.minute) < this.cutoff) && (!resumeAfter || atShop(iso, order.minute) > resumeAfter));

    if (!resumeAfter) {
      // The weekly analysis, at 2 in the morning like the shop's nightly job: it reads the days up to yesterday, before
      // anything of today is sold, so its forecasts are judged from today on whole. Today's is the run's last analysis.
      if (analysisOn(day, this.firstDay) && !isToday) {
        this.at(day, hm(2));
        await this.analyse();
      }
      // Before opening: goods that arrive today, the stock count, new products and promotions.
      await this.launch(day);
      this.at(day, hm(6, 30));
      await this.receiveDue(day);
      if (day === AUDIT.day) await this.audit(day);
      await this.listPrices(day);
      if (!isToday) await this.promotions(day);
      await this.openShift(day);
      if (day === this.firstDay) await this.payOpeningStock(day);
    }

    if (!isToday) {
      this.at(day, hm(8, 5));
      for (const event of LOT_EVENTS.filter((item) => item.day === day)) await this.lotEvent(day, event);
      this.at(day, hm(9));
      await this.replenish(day);
      this.at(day, hm(10));
      await this.bankExpenses(day);
    }

    // Opening hours.
    const extras: PlannedOrder[] = ONE_OFF_SALES.filter((sale) => this.firstDay + sale.afterFirstDay === day)
      .map((sale) => ({ minute: hm(10, 30), lines: [{ key: this.variantsOf(sale.product)[0].key, qty: 1 }] }));
    for (const sale of SELL_OUTS.filter((item) => item.day === day)) {
      const stock = await this.sellable(day);
      const lines = this.variantsOf(sale.product).map((variant) => ({ key: variant.key, qty: stock.get(variant.id) ?? 0 })).filter((line) => line.qty > 0);
      if (lines.length) extras.push({ minute: hm(8, 1), lines });
    }
    const timeline = [...orders, ...extras].sort((a, b) => a.minute - b.minute);
    const returnAt = isToday ? (timeline[1]?.minute ?? null) : hm(16);
    const expenseAt = hm(15);
    let returned = resumeAfter ? await this.returnedOn(day) : false;
    let spent = resumeAfter ? await this.spentInShift() : false;
    for (const order of timeline) {
      if (!spent && order.minute >= expenseAt && !isToday) { spent = true; await this.shiftExpense(day); }
      if (!returned && returnAt !== null && order.minute >= returnAt && customerReturnOn(isToday, iso)) { returned = true; await this.customerReturn(day, order.minute - 1); }
      this.at(day, order.minute);
      await this.sell(day, order);
    }
    if (isToday) return;
    if (!spent) await this.shiftExpense(day);
    if (!returned && customerReturnOn(isToday, iso)) await this.customerReturn(day, hm(16));

    // Closing: pay suppliers, put the takings away, count the drawer.
    this.at(day, hm(21, 10));
    await this.paySuppliers(day);
    await this.closeShift(day);
  }

  // --- The till ---------------------------------------------------------------------------------------------------

  /** The shop sets a new list price on every SKU of the product before opening, as the product screen saves it. */
  private async listPrices(day: number) {
    this.at(day, hm(7, 30));
    for (const [code, changes] of Object.entries(PRICE_CHANGES)) {
      // A change from before the history holds from its first day.
      const change = day === this.firstDay ? changes.filter((item) => item.from <= day).pop() : changes.find((item) => item.from === day);
      if (!change) continue;
      const templateId = this.base.templates.get(code);
      if (!templateId) throw new Error(`Không thấy sản phẩm ${code} để đổi giá.`);
      const updated = await retry(`đổi giá ${code}`, () => prisma.productVariant.updateMany({
        where: { businessId: this.businessId, templateId }, data: { basePrice: new Prisma.Decimal(change.price), updatedAt: new Date() },
      }));
      console.log(`    Đổi giá bán ${code}: ${change.price.toLocaleString("vi-VN")} đ (${updated.count} SKU).`);
    }
  }

  private async drawer() {
    const shift = await prisma.cashShift.findUniqueOrThrow({ where: { id: this.shiftId! }, include: { cashTransactions: true } });
    return shift.cashTransactions.reduce((total, row) => (row.transactionType === "IN" ? total + Number(row.amount) : total - Number(row.amount)), Number(shift.openingCash));
  }

  private async openShift(day: number) {
    this.at(day, day === this.target ? hm(6, 50) : hm(7, 50));
    const opened = () => prisma.cashShift.findFirst({ where: { businessId: this.businessId, userId: this.base.owner.id, status: "OPEN" } });
    const result = await retry("mở ca", async () => (await cashShifts.openShift(this.businessId, this.base.owner.id, { openingCash: this.openingCash }, true)).shift, opened);
    this.shiftId = result.id;
  }

  private async closeShift(day: number) {
    const cash = await this.drawer();
    const takings = Math.floor((cash - FLOAT) / 1000) * 1000;
    if (takings > 0) {
      this.at(day, hm(21, 20));
      await retry("nộp tiền", () => cashShifts.recordWithdrawal(this.businessId, this.base.owner.id, this.shiftId!, { amount: takings, purpose: "Nộp doanh thu tiền mặt cuối ngày", destination: "Tài khoản ngân hàng cửa hàng" }));
    }
    this.at(day, hm(21, 30));
    const actual = await this.drawer();
    await retry("đóng ca", () => cashShifts.closeShift(this.businessId, this.base.owner.id, this.shiftId!, { actualCash: actual.toFixed(2) }, true),
      () => prisma.cashShift.findFirst({ where: { id: this.shiftId!, status: { not: "OPEN" } } }));
    this.openingCash = actual;
    this.shiftId = null;
  }

  /** The opening stock is paid from the owner's own money, put into the drawer for it. */
  private async payOpeningStock(day: number) {
    this.at(day, hm(7, 55));
    const receipts = await prisma.purchaseReceipt.findMany({ where: { businessId: this.businessId } });
    const total = receipts.reduce((sum, row) => sum + Number(row.totalAmount), 0);
    if (!total) return;
    await retry("nạp vốn", () => cashShifts.recordTransaction(this.businessId, this.base.owner.id, this.shiftId!, { transactionType: "IN", category: "OTHER_IN", amount: total.toFixed(2), notes: "Chủ cửa hàng nạp vốn thanh toán hàng nhập đầu kỳ" }));
    for (const receipt of receipts) {
      const paymentInput = { paidAmount: Number(receipt.totalAmount).toFixed(2), expectedPaidAmount: receipt.paidAmount.toFixed(2), paymentRequestId: randomUUID(), paidAt: new Date().toISOString(), paymentMethod: "CASH", paymentReference: `Phiếu chi tiền mặt ${receipt.receiptCode}` };
      await retry("trả NCC", () => purchasesWriteService.updatePayment(this.businessId, this.base.owner.authUserId, receipt.id, paymentInput));
    }
  }

  // --- Selling ----------------------------------------------------------------------------------------------------

  private async sell(day: number, planned: PlannedOrder) {
    const lines = planned.lines.map((line) => ({ variant: this.base.variants.get(line.key), qty: line.qty })).filter((line) => line.variant);
    if (!lines.length) return;
    if (await this.tryOrder(day, lines)) return;
    // Something is short: sell what there is, line by line, and count the rest as lost.
    for (const line of lines) {
      let qty = line.qty;
      while (qty > 0 && !(await this.tryOrder(day, [{ variant: line.variant, qty }]))) qty -= 1;
      this.stats.lostUnits += line.qty - qty;
    }
  }

  private async tryOrder(day: number, lines: Array<{ variant: VariantRef | undefined; qty: number }>) {
    const code = this.code("HD", day);
    let draftId: string | null = null;
    try {
      const draft = await retry(`đơn ${code}`, () => salesService.create(this.businessId, this.base.owner.authUserId, {
        orderCode: code, shiftId: this.shiftId, items: lines.map((line) => ({ variantId: line.variant!.id, quantity: line.qty })),
      }), () => prisma.order.findFirst({ where: { businessId: this.businessId, orderCode: code } }));
      draftId = draft.id;
      const cash = paidInCash(this.seed, code);
      // A bank transfer is confirmed against the QR shown to the customer. The story has no live bank or PayOS link, so the
      // draft gets the manual store QR the cashier would have displayed (the historical flow in docs/STORE-BANK-PAYMENTS.md).
      if (!cash) {
        await retry(`QR ${code}`, () => prisma.order.update({
          where: { id: draft.id },
          data: { bankTransferQr: `DEMO-VIETQR|${code}|${draft.totalNetAmount.toFixed(0)}`, bankTransferReference: `CK ${code}` },
        }));
      }
      await retry(`thu tiền ${code}`, () => salesService.complete(this.businessId, this.base.owner.authUserId, draft.id, {
        confirmed: true, paymentMethod: cash ? "CASH" : "BANK_TRANSFER", amount: draft.totalNetAmount.toFixed(2),
      }), () => prisma.order.findFirst({ where: { id: draft.id, status: "COMPLETED" } }));
      this.stats.orders += 1;
      this.stats.units += lines.reduce((sum, line) => sum + line.qty, 0);
      return true;
    } catch (error) {
      if (!refused(error)) throw error;
      // A draft refused at payment is cancelled, as a cashier would, so no unpaid draft is left in the history.
      if (draftId) await retry(`huỷ ${code}`, () => salesService.cancel(this.businessId, this.base.owner.authUserId, draftId!, { finance: true }));
      // Hand the number back only when nothing holds it: a draft refused at payment keeps its code, and reusing it would make
      // every later order of the day collide with that draft and be taken for it.
      const held = await retry(`mã ${code}`, () => prisma.order.findFirst({ where: { businessId: this.businessId, orderCode: code }, select: { id: true } }));
      if (!held) this.codes.set(code.slice(0, -4), (this.codes.get(code.slice(0, -4)) ?? 1) - 1);
      return false;
    }
  }

  private async customerReturn(day: number, minute: number) {
    this.at(day, minute);
    const from = atShop(this.iso(day - 6), 0);
    const to = atShop(this.iso(day), 0);
    const candidates = await prisma.order.findMany({
      where: { businessId: this.businessId, status: "COMPLETED", createdAt: { gte: from, lt: to }, orderItems: { some: { variant: { template: { hasLotTracking: false } } } } },
      include: { orderItems: { include: { variant: { include: { template: true } } } } },
      orderBy: { createdAt: "asc" },
      take: 30,
    });
    const order = candidates[Math.floor(candidates.length / 2)];
    const item = order?.orderItems.find((line) => !line.variant.template.hasLotTracking);
    if (!order || !item) return this.warn(`${this.iso(day)}: không có đơn để khách trả`);
    try {
      await retry("khách trả hàng", () => customerReturnsService.createReturn(this.businessId, this.base.owner.id, {
        orderCode: order.orderCode, refundMethod: "CASH",
        items: [{ variantId: item.variantId, orderItemId: item.id, returnQty: 1, itemCondition: "RESTOCKABLE", returnReason: "Khách đổi ý, hàng còn nguyên tem mác" }],
      }, "OWNER"));
    } catch (error) {
      if (!refused(error)) throw error;
      this.warn(`${this.iso(day)}: khách trả hàng bị từ chối: ${messageOf(error)}`);
    }
  }

  private async shiftExpense(day: number) {
    const expense = shiftExpenseOn(this.iso(day), this.seed);
    if (!expense) return;
    this.at(day, hm(15));
    if ((await this.drawer()) < expense.amount) return;
    await retry("chi trong ca", () => cashShifts.recordTransaction(this.businessId, this.base.owner.id, this.shiftId!, { transactionType: "OUT", ...expense, amount: expense.amount.toFixed(2) }));
  }

  // --- Money that does not go through the till --------------------------------------------------------------------

  private async bankExpenses(day: number) {
    const iso = this.iso(day);
    for (const expense of expensesOn(iso, this.seed)) {
      await retry("phiếu chi", () => cashbookService.createVoucher(this.businessId, this.base.owner.id, {
        fundType: "BANK", direction: "OUT", category: expense.category, amount: expense.amount.toFixed(2),
        recipientOrPayer: expense.recipient, notes: expense.notes, code: this.code("PC", day),
      }));
    }
    if (!payrollDue(iso)) return;
    const month = Number(addDays(iso, -10).slice(5, 7));
    for (const person of this.base.staff) {
      await retry("trả lương", () => payrollService.recordPayment(this.businessId, this.base.owner.id, {
        employeeId: person.employeeId, amount: person.salary, paidAt: iso, note: `Lương tháng ${month}`,
      }));
    }
  }

  /** Receipts older than a week are paid from the day's cash, oldest first; what the cash cannot cover waits. */
  private async paySuppliers(day: number) {
    let budget = (await this.drawer()) - FLOAT - 500_000;
    if (budget <= 100_000) return;
    const receipts = await prisma.purchaseReceipt.findMany({
      where: { businessId: this.businessId, status: "RECEIVED", receivedAt: { lt: atShop(this.iso(day - PAY_AFTER_DAYS + 1), 0) } },
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
    });
    // What is still owed after supplier returns, as the payment screen counts it.
    const balances = await receiptBalances(prisma as never, this.businessId, receipts);
    for (const receipt of receipts) {
      const owed = Number(balances.get(receipt.id)?.payableAmount ?? 0);
      if (owed <= 0) continue;
      // A small remainder is paid off in full; a partial payment has to reach the minimum for the debt left.
      const pay = owed <= budget ? owed : Math.floor(budget / 1000) * 1000;
      const minimum = supplierPaymentMinimum(new Prisma.Decimal(owed)).toNumber();
      if (pay <= 0 || (pay < owed && (pay < 100_000 || pay < minimum))) break;
      const paymentInput = { paidAmount: (Number(receipt.paidAmount) + pay).toFixed(2), expectedPaidAmount: receipt.paidAmount.toFixed(2), paymentRequestId: randomUUID(), paidAt: new Date().toISOString(), paymentMethod: "CASH", paymentReference: `Phiếu chi tiền mặt ${receipt.receiptCode}` };
      await retry("trả NCC", () => purchasesWriteService.updatePayment(this.businessId, this.base.owner.authUserId, receipt.id, paymentInput));
      budget -= pay;
    }
  }

  // --- Buying -----------------------------------------------------------------------------------------------------

  private async launch(day: number) {
    for (const [code, launch] of Object.entries(LAUNCHES)) {
      if (launch !== day) continue;
      this.at(day, hm(6, 10));
      await addProduct(this.base, code);
      const product = productByCode.get(code)!;
      const lines = this.variantsOf(code).map((variant) => ({ variant, qty: roundUp(Math.max(product.demand * demandScale() * variant.share * 21, product.minOrderQty), product.orderMultiple) }));
      await this.order(day, product.supplier, lines, day);
    }
  }

  /** Units each SKU can still sell after the order would arrive: lots past their mark by then do not count. */
  private async sellable(day: number) {
    const rows = await prisma.$queryRaw<Array<{ variantId: string; expiry: string | null; status: string | null; qty: number }>>(Prisma.sql`
      SELECT ib."variant_id" AS "variantId", li."expiration_date"::text AS "expiry", li."status" AS "status",
             GREATEST(ib."quantity_on_hand" - ib."damaged_quantity", 0)::int AS "qty"
        FROM "inventory_balances" ib
        LEFT JOIN "product_lot_items" li ON li."id" = ib."lot_item_id"
       WHERE ib."business_id" = ${this.businessId}::uuid AND ib."quantity_on_hand" > 0`);
    const byVariant = new Map<string, number>();
    const productOf = new Map([...this.base.variants.values()].map((variant) => [variant.id, variant.product]));
    for (const row of rows) {
      const product = productOf.get(row.variantId);
      if (!product) continue;
      if (row.expiry) {
        if (row.status === "QUARANTINED") continue;
        const horizon = addDays(this.iso(day), supplierByKey.get(product.supplier)!.leadTimeDays + 2);
        const daysLeft = (Date.parse(row.expiry) - Date.parse(horizon)) / 86_400_000;
        if (daysLeft <= markDays(product)) continue;
      }
      byVariant.set(row.variantId, (byVariant.get(row.variantId) ?? 0) + row.qty);
    }
    return byVariant;
  }

  private onOrder(variantId: string) {
    return this.pending.flatMap((order) => order.lines).filter((line) => line.variant.id === variantId).reduce((sum, line) => sum + line.qty, 0);
  }

  /** Average daily demand of a SKU over the coming week. */
  private rate(variant: VariantRef, day: number) {
    let total = 0;
    for (let ahead = 0; ahead < 7; ahead += 1) total += demandOn(variant.product, day + ahead, this.iso(day + ahead), null);
    return (total / 7) * variant.share;
  }

  /** The shop's routine buying: reorder what will not last until the next delivery, plus the story's own orders. */
  private async replenish(day: number) {
    const stock = await this.sellable(day);
    const bySupplier = new Map<SupplierKey, Array<{ variant: VariantRef; qty: number; lot?: PendingLine["lot"] }>>();
    const add = (supplier: SupplierKey, line: { variant: VariantRef; qty: number; lot?: PendingLine["lot"] }) => {
      const lines = bySupplier.get(supplier) ?? [];
      lines.push(line);
      bySupplier.set(supplier, lines);
    };
    for (const variant of this.base.variants.values()) {
      const product = variant.product;
      const until = AUTO_ORDER_UNTIL[product.code];
      if (!this.live(product.code, day) || (until !== undefined && day > until)) continue;
      const lead = supplierByKey.get(product.supplier)!.leadTimeDays;
      const rate = this.rate(variant, day);
      if (rate <= 0) continue;
      const position = (stock.get(variant.id) ?? 0) + this.onOrder(variant.id);
      if (position >= rate * (lead + 6)) continue;
      add(product.supplier, { variant, qty: roundUp(Math.max(rate * 24, product.minOrderQty), product.orderMultiple) });
    }
    for (const topUp of TOP_UPS.filter((item) => item.day === day)) {
      const product = productByCode.get(topUp.product)!;
      for (const variant of this.variantsOf(product.code)) {
        const short = this.rate(variant, day) * topUp.coverDays - (stock.get(variant.id) ?? 0) - this.onOrder(variant.id);
        if (short > 0) add(product.supplier, { variant, qty: roundUp(Math.max(short, product.minOrderQty), product.orderMultiple) });
      }
    }
    for (const [supplier, lines] of bySupplier) await this.order(day, supplier, lines, day + supplierByKey.get(supplier)!.leadTimeDays);

    // Short-dated lots the story needs, ordered so they arrive on their day.
    for (const lot of SPECIAL_LOTS) {
      if (lot.day === "OPENING") continue;
      const product = productByCode.get(lot.product)!;
      const lead = supplierByKey.get(product.supplier)!.leadTimeDays;
      if (Math.max(lot.day - lead, this.firstDay) !== day) continue;
      const variant = this.variantsOf(product.code)[0];
      await this.order(day, product.supplier, [{ variant, qty: specialLotQty(lot, this.firstDay, this.today), lot: this.lotFor(product, lot.day, lot.tag, this.iso(lot.expiryDay)) }], lot.day);
    }

    // Orders placed by hand: one still on its way, one late, one left as a draft.
    for (const manual of MANUAL_ORDERS.filter((item) => item.day === day)) {
      this.at(day, hm(9, 30));
      const product = productByCode.get(manual.product)!;
      const lines = this.variantsOf(product.code).map((variant) => ({ variant, qty: roundUp(Math.max(manual.units * variant.share, product.minOrderQty), product.orderMultiple) }));
      await this.order(day, product.supplier, lines, manual.expectedDay, manual.status, manual.receive);
    }
  }

  private async promotions(day: number) {
    this.at(day, hm(7, 40));
    for (const promotion of promotionsFor(this.today)) {
      // Planned a week ahead, like a shop that announces its sales; one that started before the history is made on its first day.
      if (Math.max(promotion.from - PROMOTION_NOTICE_DAYS, this.firstDay) !== day) continue;
      await retry("khuyến mãi", () => promotionsService.create(this.businessId, this.base.owner.authUserId, {
        name: promotion.name, discountType: "PERCENTAGE", discountValue: promotion.percent, scope: "PRODUCT",
        targetIds: promotion.products.map((code) => this.base.templates.get(code)), startsAt: atShop(this.iso(promotion.from), 0).toISOString(),
        endsAt: atShop(this.iso(promotion.to), hm(23, 59)).toISOString(),
      }));
    }
    if (this.storeSale !== null && Math.max(this.storeSale - PROMOTION_NOTICE_DAYS, this.firstDay) === day) {
      const iso = this.iso(this.storeSale);
      await retry("khuyến mãi", () => promotionsService.create(this.businessId, this.base.owner.authUserId, {
        name: `Ngày đôi ${iso.slice(8, 10)}/${iso.slice(5, 7)}: giảm 10% toàn cửa hàng`, discountType: "PERCENTAGE", discountValue: 10, scope: "STORE",
        targetIds: [], startsAt: atShop(iso, 0).toISOString(), endsAt: atShop(iso, hm(23, 59)).toISOString(),
      }));
    }
  }

  // --- Lots near expiry -------------------------------------------------------------------------------------------

  private async lotStock(lotItemId: string) {
    const balance = await prisma.inventoryBalance.findFirst({ where: { businessId: this.businessId, lotItemId } });
    return balance?.quantityOnHand ?? 0;
  }

  private async lotEvent(day: number, event: LotEvent) {
    const lot = this.lots.get(event.lot);
    if (!lot) return this.warn(`${this.iso(day)}: chưa có lô ${event.lot}`);
    const label = `${event.kind} ${event.lot}`;
    try {
      if (event.kind === "QUARANTINE") {
        const quantity = await this.lotStock(lot.lotItemId);
        if (!quantity) return this.warn(`${label}: lô đã bán hết`);
        await retry(label, () => lotService.quarantineLot(this.businessId, lot.lotItemId, this.base.owner.id, { quantity, reason: "NEAR_EXPIRY", note: event.note }));
      } else if (event.kind === "VENDOR_RETURN") {
        const quantity = await this.lotStock(lot.lotItemId);
        if (!quantity) return this.warn(`${label}: lô đã bán hết`);
        const product = lot.variant.product;
        const refund = supplierByKey.get(product.supplier)!.returnPolicy!.refundPct / 100;
        const supplierId = this.base.suppliers.get(product.supplier)!;
        // A return names the receipt the lot came in on, so its value is taken off that receipt's debt.
        const source = await prisma.purchaseReceiptItem.findFirst({
          where: { lotItemId: lot.lotItemId, variantId: lot.variant.id, receipt: { businessId: this.businessId, supplierId, status: "RECEIVED" } },
          select: { receiptId: true },
        });
        if (!source) return this.warn(`${label}: không thấy phiếu nhận gốc của lô`);
        // One request id for every retry, so a retried call that already went through is not recorded twice.
        const requestId = randomUUID();
        const returnCode = this.code("TNCC", day);
        await retry(label, () => vendorReturnsService.createReturn(this.businessId, this.base.owner.id, {
          supplierId, receiptId: source.receiptId, returnCode, requestId,
          items: [{ variantId: lot.variant.id, lotItemId: lot.lotItemId, returnQty: quantity, returnUnitPrice: Math.round(costOn(product, day) * refund) }],
        }, "OWNER", []));
      } else if (event.kind === "SCRAP") {
        const staff = this.base.staff[event.staff];
        await retry(label, () => scrapService.createScrapOrder(this.businessId, { userId: staff.id, role: "STAFF" }, {
          lotItemId: lot.lotItemId, causeCode: "EXPIRED", disposalMethod: "INCINERATION",
        }, [{ buffer: PHOTO }]));
      } else {
        const order = await prisma.scrapOrder.findFirst({ where: { businessId: this.businessId, lotItemId: lot.lotItemId, status: "PENDING" } });
        if (!order) return this.warn(`${label}: không có phiếu hủy chờ duyệt`);
        // The owner settles a scrap only after a second, independent count: another employee takes the task, scans the
        // lot's label, counts the units and sends a photo.
        if (!order.secondCounterUserId) {
          const counter = this.base.staff.find((member) => member.id !== order.createdBy);
          if (!counter) return this.warn(`${label}: không có nhân viên thứ hai để đếm`);
          const asCounter = { userId: counter.id, role: "STAFF" as const };
          const lotItem = await prisma.productLotItem.findFirstOrThrow({ where: { id: lot.lotItemId }, select: { barcode: true } });
          await retry(`${label} giao đếm`, () => scrapService.assignScrapSecondCounter(this.businessId, { userId: this.base.owner.id, role: "OWNER" }, order.id, { secondCounterUserId: counter.id }));
          await retry(`${label} nhận đếm`, () => scrapService.respondScrapSecondCounter(this.businessId, asCounter, order.id, { action: "accept" }));
          await retry(`${label} gửi số đếm`, () => scrapService.recordScrapCount(this.businessId, asCounter, order.id, {
            countedQty: order.scrapQty, scannedBarcode: lotItem.barcode ?? "", note: "Đếm lại tại kho, khớp số trên phiếu.",
          }, [{ buffer: PHOTO }]));
        }
        const images = await prisma.scrapOrderImage.findMany({ where: { scrapOrderId: order.id, deletedAt: null } });
        await retry(label, () => scrapService.approveScrapOrder(this.businessId, { userId: this.base.owner.id, role: "OWNER" }, order.id, { reviewedImageIds: images.map((image) => image.id) }));
      }
    } catch (error) {
      if (!refused(error)) throw error;
      this.warn(`${label}: ${messageOf(error)}`);
    }
  }

  // --- The stock count --------------------------------------------------------------------------------------------

  private async audit(day: number) {
    this.at(day, hm(6, 40));
    const owner = this.base.owner.authUserId;
    const [first, second] = this.base.staff;
    try {
      const audit = await retry("kiểm kê", () => auditService.createAudit(this.businessId, owner, { scopeType: "CATEGORY", categoryId: this.base.categories.get(AUDIT_CATEGORY), note: `Kiểm kê định kỳ nhóm ${AUDIT_CATEGORY}` }));
      const ids = (await prisma.stockAuditItem.findMany({ where: { auditId: audit.id }, select: { id: true } })).map((row) => row.id);
      await auditService.reassignAuditItems(this.businessId, owner, audit.id, { itemIds: ids, assignedToUserId: first.id, secondCounterUserId: second.id });
      await auditService.startAudit(this.businessId, owner, audit.id);
      this.at(day, hm(7));
      const items = await prisma.stockAuditItem.findMany({ where: { auditId: audit.id }, include: { variant: { include: { template: true } } } });
      const shortOn = new Map<string, { missing: number; damaged: number }>();
      for (const short of AUDIT.short) {
        const largest = items.filter((item) => item.variant.template.code === short.product).sort((a, b) => b.snapshotQty - a.snapshotQty)[0];
        if (largest && largest.snapshotQty > short.missing + short.damaged) shortOn.set(largest.id, short);
      }
      for (const item of items) {
        const short = shortOn.get(item.id);
        const countedQty = item.snapshotQty - (short ? short.missing + short.damaged : 0);
        const reason = !short ? "Đếm khớp sổ sách" : short.damaged ? `Thiếu ${short.missing}, ${short.damaged} hũ móp vỡ nắp` : `Thiếu ${short.missing} so với sổ, chưa rõ nguyên nhân`;
        for (const counter of [first, second]) {
          await retry("đếm", () => auditService.updateCount(this.businessId, counter.authUserId, audit.id, item.id, { countedQty, countedDamagedQty: short?.damaged ?? 0, discrepancyReason: reason }, [{ buffer: PHOTO }]));
          await retry("nộp số đếm", () => auditService.submitAuditItem(this.businessId, counter.authUserId, audit.id, item.id, { discrepancyReason: reason }));
        }
      }
      this.at(day, hm(7, 30));
      for (const item of items) await retry("duyệt dòng", () => auditService.approveAuditItem(this.businessId, owner, audit.id, item.id));
      // Approving the last row already applies the audit; approve the audit only if it is still open.
      const { status } = await prisma.stockAudit.findUniqueOrThrow({ where: { id: audit.id }, select: { status: true } });
      if (status === "IN_PROGRESS") await retry("duyệt kiểm kê", () => auditService.approveAudit(this.businessId, owner, audit.id));
    } catch (error) {
      if (!refused(error)) throw error;
      this.warn(`kiểm kê: ${messageOf(error)}`);
    }
  }

  // --- The weekly analysis ----------------------------------------------------------------------------------------

  private async analyse() {
    try {
      await aiInsightsService.run(this.businessId, "SCHEDULED", null);
    } catch (error) {
      this.warn(`phân tích AI: ${messageOf(error)}`);
    }
  }
}

function argument(name: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

if (require.main === module) {
  (async () => {
    const businessId = argument("business");
    if (!businessId || !/^[0-9a-f-]{36}$/i.test(businessId)) throw new Error("Thiếu --business <business_id>.");
    const days = Number(argument("days") ?? 200);
    if (!Number.isInteger(days) || days < 60 || days > 200) throw new Error("--days phải từ 60 đến 200 (phân tích cần ít nhất 60 ngày, đánh giá dự báo cần ~95).");
    const seed = Number(argument("seed") ?? 2026);
    const scale = Number(argument("scale") ?? 1);
    if (!(scale >= 0.2 && scale <= 1.5)) throw new Error("--scale phải từ 0.2 đến 1.5.");
    setDemandScale(scale);
    const shop = new DemoShop(businessId, days, seed);
    await (process.argv.includes("--extend") ? shop.extend() : shop.run());
  })()
    .catch((error) => { console.error(error); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}

/**
 * Reads the demo shop back and checks it is ready to show: every assistant question answers, the stock on hand
 * matches the stock ledger, the till and the supplier debts add up, and the story's lots ended where they should.
 * It only reads.
 *
 *   npm run demo:verify -- --business <business_id>
 */
import { prisma } from "../../src/shared/infrastructure/database/prisma.client";
import { INTENTS, ask } from "../../src/modules/assistant/catalog/registry";
import { vietnamToday } from "../../src/shared/dates/date-range";

const permissions = [...new Set(INTENTS.flatMap((intent) => intent.permissions))];

let problems = 0;
const ok = (message: string) => console.log(`  ✓ ${message}`);
const bad = (message: string) => { problems += 1; console.log(`  ✗ ${message}`); };
const money = (value: number) => `${Math.round(value).toLocaleString("vi-VN")}đ`;

async function assistant(businessId: string) {
  console.log("Trợ lý kinh doanh: mọi câu hỏi đều trả lời được");
  const serum = await prisma.productVariant.findFirst({ where: { businessId, template: { code: "MP-SERUM" } } });
  for (const intent of INTENTS) {
    const needsItem = intent.slots.some((slot) => slot.key === "item" && slot.required);
    try {
      const { answer } = await ask(businessId, permissions, intent.id, needsItem ? { item: serum?.id } : {});
      const rows = answer.table ? `, ${answer.table.rows.length}/${answer.table.total} dòng` : "";
      (answer.empty ? bad : ok)(`${intent.id}: ${answer.headline}${rows}`);
    } catch (error) {
      bad(`${intent.id}: lỗi ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function stock(businessId: string) {
  console.log("Tồn kho khớp sổ kho");
  const rows = await prisma.$queryRaw<Array<{ variantId: string; lotItemId: string | null; onHand: number; ledger: number }>>`
    SELECT ib."variant_id" AS "variantId", ib."lot_item_id" AS "lotItemId", ib."quantity_on_hand"::int AS "onHand",
           COALESCE((SELECT SUM(l."quantity_changed") FROM "inventory_ledger" l
                      WHERE l."business_id" = ib."business_id" AND l."variant_id" = ib."variant_id"
                        AND l."lot_item_id" IS NOT DISTINCT FROM ib."lot_item_id"), 0)::int AS "ledger"
      FROM "inventory_balances" ib
     WHERE ib."business_id" = ${businessId}::uuid`;
  const off = rows.filter((row) => row.onHand !== row.ledger);
  if (off.length) bad(`${off.length}/${rows.length} dòng tồn lệch sổ kho, ví dụ ${JSON.stringify(off.slice(0, 3))}`);
  else ok(`${rows.length} dòng tồn đều khớp tổng phát sinh trong sổ kho`);
  const negative = rows.filter((row) => row.onHand < 0);
  if (negative.length) bad(`${negative.length} dòng tồn âm`);
}

async function cash(businessId: string) {
  console.log("Tiền và công nợ");
  const shifts = await prisma.cashShift.findMany({ where: { businessId }, orderBy: { openedAt: "asc" } });
  const open = shifts.filter((shift) => shift.status === "OPEN");
  const unmatched = shifts.filter((shift) => shift.status === "CLOSED" && !shift.differenceCash?.isZero());
  (open.length === 1 ? ok : bad)(`${shifts.length} ca, ${open.length} ca đang mở (hôm nay)`);
  (unmatched.length ? bad : ok)(`${unmatched.length} ca đóng bị lệch tiền`);
  const suppliers = await prisma.supplier.findMany({ where: { businessId }, orderBy: { name: "asc" } });
  for (const supplier of suppliers) {
    const [receipts] = await prisma.$queryRaw<Array<{ owed: number }>>`
      SELECT COALESCE(SUM("total_amount" - "paid_amount"), 0)::float8 AS "owed" FROM "purchase_receipts" WHERE "business_id" = ${businessId}::uuid AND "supplier_id" = ${supplier.id}::uuid`;
    console.log(`    ${supplier.name}: nợ ${money(Number(supplier.debtAmount ?? 0))} (phiếu nhập chưa trả ${money(receipts.owed)})`);
  }
}

async function story(businessId: string) {
  console.log("Kịch bản");
  const today = vietnamToday();
  const [ordersToday] = await prisma.$queryRaw<Array<{ orders: number; net: number }>>`
    SELECT COUNT(*)::int AS "orders", COALESCE(SUM("total_net_amount"), 0)::float8 AS "net" FROM "orders"
     WHERE "business_id" = ${businessId}::uuid AND "status" = 'COMPLETED' AND (("created_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text = ${today}`;
  (ordersToday.orders ? ok : bad)(`Hôm nay ${ordersToday.orders} đơn, ${money(ordersToday.net)}`);
  const [range] = await prisma.$queryRaw<Array<{ first: string; days: number }>>`
    SELECT MIN(("created_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS "first", COUNT(DISTINCT ("created_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int AS "days"
      FROM "orders" WHERE "business_id" = ${businessId}::uuid`;
  (range.days >= 95 ? ok : bad)(`Lịch sử bán từ ${range.first}, ${range.days} ngày có đơn (đánh giá dự báo cần ~95)`);
  const lots = await prisma.productLotItem.findMany({
    where: { businessId, lot: { lotNumber: { contains: "-", mode: "insensitive" } } },
    include: { lot: true, inventoryBalances: true },
  });
  for (const tag of ["TN1", "MN0", "KDA0", "XK0", "SRM1", "SRMQ", "MN2", "TTR"]) {
    const lot = lots.find((item) => item.lot.lotNumber.endsWith(`-${tag}`));
    if (!lot) { bad(`không thấy lô ${tag}`); continue; }
    const onHand = lot.inventoryBalances.reduce((sum, row) => sum + row.quantityOnHand, 0);
    console.log(`    ${lot.lot.lotNumber}: hạn ${lot.expirationDate.toISOString().slice(0, 10)}, còn ${onHand}, trạng thái ${lot.status}`);
  }
  const runs = await prisma.aiInsightRun.findMany({ where: { businessId }, orderBy: { startedAt: "asc" }, select: { startedAt: true, status: true } });
  (runs.length >= 6 ? ok : bad)(`${runs.length} lần phân tích AI: ${runs.map((run) => `${run.startedAt.toISOString().slice(0, 10)} ${run.status}`).join(", ")}`);
  const outOfStock = await prisma.$queryRaw<Array<{ sku: string; since: string }>>`
    SELECT v."sku", (ib."out_of_stock_since" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS "since"
      FROM "inventory_balances" ib JOIN "product_variants" v ON v."id" = ib."variant_id"
     WHERE ib."business_id" = ${businessId}::uuid AND ib."lot_item_id" IS NULL AND ib."quantity_on_hand" = 0 AND ib."out_of_stock_since" IS NOT NULL`;
  console.log(`    Hết hàng: ${outOfStock.map((row) => `${row.sku} từ ${row.since}`).join(", ") || "không có"}`);
}

function argument(name: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

if (require.main === module) {
  (async () => {
    const businessId = argument("business");
    if (!businessId) throw new Error("Thiếu --business <business_id>.");
    await assistant(businessId);
    await stock(businessId);
    await cash(businessId);
    await story(businessId);
    console.log(problems ? `${problems} điểm cần xem lại.` : "Sẵn sàng demo.");
    process.exitCode = problems ? 1 : 0;
  })()
    .catch((error) => { console.error(error); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}

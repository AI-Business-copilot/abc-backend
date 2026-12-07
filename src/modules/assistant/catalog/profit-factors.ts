import type { getSalesResults } from "../../business-data/sales-results.service";

/**
 * Why profit moved between two periods, the same way the sales analysis page tells it ("Vì sao lãi thay đổi"): each
 * product's change of gross profit split into selling more or less, the selling price, the purchase cost and customer
 * returns, plus what destroyed goods and returns to suppliers lost. The factors add up exactly to the change of the
 * profit left. All money is in whole cents.
 */
export type Sales = Awaited<ReturnType<typeof getSalesResults>>;
export type Product = Sales["items"][number];
export type FactorKey = "volume" | "price" | "cost" | "customerReturns" | "vendorReturns" | "scrap";

const cents = (value: string | null | undefined) => Math.round(Number(value ?? 0) * 100);
/** a × b / c rounded half away from zero, as the page does it. */
const mulDiv = (a: number, b: number, c: number) => {
  const product = a * b;
  const sign = (product < 0) !== (c < 0) ? -1 : 1;
  return sign * Math.floor((Math.abs(product) * 2 + Math.abs(c)) / (2 * Math.abs(c)));
};

type Amounts = Product["current"];
function parts(amounts: Amounts) {
  const extra = amounts as Amounts & { salesCogs?: string; returnedCogs?: string };
  return {
    units: amounts.unitsSold,
    sales: cents(amounts.grossSales) - cents(amounts.discountAmount),
    cost: cents(extra.salesCogs ?? amounts.netCogs),
    refund: cents(amounts.refundAmount),
    returnedCogs: cents(extra.returnedCogs ?? "0"),
  };
}

/** One product's sales factors, in cents; they add up to the change of its gross profit. */
export function productFactors(item: Pick<Product, "current" | "previous">) {
  const now = parts(item.current);
  const before = parts(item.previous);
  const marginNow = now.sales - now.cost;
  const marginBefore = before.sales - before.cost;
  let volume: number;
  let cost = 0;
  if (before.units > 0 && now.units > 0) {
    volume = mulDiv(now.units - before.units, marginBefore, before.units);
    cost = -(now.cost - mulDiv(now.units, before.cost, before.units));
  } else {
    volume = marginNow - marginBefore;
  }
  const price = marginNow - marginBefore - volume - cost;
  const customerReturns = -(now.refund - now.returnedCogs) + (before.refund - before.returnedCogs);
  return { volume, price, cost, customerReturns };
}

const LABELS: Record<FactorKey, [up: string, down: string]> = {
  volume: ["bán nhiều hơn", "bán ít hơn"],
  price: ["giá bán cao hơn hoặc giảm giá ít hơn", "giá bán thấp hơn hoặc giảm giá nhiều hơn"],
  cost: ["giá nhập giảm", "giá nhập tăng"],
  customerReturns: ["khách trả hàng ít hơn", "khách trả hàng nhiều hơn"],
  vendorReturns: ["mất ít hơn khi trả NCC", "mất vốn khi trả NCC"],
  scrap: ["hủy hàng ít hơn", "hủy hàng nhiều hơn"],
};
export const factorLabel = (key: FactorKey, value: number) => LABELS[key][value >= 0 ? 0 : 1];

type Impact = NonNullable<Sales["lotImpact"]>;
type ProductImpact = Impact["products"][number];
const vendorLoss = (impact: Impact | ProductImpact | null | undefined, period: "current" | "previous") => cents(impact?.vendorReturn?.[period].loss);
const scrapLoss = (impact: Impact | ProductImpact | null | undefined, period: "current" | "previous") => cents(impact?.loss[period].value);

/** What destroyed goods and returns to suppliers lost in a period, in cents. */
export function stockLoss(data: Pick<Sales, "lotImpact">, period: "current" | "previous") {
  const scrap = scrapLoss(data.lotImpact, period);
  const vendor = vendorLoss(data.lotImpact, period);
  return { scrap, vendor, total: scrap + vendor };
}

/** Gross profit less what stock handling lost: the "Lãi còn lại" of the sales page, in cents. */
export function profitLeft(data: Pick<Sales, "totals" | "lotImpact">, period: "current" | "previous") {
  return cents(data.totals[period].grossProfit) - stockLoss(data, period).total;
}

export interface Factor { key: FactorKey; label: string; value: number }

/** The factors of the whole shop, largest first; zero factors are left out. */
export function shopFactors(data: Pick<Sales, "totals" | "items" | "lotImpact">): Factor[] {
  const totals: Record<FactorKey, number> = { volume: 0, price: 0, cost: 0, customerReturns: 0, vendorReturns: 0, scrap: 0 };
  for (const item of data.items) {
    const f = productFactors(item);
    totals.volume += f.volume; totals.cost += f.cost; totals.customerReturns += f.customerReturns;
  }
  const salesChange = cents(data.totals.current.grossProfit) - cents(data.totals.previous.grossProfit);
  // Whatever the products do not account for goes with the price, so the factors add up exactly.
  totals.price = salesChange - totals.volume - totals.cost - totals.customerReturns;
  totals.vendorReturns = -(vendorLoss(data.lotImpact, "current") - vendorLoss(data.lotImpact, "previous"));
  totals.scrap = -(scrapLoss(data.lotImpact, "current") - scrapLoss(data.lotImpact, "previous"));
  return (Object.keys(totals) as FactorKey[])
    .filter((key) => totals[key] !== 0)
    .map((key) => ({ key, label: factorLabel(key, totals[key]), value: totals[key] }))
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
}

/** One product: how much its profit left moved, and the factor that moved it most (with the lot behind it). */
export function productMove(item: Product, data: Pick<Sales, "lotImpact">) {
  const f = productFactors(item);
  const lots = data.lotImpact?.products.find((product) => product.productId === item.id) ?? null;
  const vendor = -(vendorLoss(lots, "current") - vendorLoss(lots, "previous"));
  const scrap = -(scrapLoss(lots, "current") - scrapLoss(lots, "previous"));
  const candidates: Array<[FactorKey, number]> = [["volume", f.volume], ["price", f.price], ["cost", f.cost], ["customerReturns", f.customerReturns], ["vendorReturns", vendor], ["scrap", scrap]];
  const [key, value] = candidates.reduce((best, entry) => (Math.abs(entry[1]) > Math.abs(best[1]) ? entry : best));
  const change = cents(item.current.grossProfit) - cents(item.previous.grossProfit) + vendor + scrap;
  const stopped = key === "volume" && value < 0 && lots?.lots.some((lot) => lot.stoppedOn) ? ", lô ngừng bán vì cận date" : "";
  return { change, reason: value === 0 ? "" : `${factorLabel(key, value)}${stopped}`, key: value === 0 ? null : key };
}

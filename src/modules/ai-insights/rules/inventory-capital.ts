import type { Finding, Snapshot } from "../types";

const round = (value: number) => Math.round(value * 100) / 100;

/** II08: how much money is tied up in stock. It is a run-level summary, not a per-product insight. */
export function buildInventoryCapitalSummary(snapshot: Snapshot, findings: Finding[]) {
  // A product can carry both a slow-moving and an overstock finding at once, so the at-risk share is the
  // capital of the union of the two id sets, not the sum of each one (which could double-count and read above 100%).
  const atRiskIds = new Set(findings.filter((f) => f.type === "SLOW_MOVING" || f.type === "OVERSTOCK").map((f) => f.variantId));

  let total = 0;
  let atRisk = 0;
  const byCategory = new Map<string, number>();
  const items: Array<{ variantId: string; sku: string; name: string; stockAvailable: number; capital: number }> = [];

  for (const v of snapshot.variants) {
    if (v.stockAvailable <= 0) continue;
    const capital = v.stockAvailable * v.costPrice;
    total += capital;
    if (atRiskIds.has(v.variantId)) atRisk += capital;

    const category = v.category ?? "Chưa phân loại";
    byCategory.set(category, (byCategory.get(category) ?? 0) + capital);
    items.push({ variantId: v.variantId, sku: v.sku, name: v.name, stockAvailable: v.stockAvailable, capital: round(capital) });
  }

  const share = (value: number) => (total > 0 ? Number(((value / total) * 100).toFixed(1)) : 0);
  return {
    totalCapital: round(total),
    atRiskCapital: round(atRisk),
    atRiskSharePct: share(atRisk),
    byCategory: [...byCategory.entries()]
      .map(([category, capital]) => ({ category, capital: round(capital), sharePct: share(capital) }))
      .sort((a, b) => b.capital - a.capital),
    topProducts: items.sort((a, b) => b.capital - a.capital).slice(0, 10),
    costBasis: "Giá vốn hiện tại của sản phẩm (cost_price)",
  };
}

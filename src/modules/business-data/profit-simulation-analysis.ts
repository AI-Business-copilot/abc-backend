import { Prisma } from "@prisma/client";

export const SimulationDecimal = Prisma.Decimal.clone({ precision: 50, rounding: Prisma.Decimal.ROUND_HALF_UP });
type Decimal = InstanceType<typeof SimulationDecimal>;

export type ScenarioAmounts = {
  inputs: { quantity: string; price: string; unitCost: string; discountPercent: string; operatingExpense: string | null };
  revenue: string;
  grossProfit: string;
};

const CURVE_STEPS = 20;
const MAX_QUANTITY = 1000000;
const money = (value: Decimal) => value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

function unit(scenario: ScenarioAmounts) {
  const { price, discountPercent, unitCost } = scenario.inputs;
  const net = new SimulationDecimal(price).mul(new SimulationDecimal(100).minus(discountPercent)).div(100);
  return { net, cost: new SimulationDecimal(unitCost), profit: net.minus(unitCost) };
}

function side(scenario: ScenarioAmounts) {
  const { net, profit } = unit(scenario);
  const revenue = new SimulationDecimal(scenario.revenue);
  return {
    unitNetPrice: money(net).toFixed(2),
    unitProfit: money(profit).toFixed(2),
    marginPercent: revenue.gt(0) ? new SimulationDecimal(scenario.grossProfit).mul(100).div(revenue).toFixed(2) : null,
  };
}

function breakeven(baseline: ScenarioAmounts, scenario: ScenarioAmounts) {
  const target = new SimulationDecimal(baseline.grossProfit);
  const margin = unit(scenario).profit;
  if (target.lte(0)) return { status: "NOT_NEEDED" as const, quantity: null, increasePercent: null };
  if (margin.lte(0)) return { status: "UNREACHABLE" as const, quantity: null, increasePercent: null };
  const quantity = target.div(margin).toDecimalPlaces(0, Prisma.Decimal.ROUND_UP);
  const base = new SimulationDecimal(baseline.inputs.quantity);
  return {
    status: "REACHABLE" as const,
    quantity: quantity.toFixed(0),
    increasePercent: base.gt(0) ? quantity.minus(base).mul(100).div(base).toFixed(2) : null,
  };
}

/** Splits the profit change into quantity, price/discount and cost effects; the residual rounding goes to the price effect so the parts always add up. */
function bridge(baseline: ScenarioAmounts, scenario: ScenarioAmounts) {
  const from = unit(baseline);
  const to = unit(scenario);
  const quantityFrom = new SimulationDecimal(baseline.inputs.quantity);
  const quantityTo = new SimulationDecimal(scenario.inputs.quantity);
  const total = new SimulationDecimal(scenario.grossProfit).minus(baseline.grossProfit);
  const quantityEffect = money(quantityTo.minus(quantityFrom).mul(from.profit));
  const costEffect = money(quantityTo.mul(to.cost.minus(from.cost)).neg());
  return {
    quantityEffect: quantityEffect.toFixed(2),
    priceEffect: total.minus(quantityEffect).minus(costEffect).toFixed(2),
    costEffect: costEffect.toFixed(2),
  };
}

function curve(baseline: ScenarioAmounts, scenario: ScenarioAmounts, breakevenQuantity: string | null) {
  const to = unit(scenario);
  const known = [baseline.inputs.quantity, scenario.inputs.quantity, breakevenQuantity ?? "0", "10"].map((value) => new SimulationDecimal(value));
  const widest = SimulationDecimal.max(...known).mul(1.6).toDecimalPlaces(0, Prisma.Decimal.ROUND_UP);
  const step = SimulationDecimal.max(1, SimulationDecimal.min(widest, MAX_QUANTITY).div(CURVE_STEPS).toDecimalPlaces(0, Prisma.Decimal.ROUND_UP));
  return Array.from({ length: CURVE_STEPS + 1 }, (_, index) => {
    const quantity = step.mul(index);
    return { quantity: quantity.toFixed(0), scenario: money(quantity.mul(to.profit)).toFixed(2) };
  });
}

/** Lowest list price at which one sale does not lose money after the scenario discount. */
function floorPrice(scenario: ScenarioAmounts) {
  const keep = new SimulationDecimal(100).minus(scenario.inputs.discountPercent);
  return keep.lte(0) ? null : new SimulationDecimal(scenario.inputs.unitCost).mul(100).div(keep).toDecimalPlaces(2, Prisma.Decimal.ROUND_UP).toFixed(2);
}

export function analyzeComparison(baseline: ScenarioAmounts, scenario: ScenarioAmounts) {
  const even = breakeven(baseline, scenario);
  return {
    baseline: side(baseline),
    scenario: side(scenario),
    bridge: bridge(baseline, scenario),
    breakeven: even,
    curve: curve(baseline, scenario, even.quantity),
    floorPrice: floorPrice(scenario),
  };
}

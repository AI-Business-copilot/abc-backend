import { Prisma } from "@prisma/client";

type CommissionTemplate = Pick<
  Prisma.SalaryTemplateGetPayload<Record<string, never>>,
  "commissionEnabled" | "commissionType" | "revenueMode" | "minRevenue" | "commissionTiers"
>;

function amount(value: Prisma.JsonValue | undefined) {
  return typeof value === "number" || typeof value === "string"
    ? new Prisma.Decimal(value)
    : new Prisma.Decimal(0);
}

function tiersOf(value: Prisma.JsonValue): Prisma.JsonObject[] {
  return Array.isArray(value)
    ? value.filter((item): item is Prisma.JsonObject =>
      item !== null && typeof item === "object" && !Array.isArray(item))
    : [];
}

export function calculateCommission(
  template: CommissionTemplate | null,
  revenue: Prisma.Decimal,
  baseSalary: Prisma.Decimal,
) {
  if (!template || !template.commissionEnabled) return new Prisma.Decimal(0);
  const tiers = tiersOf(template.commissionTiers);
  if (!tiers.length) return new Prisma.Decimal(0);
  const rate = (tier: Prisma.JsonObject) => amount(tier.ratePercent).div(100);
  const fixed = (tier: Prisma.JsonObject) => amount(tier.amount);

  if (template.commissionType === "PERSONAL_REVENUE" && template.revenueMode === "TIER") {
    let matched: Prisma.JsonObject | null = null;
    for (const tier of tiers) {
      if (revenue.gte(amount(tier.fromAmount))) matched = tier;
    }
    return matched ? revenue.mul(rate(matched)).add(fixed(matched)) : new Prisma.Decimal(0);
  }

  if (template.commissionType === "PERSONAL_REVENUE" && template.revenueMode === "ABOVE_MIN") {
    const excess = revenue.sub(template.minRevenue ?? new Prisma.Decimal(0));
    if (excess.lte(0)) return new Prisma.Decimal(0);
    const tier = tiers[0];
    switch (tier.bonusType) {
      case "FIXED":
        return fixed(tier);
      case "SALARY_PERCENT":
        return baseSalary.mul(rate(tier));
      case "EXCESS_REVENUE_PERCENT":
        return excess.mul(rate(tier));
      default:
        return excess.mul(rate(tier)).add(fixed(tier));
    }
  }

  const tier = tiers[0];
  return revenue.mul(rate(tier)).add(fixed(tier));
}

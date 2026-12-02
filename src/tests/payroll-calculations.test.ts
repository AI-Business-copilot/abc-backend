import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";

import { calculateCommission } from "../modules/hr/payroll-calculations";

function template(
  revenueMode: "TOTAL" | "TIER" | "ABOVE_MIN",
  commissionTiers: Prisma.JsonArray,
  minRevenue: string | null = null,
) {
  return {
    commissionEnabled: true,
    commissionType: "PERSONAL_REVENUE",
    revenueMode,
    minRevenue: minRevenue === null ? null : new Prisma.Decimal(minRevenue),
    commissionTiers,
  };
}

describe("payroll commission calculations", () => {
  it("calculates total-revenue commission from personal revenue", () => {
    const result = calculateCommission(
      template("TOTAL", [{ name: "Tổng doanh thu", fromAmount: "0", ratePercent: "5", amount: "0" }]),
      new Prisma.Decimal(2_000),
      new Prisma.Decimal(1_000),
    );
    assert.equal(result.toFixed(2), "100.00");
  });

  it("applies an above-minimum fixed bonus only when the threshold is reached", () => {
    const config = template("ABOVE_MIN", [{
      name: "Vượt mức", fromAmount: "0", ratePercent: "0", amount: "75", bonusType: "FIXED",
    }], "1_000");
    assert.equal(calculateCommission(config, new Prisma.Decimal(999), new Prisma.Decimal(800)).toFixed(2), "0.00");
    assert.equal(calculateCommission(config, new Prisma.Decimal(1_001), new Prisma.Decimal(800)).toFixed(2), "75.00");
  });

  it("supports above-minimum bonuses based on salary or excess revenue", () => {
    const salaryBonus = template("ABOVE_MIN", [{
      name: "Vượt mức", fromAmount: "0", ratePercent: "10", amount: "0", bonusType: "SALARY_PERCENT",
    }], "1_000");
    const revenueBonus = template("ABOVE_MIN", [{
      name: "Vượt mức", fromAmount: "0", ratePercent: "10", amount: "0", bonusType: "EXCESS_REVENUE_PERCENT",
    }], "1_000");

    assert.equal(calculateCommission(salaryBonus, new Prisma.Decimal(1_100), new Prisma.Decimal(800)).toFixed(2), "80.00");
    assert.equal(calculateCommission(revenueBonus, new Prisma.Decimal(1_100), new Prisma.Decimal(800)).toFixed(2), "10.00");
  });
});

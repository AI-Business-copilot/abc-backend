require("dotenv/config");
const { prisma } = require("../src/shared/infrastructure/database/prisma.client.ts");
(async () => {
  const updated = await prisma.$executeRawUnsafe(
    "UPDATE inventory_balances SET damaged_quantity = GREATEST(0, damaged_quantity - damaged_from_audit) WHERE damaged_from_audit > 0",
  );
  console.log("repaired rows", updated);
  const rows = await prisma.inventoryBalance.findMany({
    where: { damagedFromAudit: { gt: 0 } },
    select: { lotItemId: true, damagedQuantity: true, damagedFromAudit: true },
  });
  console.log(rows);
  process.exit(0);
})();

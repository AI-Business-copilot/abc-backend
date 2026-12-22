const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { Client } = require("pg");
require("ts-node/register/transpile-only");
const { Prisma } = require("@prisma/client");
const { postInventoryCost } = require("../src/modules/inventory/inventory-cost.ts");

test("GA07 migration and valuation work on PostgreSQL; stock/cost/history rollback together", { skip: !process.env.INVENTORY_COST_TEST_DATABASE_URL }, async () => {
  const url = new URL(process.env.INVENTORY_COST_TEST_DATABASE_URL);
  url.searchParams.delete("sslmode");
  const client = new Client({ connectionString: url.toString(), ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path TO pg_temp");
    await client.query(`
      CREATE TEMP TABLE product_variants(id uuid PRIMARY KEY, business_id uuid NOT NULL, cost_price numeric(12,2) DEFAULT 0, updated_at timestamptz, UNIQUE(business_id,id));
      CREATE TEMP TABLE inventory_balances(variant_id uuid,business_id uuid,quantity_on_hand int DEFAULT 0,damaged_quantity int DEFAULT 0,held_quantity int DEFAULT 0);
      CREATE TEMP TABLE inventory_ledger(unit_cost numeric(12,2));
      CREATE TEMP TABLE order_items(unit_cost numeric(12,2));
      CREATE TEMP TABLE vendor_return_items(unit_cost numeric(12,2));
      CREATE TEMP TABLE scrap_orders(unit_cost numeric(12,2));
    `);
    const businessId = randomUUID(), variantId = randomUUID(), referenceDocId = randomUUID();
    await client.query("INSERT INTO product_variants(id,business_id,cost_price) VALUES($1,$2,10.01)", [variantId, businessId]);
    await client.query(readFileSync(join(__dirname, "../prisma/migrations/20261216090000_inventory_avco/migration.sql"), "utf8"));
    assert.equal((await client.query("SELECT cost_price FROM product_variants")).rows[0].cost_price, "10.010000000000", "migration preserves legacy cost");
    assert.equal((await client.query("SELECT count(*)::int n FROM inventory_cost_events")).rows[0].n, 0, "migration fabricates no historical cost events");
    await client.query("UPDATE product_variants SET cost_price=0");
    await client.query("INSERT INTO inventory_balances(variant_id,business_id) VALUES($1,$2)", [variantId, businessId]);
    const tx = {
      $queryRaw: async (parts, ...values) => (await client.query(parts.reduce((sql, part, i) => sql + part + (i < values.length ? `$${i + 1}` : ""), ""), values)).rows,
      productVariant: {
        findFirst: async ({ where }) => { const row = (await client.query("SELECT id,cost_price FROM product_variants WHERE id=$1 AND business_id=$2", [where.id, where.businessId])).rows[0]; return row ? { id: row.id, costPrice: new Prisma.Decimal(row.cost_price) } : null; },
        update: async ({ where, data }) => client.query("UPDATE product_variants SET cost_price=$1 WHERE id=$2", [data.costPrice.toString(), where.id]),
      },
      inventoryBalance: { aggregate: async () => { const row = (await client.query("SELECT sum(quantity_on_hand)::int q,sum(damaged_quantity)::int d,sum(held_quantity)::int h FROM inventory_balances")).rows[0]; return { _sum: { quantityOnHand: row.q, damagedQuantity: row.d, heldQuantity: row.h } }; } },
      inventoryCostEvent: { create: async ({ data }) => {
        const keys = ["businessId", "variantId", "quantityBefore", "quantityChanged", "quantityAfter", "valueBefore", "valueChanged", "valueAfter", "costBefore", "costAfter", "referenceDocType", "referenceDocId"];
        const columns = keys.map(key => key.replace(/[A-Z]/g, letter => "_" + letter.toLowerCase()));
        return client.query(`INSERT INTO inventory_cost_events(${columns.join(",")}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(",")})`, keys.map(key => Prisma.Decimal.isDecimal(data[key]) ? data[key].toString() : data[key]));
      } },
    };
    const post = async (quantityChanged, valueChanged) => {
      const result = await postInventoryCost(tx, { businessId, variantId, quantityChanged, valueChanged, referenceDocType: "TEST", referenceDocId });
      await client.query("UPDATE inventory_balances SET quantity_on_hand=quantity_on_hand+$1", [quantityChanged]);
      return result;
    };
    await post(10, 100000); await post(10, 200000);
    const sale = await post(-4);
    assert.equal(sale.valueChanged.toFixed(2), "-60000.00");
    assert.equal(sale.valueAfter.toFixed(2), "240000.00");
    await client.query("SAVEPOINT failed_movement");
    await post(2, 90000);
    await client.query("ROLLBACK TO SAVEPOINT failed_movement");
    assert.equal((await client.query("SELECT cost_price FROM product_variants")).rows[0].cost_price, "15000.000000000000");
    assert.equal((await client.query("SELECT quantity_on_hand FROM inventory_balances")).rows[0].quantity_on_hand, 16);
    assert.equal((await client.query("SELECT count(*)::int n FROM inventory_cost_events")).rows[0].n, 3);
    await client.query("SAVEPOINT invalid_tenant");
    await assert.rejects(client.query("UPDATE inventory_cost_events SET business_id=$1", [randomUUID()]), error => error.code === "23503");
    await client.query("ROLLBACK TO SAVEPOINT invalid_tenant");
    await client.query("SAVEPOINT invalid_value");
    await assert.rejects(client.query("UPDATE inventory_cost_events SET value_after=-1"), error => error.code === "23514");
    await client.query("ROLLBACK TO SAVEPOINT invalid_value");
  } finally { await client.query("ROLLBACK"); await client.end(); }
});

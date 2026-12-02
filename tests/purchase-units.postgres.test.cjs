const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { Client } = require("pg");

test("PostgreSQL purchase-unit migration preserves legacy values and enforces exact package totals", {
  skip: !process.env.PURCHASE_UNITS_TEST_DATABASE_URL,
}, async () => {
  const url = new URL(process.env.PURCHASE_UNITS_TEST_DATABASE_URL);
  url.searchParams.delete("sslmode");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const client = new Client({ connectionString: url.toString(), ssl: local ? false : { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, statement_timeout: 10000 });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path TO pg_temp");
    for (const [table, qty, price] of [["purchase_order_items", "ordered_qty", "unit_price"], ["purchase_receipt_items", "received_qty", "actual_cost"]]) {
      await client.query(`CREATE TEMPORARY TABLE ${table} (id integer PRIMARY KEY, ${qty} integer NOT NULL, ${price} numeric(12,2) NOT NULL, subtotal numeric(14,2) GENERATED ALWAYS AS (${qty} * ${price}) STORED) ON COMMIT DROP`);
      await client.query(`INSERT INTO ${table} (id, ${qty}, ${price}) VALUES (1, 17, 10)`);
    }
    await client.query(readFileSync(join(__dirname, "../prisma/migrations/20261130010000_purchase_units/migration.sql"), "utf8"));
    for (const [table, qty, price] of [["purchase_order_items", "ordered_qty", "unit_price"], ["purchase_receipt_items", "received_qty", "actual_cost"]]) {
      assert.equal((await client.query(`SELECT subtotal FROM ${table} WHERE id = 1`)).rows[0].subtotal, "170.00");
      await client.query(`INSERT INTO ${table} (id, ${qty}, ${price}, purchase_unit, purchase_qty, units_per_purchase, purchase_price) VALUES (2, 14, 14.29, 'Thùng', 2, 7, 100)`);
      assert.equal((await client.query(`SELECT subtotal FROM ${table} WHERE id = 2`)).rows[0].subtotal, "200.00");
      for (const [quantity, factor] of [[2, 7], [14, null], [14, 0]]) {
        await client.query("SAVEPOINT invalid_units");
        await assert.rejects(client.query(`INSERT INTO ${table} (id, ${qty}, ${price}, purchase_unit, purchase_qty, units_per_purchase, purchase_price) VALUES (3, $1, 14.29, 'Thùng', 2, $2, 100)`, [quantity, factor]), error => error.code === "23514");
        await client.query("ROLLBACK TO SAVEPOINT invalid_units");
      }
    }
    await client.query(readFileSync(join(__dirname, "../prisma/migrations/20261130030000_purchase_order_extra_units/migration.sql"), "utf8"));
    assert.equal((await client.query("SELECT subtotal FROM purchase_order_items WHERE id=1")).rows[0].subtotal, "170.00");
    assert.equal((await client.query("SELECT subtotal FROM purchase_order_items WHERE id=2")).rows[0].subtotal, "200.00");
    await client.query("INSERT INTO purchase_order_items(id,ordered_qty,unit_price,purchase_unit,purchase_qty,units_per_purchase,purchase_price,extra_qty,extra_price) VALUES(3,43,135000,'Thùng',2,20,2700000,3,135000)");
    assert.equal((await client.query("SELECT subtotal FROM purchase_order_items WHERE id=3")).rows[0].subtotal, "5805000.00");
    await client.query("INSERT INTO purchase_order_items(id,ordered_qty,unit_price,purchase_unit,purchase_qty,units_per_purchase,purchase_price,extra_qty,extra_price) VALUES(4,3,135000,'Thùng',0,20,2700000,3,135000)");
    assert.equal((await client.query("SELECT subtotal FROM purchase_order_items WHERE id=4")).rows[0].subtotal, "405000.00");
    for (const [qty, extra, price] of [[40,3,135000],[43,0,135000],[43,3,null],[43,null,135000],[43,3,-1]]) {
      await client.query("SAVEPOINT invalid_extra");
      await assert.rejects(client.query("INSERT INTO purchase_order_items(id,ordered_qty,unit_price,purchase_unit,purchase_qty,units_per_purchase,purchase_price,extra_qty,extra_price) VALUES(5,$1,135000,'Thùng',2,20,2700000,$2,$3)", [qty,extra,price]), error => error.code === "23514");
      await client.query("ROLLBACK TO SAVEPOINT invalid_extra");
    }
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});

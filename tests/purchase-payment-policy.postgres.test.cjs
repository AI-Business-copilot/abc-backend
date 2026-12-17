const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { Client } = require("pg");

test("policy migration preserves legacy counts, defaults new counts to zero and rejects inconsistent rules", {
  skip: !process.env.PURCHASE_POLICY_TEST_DATABASE_URL,
}, async () => {
  const url = new URL(process.env.PURCHASE_POLICY_TEST_DATABASE_URL);
  url.searchParams.delete("sslmode");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const client = new Client({ connectionString: url.toString(), ssl: local ? false : { rejectUnauthorized: false }, connectionTimeoutMillis: 15000, statement_timeout: 15000 });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path TO pg_temp");
    for (const name of ["suppliers", "purchase_orders", "purchase_receipts"]) await client.query(`CREATE TEMP TABLE ${name} (id integer PRIMARY KEY) ON COMMIT DROP`);
    await client.query("INSERT INTO purchase_receipts (id) VALUES (1)");
    await client.query(readFileSync(join(__dirname, "../prisma/migrations/20261213110000_purchase_payment_policy/migration.sql"), "utf8"));
    assert.equal((await client.query("SELECT payment_count FROM purchase_receipts WHERE id = 1")).rows[0].payment_count, null);
    await client.query("INSERT INTO purchase_receipts (id) VALUES (2)");
    assert.equal((await client.query("SELECT payment_count FROM purchase_receipts WHERE id = 2")).rows[0].payment_count, 0);
    for (const name of ["suppliers", "purchase_orders"]) {
      await client.query(`INSERT INTO ${name} (id, payment_policy, max_payments) VALUES (1, 'FULL_ON_RECEIPT', NULL), (2, 'INSTALLMENTS', 3), (3, NULL, NULL)`);
      for (const [mode, limit] of [["INSTALLMENTS", null], ["INSTALLMENTS", 0], ["INSTALLMENTS", 1001], ["FULL_ON_RECEIPT", 3], [null, 3], ["UNRESTRICTED", null]]) {
        await client.query("SAVEPOINT invalid_policy");
        await assert.rejects(client.query(`INSERT INTO ${name} (id, payment_policy, max_payments) VALUES (4, $1, $2)`, [mode, limit]), error => error.code === "23514");
        await client.query("ROLLBACK TO SAVEPOINT invalid_policy");
      }
    }
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});

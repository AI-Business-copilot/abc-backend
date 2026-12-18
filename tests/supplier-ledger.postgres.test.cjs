const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { Client } = require("pg");

test("supplier migration backfills only real events, preserves unknown evidence and enforces tenant/amount constraints", { skip: !process.env.SUPPLIER_LEDGER_TEST_DATABASE_URL }, async () => {
  const url = new URL(process.env.SUPPLIER_LEDGER_TEST_DATABASE_URL); url.searchParams.delete("sslmode");
  const client = new Client({ connectionString: url.toString(), ssl: ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ? false : { rejectUnauthorized: false }, connectionTimeoutMillis: 15000, statement_timeout: 15000 });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path TO pg_temp");
    await client.query(`
      CREATE TEMP TABLE users(id uuid PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE suppliers(id uuid PRIMARY KEY,business_id uuid NOT NULL,UNIQUE(business_id,id)) ON COMMIT DROP;
      CREATE TEMP TABLE purchase_receipts(id uuid PRIMARY KEY,business_id uuid NOT NULL,supplier_id uuid NOT NULL,status text DEFAULT 'RECEIVED') ON COMMIT DROP;
      CREATE TEMP TABLE vendor_returns(business_id uuid,receipt_id uuid,status text) ON COMMIT DROP;
      CREATE TEMP TABLE cash_vouchers(id uuid PRIMARY KEY,amount decimal(12,2)) ON COMMIT DROP;
      CREATE TEMP TABLE cash_transactions(id uuid PRIMARY KEY,business_id uuid,ref_doc_id uuid,ref_doc_type text,category text,transaction_type text,amount decimal(14,2),payment_request_id uuid,paid_at timestamptz,payment_method varchar(20),payment_reference text,recipient_or_payer text,created_by uuid,created_at timestamptz) ON COMMIT DROP;
    `);
    const business = randomUUID(), supplier = randomUUID(), user = randomUUID(), receipt = randomUUID(), event = randomUUID();
    await client.query("INSERT INTO users VALUES($1)", [user]);
    await client.query("INSERT INTO suppliers VALUES($1,$2)", [supplier, business]);
    await client.query("INSERT INTO purchase_receipts VALUES($1,$2,$3)", [receipt, business, supplier]);
    await client.query("INSERT INTO cash_transactions(id,business_id,ref_doc_id,ref_doc_type,category,transaction_type,amount,created_by,created_at) VALUES($1,$2,$3,'PURCHASE_RECEIPT','SUPPLIER_PAYMENT','OUT',0.31,$4,now())", [event, business, receipt, user]);
    await client.query(readFileSync(join(__dirname, "../prisma/migrations/20261215090000_supplier_debt_payment_evidence/migration.sql"), "utf8"));
    const rows = (await client.query("SELECT * FROM supplier_payments")).rows;
    assert.equal(rows.length, 1); assert.equal(rows[0].id, event); assert.equal(rows[0].amount, "0.31");
    assert.equal(rows[0].paid_at, null); assert.equal(rows[0].payment_method, null); assert.equal(rows[0].recipient, null); assert.deepEqual(rows[0].evidence, []); assert.equal(rows[0].legacy, true);
    for (const [biz, amount, error] of [[business, "0", "23514"], [randomUUID(), "1", "23503"]]) {
      await client.query("SAVEPOINT invalid_payment");
      await assert.rejects(client.query("INSERT INTO supplier_payments(business_id,supplier_id,receipt_id,payment_request_id,amount,created_by) VALUES($1,$2,$3,$4,$5,$6)", [biz, supplier, receipt, randomUUID(), amount, user]), e => e.code === error);
      await client.query("ROLLBACK TO SAVEPOINT invalid_payment");
    }
    await client.query("INSERT INTO cash_vouchers(id,amount) VALUES($1,999999999999.99)", [randomUUID()]);
    assert.equal((await client.query("SELECT count(*)::int n FROM supplier_credit_transfers")).rows[0].n, 0);
  } finally { await client.query("ROLLBACK"); await client.end(); }
});

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { Client } = require('pg');

// Connection-local temporary fixtures shadow the application table. No payment
// or migration-history rows in the application database are changed by this test.
test('PostgreSQL cash migration preserves historical unknowns and enforces exact cash/change pairs', {
  skip: !process.env.SALE_CASH_CHANGE_TEST_DATABASE_URL,
}, async () => {
  const url = new URL(process.env.SALE_CASH_CHANGE_TEST_DATABASE_URL);
  url.searchParams.delete('sslmode');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const client = new Client({ connectionString: url.toString(), ssl: local ? false : { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, statement_timeout: 10000 });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE TEMPORARY TABLE order_payments (payment_method varchar(50) NOT NULL, amount numeric(12,2) NOT NULL) ON COMMIT DROP');
    await client.query('SET LOCAL search_path TO pg_temp');
    await client.query("INSERT INTO order_payments (payment_method,amount) VALUES ('CASH',150),('BANK_TRANSFER',150)");
    await client.query(readFileSync(join(__dirname, '../prisma/migrations/20261205150000_sale_cash_change/migration.sql'), 'utf8'));
    const historical = await client.query('SELECT cash_received,change_amount FROM order_payments');
    assert.ok(historical.rows.every(row => row.cash_received === null && row.change_amount === null));
    for (const [amount, received, change] of [['150', '200', '50'], ['150', '150', '0'], ['150.15', '200.50', '50.35']]) {
      const saved = await client.query("INSERT INTO order_payments (payment_method,amount,cash_received,change_amount) VALUES ('CASH',$1,$2,$3) RETURNING cash_received,change_amount", [amount, received, change]);
      assert.equal(Number(saved.rows[0].cash_received), Number(received));
      assert.equal(Number(saved.rows[0].change_amount), Number(change));
    }
    for (const values of [['CASH',150,200,49], ['CASH',150,100,-50], ['BANK_TRANSFER',150,200,50], ['CASH',150,null,0], ['CASH',150,200,null]]) {
      await client.query('SAVEPOINT invalid_cash');
      await assert.rejects(client.query('INSERT INTO order_payments (payment_method,amount,cash_received,change_amount) VALUES ($1,$2,$3,$4)', values), e => e.code === '23514');
      await client.query('ROLLBACK TO SAVEPOINT invalid_cash');
      await client.query('RELEASE SAVEPOINT invalid_cash');
    }
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

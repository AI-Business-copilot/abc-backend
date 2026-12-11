const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { Client } = require("pg");

// The F07 migration runs against temporary tables that shadow the application tables, so no
// real row is touched. Without a test database the file is skipped and npm test stays fast.
const MIGRATION = readFileSync(
  join(__dirname, "../prisma/migrations/20261122210000_f07_dual_counting/migration.sql"),
  "utf8",
);

test("PostgreSQL F07 migration keeps each counter's count blind, one row per counter, and is re-runnable", {
  skip: !process.env.POSTGRES_TEST_DATABASE_URL,
}, async () => {
  const parsed = new URL(process.env.POSTGRES_TEST_DATABASE_URL);
  parsed.searchParams.delete("sslmode");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  const client = new Client({
    connectionString: parsed.toString(),
    ssl: local ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
    statement_timeout: 10000,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path TO pg_temp");
    await client.query("CREATE TEMPORARY TABLE users (id uuid PRIMARY KEY) ON COMMIT DROP");
    await client.query(`
      CREATE TEMPORARY TABLE stock_audit_items (
        id uuid PRIMARY KEY,
        assigned_to_user_id uuid,
        counted_qty integer NOT NULL DEFAULT 0,
        counted_damaged_qty integer NOT NULL DEFAULT 0,
        discrepancy_reason text,
        new_lot_expiration_date date,
        new_lot_manufacturing_date date,
        submitted_at timestamptz
      ) ON COMMIT DROP
    `);
    await client.query("INSERT INTO users (id) VALUES ('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222')");
    // An audit already in progress when the migration ships: its single count must survive.
    await client.query(`
      INSERT INTO stock_audit_items (id, assigned_to_user_id, counted_qty, counted_damaged_qty, discrepancy_reason)
      VALUES ('55555555-5555-4555-8555-555555555555', '11111111-1111-4111-8111-111111111111', 4, 1, 'Móp góc')
    `);

    await client.query(MIGRATION);
    // Idempotent: a second run on an up-to-date database must not fail.
    await client.query(MIGRATION);

    const columns = await client.query(
      "SELECT attname FROM pg_attribute WHERE attrelid = 'stock_audit_items'::regclass AND attnum > 0",
    );
    assert.ok(columns.rows.some((row) => row.attname === "second_counter_user_id"));

    // The existing count was moved into the new table, so the running audit is not left empty.
    const moved = await client.query("SELECT counter_user_id, counted_qty, counted_damaged_qty, discrepancy_reason FROM stock_audit_item_counts");
    assert.equal(moved.rows.length, 1);
    assert.equal(moved.rows[0].counter_user_id, "11111111-1111-4111-8111-111111111111");
    assert.equal(moved.rows[0].counted_qty, 4);
    assert.equal(moved.rows[0].counted_damaged_qty, 1);
    assert.equal(moved.rows[0].discrepancy_reason, "Móp góc");

    const rejects = async (sql, values, expected) => {
      await client.query("SAVEPOINT invalid_row");
      await assert.rejects(client.query(sql, values), (error) => {
        assert.equal(error.code, expected);
        return true;
      });
      await client.query("ROLLBACK TO SAVEPOINT invalid_row");
      await client.query("RELEASE SAVEPOINT invalid_row");
    };

    // One row per (item, counter): a counter cannot submit twice.
    await rejects(
      "INSERT INTO stock_audit_item_counts (item_id, counter_user_id, counted_qty) VALUES ($1, $2, 5)",
      ["55555555-5555-4555-8555-555555555555", "11111111-1111-4111-8111-111111111111"],
      "23505",
    );
    // A negative count is refused at the database, not only in the service.
    await rejects(
      "INSERT INTO stock_audit_item_counts (item_id, counter_user_id, counted_qty) VALUES ($1, $2, -1)",
      ["55555555-5555-4555-8555-555555555555", "22222222-2222-4222-8222-222222222222"],
      "23514",
    );
    // A count belongs to a real row and a real user.
    await rejects(
      "INSERT INTO stock_audit_item_counts (item_id, counter_user_id, counted_qty) VALUES ($1, $2, 1)",
      ["99999999-9999-4999-8999-999999999999", "22222222-2222-4222-8222-222222222222"],
      "23503",
    );

    // The second counter is a real user, and each counter has their own independent row.
    await client.query(
      "UPDATE stock_audit_items SET second_counter_user_id = $1 WHERE id = $2",
      ["22222222-2222-4222-8222-222222222222", "55555555-5555-4555-8555-555555555555"],
    );
    await client.query(
      "INSERT INTO stock_audit_item_counts (item_id, counter_user_id, counted_qty) VALUES ($1, $2, 9)",
      ["55555555-5555-4555-8555-555555555555", "22222222-2222-4222-8222-222222222222"],
    );
    const both = await client.query("SELECT counter_user_id, counted_qty FROM stock_audit_item_counts ORDER BY counted_qty");
    assert.equal(both.rows.length, 2, "each counter keeps their own number");
    assert.equal(both.rows[0].counted_qty, 4);
    assert.equal(both.rows[1].counted_qty, 9);
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});

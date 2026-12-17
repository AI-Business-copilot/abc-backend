const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { Client } = require("pg");

// The F08 migrations run against temporary tables that shadow the application tables, so no
// real row is touched. Without a test database the file is skipped and npm test stays fast.
const migration = (name) => readFileSync(join(__dirname, `../prisma/migrations/${name}/migration.sql`), "utf8");
const MIGRATIONS = [
  "20261210160000_f08_two_independent_counters",
  "20261211113000_f08_approved_count_source",
];

const connect = async (url) => {
  const parsed = new URL(url);
  parsed.searchParams.delete("sslmode");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  const client = new Client({
    connectionString: parsed.toString(),
    ssl: local ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
    statement_timeout: 10000,
  });
  await client.connect();
  return client;
};

test("PostgreSQL F08 migrations add the counter columns, enforce their rules and are re-runnable", {
  skip: !process.env.POSTGRES_TEST_DATABASE_URL,
}, async () => {
  const client = await connect(process.env.POSTGRES_TEST_DATABASE_URL);
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path TO pg_temp");
    await client.query("CREATE TEMPORARY TABLE users (id uuid PRIMARY KEY) ON COMMIT DROP");
    await client.query("CREATE TEMPORARY TABLE scrap_orders (id uuid PRIMARY KEY, scrap_qty integer NOT NULL, status varchar(20) NOT NULL) ON COMMIT DROP");
    await client.query("INSERT INTO users (id) VALUES ('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222')");
    await client.query("INSERT INTO scrap_orders (id, scrap_qty, status) VALUES ('44444444-4444-4444-8444-444444444444', 3, 'PENDING')");

    for (const name of MIGRATIONS) await client.query(migration(name));
    // Every migration is idempotent: a second run on an up-to-date database must not fail.
    for (const name of MIGRATIONS) await client.query(migration(name));

    // regclass resolves through the search path, so this reads the temporary table's columns.
    const columns = await client.query(
      "SELECT attname FROM pg_attribute WHERE attrelid = 'scrap_orders'::regclass AND attnum > 0",
    );
    const names = columns.rows.map((row) => row.attname);
    for (const column of ["second_counter_user_id", "secondCounterStatus", "secondCounterNote", "approved_qty", "count_source_chosen"]) {
      assert.ok(names.includes(column), `scrap_orders is missing ${column}`);
    }

    const rejects = async (sql, values, expected) => {
      await client.query("SAVEPOINT invalid_row");
      await assert.rejects(client.query(sql, values), (error) => {
        assert.equal(error.code, expected);
        return true;
      });
      await client.query("ROLLBACK TO SAVEPOINT invalid_row");
      await client.query("RELEASE SAVEPOINT invalid_row");
    };

    // The status is one of the three the service understands.
    await rejects(
      "UPDATE scrap_orders SET secondCounterStatus = 'BOGUS' WHERE id = $1",
      ["44444444-4444-4444-8444-444444444444"],
      "23514",
    );
    // A written-off count is never zero or negative, and the chosen source is one of two people.
    await rejects(
      "UPDATE scrap_orders SET approved_qty = 0 WHERE id = $1",
      ["44444444-4444-4444-8444-444444444444"],
      "23514",
    );
    await rejects(
      "UPDATE scrap_orders SET count_source_chosen = 'BOTH' WHERE id = $1",
      ["44444444-4444-4444-8444-444444444444"],
      "23514",
    );
    // The second counter must be a real user.
    await rejects(
      "UPDATE scrap_orders SET second_counter_user_id = $1 WHERE id = $2",
      ["99999999-9999-4999-8999-999999999999", "44444444-4444-4444-8444-444444444444"],
      "23503",
    );

    // One count per (order, counter): the same person cannot submit twice.
    await client.query(
      "INSERT INTO scrap_order_counts (order_id, counter_user_id, counted_qty, submitted_at) VALUES ($1, $2, 3, now())",
      ["44444444-4444-4444-8444-444444444444", "22222222-2222-4222-8222-222222222222"],
    );
    await rejects(
      "INSERT INTO scrap_order_counts (order_id, counter_user_id, counted_qty) VALUES ($1, $2, 4)",
      ["44444444-4444-4444-8444-444444444444", "22222222-2222-4222-8222-222222222222"],
      "23505",
    );
    // A negative count is refused at the database, not only in the service.
    await rejects(
      "INSERT INTO scrap_order_counts (order_id, counter_user_id, counted_qty) VALUES ($1, $2, -1)",
      ["44444444-4444-4444-8444-444444444444", "11111111-1111-4111-8111-111111111111"],
      "23514",
    );
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});

test("PostgreSQL row lock lets only one approval of the same scrap order through", {
  skip: !process.env.POSTGRES_TEST_DATABASE_URL,
}, async () => {
  // This is the lock the approval relies on: the second caller waits on the first, so the
  // stock is never written off twice from the same order. A row lock needs a shared table,
  // and a temporary table is private to one connection, so a dedicated probe table is used.
  const first = await connect(process.env.POSTGRES_TEST_DATABASE_URL);
  const second = await connect(process.env.POSTGRES_TEST_DATABASE_URL);
  const probe = `lock_probe_${process.pid}_${Date.now()}`;
  try {
    await first.query(`CREATE TABLE ${probe} (id integer PRIMARY KEY, status varchar(20))`);
    await first.query(`INSERT INTO ${probe} (id, status) VALUES (1, 'PENDING')`);

    await first.query("BEGIN");
    await first.query(`SELECT status FROM ${probe} WHERE id = 1 FOR UPDATE`);

    await second.query("BEGIN");
    await second.query("SET LOCAL lock_timeout = '300ms'");
    await assert.rejects(
      second.query(`SELECT status FROM ${probe} WHERE id = 1 FOR UPDATE`),
      (error) => error.code === "55P03",
    );
    await second.query("ROLLBACK");
    await first.query("ROLLBACK");
  } finally {
    await first.query(`DROP TABLE IF EXISTS ${probe}`);
    await first.end();
    await second.end();
  }
});

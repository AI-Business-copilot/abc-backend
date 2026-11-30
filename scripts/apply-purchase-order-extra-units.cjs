// This command applies only the tested PO extra-unit migration. Without
// --apply it only inspects the configured database.
require("dotenv").config({ quiet: true });
const { Client } = require("pg");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const migrationName = "20261130030000_purchase_order_extra_units";
const sql = readFileSync(join(__dirname, "../prisma/migrations", migrationName, "migration.sql"), "utf8");
const checksum = createHash("sha256").update(sql).digest("hex");
const apply = process.argv.includes("--apply");
async function main() {
  const url = new URL(process.env.DIRECT_URL || process.env.DATABASE_URL);
  url.searchParams.delete("sslmode");
  const client = new Client({ connectionString: url.toString(), ssl: ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ? false : { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, statement_timeout: 15000 });
  await client.connect();
  try {
    await client.query(apply ? "BEGIN" : "BEGIN READ ONLY");
    await client.query("SET LOCAL search_path TO public");
    await client.query("SET LOCAL lock_timeout='5s'");
    if (apply) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [migrationName]);
    const history = (await client.query("SELECT checksum,finished_at,rolled_back_at FROM _prisma_migrations WHERE migration_name=$1", [migrationName])).rows;
    const columns = (await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='purchase_order_items' AND column_name IN ('extra_qty','extra_price')")).rows;
    const completed = history.find(row => row.finished_at && !row.rolled_back_at);
    if (completed) {
      if (completed.checksum !== checksum || columns.length !== 2) throw Error("Migration checksum/schema differs; manual review required.");
      await client.query("COMMIT");
      console.log(JSON.stringify({ migration: migrationName, applied: true, columns: 2 }));
      return;
    }
    if (columns.length || history.some(row => !row.rolled_back_at)) throw Error("Partial or untracked migration; manual review required.");
    if (!apply) {
      await client.query("ROLLBACK");
      console.log(JSON.stringify({ migration: migrationName, applied: false, ready: true }));
      return;
    }
    await client.query("LOCK TABLE purchase_order_items IN ACCESS EXCLUSIVE MODE");
    const fingerprintQuery = "SELECT count(*)::int AS count, md5(string_agg(concat_ws('|',id::text,ordered_qty::text,received_qty::text,unit_price::text,subtotal::text),',' ORDER BY id)) AS fingerprint FROM purchase_order_items";
    const before = (await client.query(fingerprintQuery)).rows[0];
    await client.query(sql);
    const after = (await client.query(fingerprintQuery)).rows[0];
    if (JSON.stringify(before) !== JSON.stringify(after)) throw Error("Legacy quantities, prices or totals changed; rolling back.");
    await client.query("INSERT INTO _prisma_migrations(id,checksum,migration_name,started_at,finished_at,applied_steps_count) VALUES($1,$2,$3,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1)", [randomUUID(), checksum, migrationName]);
    await client.query("COMMIT");
    console.log(JSON.stringify({ migration: migrationName, applied: true, preservedOrderLines: after.count, legacyFinancialsUnchanged: true }));
  } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
  finally { await client.end(); }
}
main().catch(error => { console.error(error.code || error.name, error.message.replace(/postgres(?:ql)?:\/\/[^\s]+/g, "[database URL]")); process.exitCode = 1; });

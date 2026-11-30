// Apply only this additive migration when the shared database has a different
// migration history from the checkout. Default invocation is read-only.
require("dotenv").config({ quiet: true });
const { Client } = require("pg");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const migrationName = "20261130020000_supplier_purchase_defaults";
const sql = readFileSync(join(__dirname, "../prisma/migrations", migrationName, "migration.sql"), "utf8");
const checksum = createHash("sha256").update(sql).digest("hex");

async function main() {
  const url = new URL(process.env.DIRECT_URL || process.env.DATABASE_URL);
  url.searchParams.delete("sslmode");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const client = new Client({ connectionString: url.toString(), ssl: local ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000, statement_timeout: 15000 });
  await client.connect();
  try {
    await client.query(process.argv.includes("--apply") ? "BEGIN" : "BEGIN READ ONLY");
    await client.query("SET LOCAL search_path TO public");
    await client.query("SET LOCAL lock_timeout = '5s'");
    if (process.argv.includes("--apply")) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [migrationName]);
    const history = (await client.query("SELECT checksum, finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name=$1", [migrationName])).rows;
    const columns = (await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='supplier_products' AND column_name IN ('purchase_unit','units_per_purchase','purchase_price')")).rows;
    const completed = history.find(row => row.finished_at && !row.rolled_back_at);
    if (completed) {
      if (completed.checksum !== checksum || columns.length !== 3) throw new Error("Applied migration differs from the checked SQL/schema; manual review required.");
      console.log(JSON.stringify({ migration: migrationName, applied: true, columns: columns.length }));
      await client.query("COMMIT");
      return;
    }
    if (history.some(row => !row.rolled_back_at) || columns.length) throw new Error("Partial or untracked migration detected; manual review required.");
    const before = (await client.query("SELECT count(*)::int AS count FROM supplier_products")).rows[0].count;
    if (!process.argv.includes("--apply")) {
      console.log(JSON.stringify({ migration: migrationName, applied: false, existingCatalogRows: before, ready: true }));
      await client.query("ROLLBACK");
      return;
    }
    await client.query(sql);
    const after = (await client.query("SELECT count(*)::int AS count, count(purchase_unit)::int AS packaged FROM supplier_products")).rows[0];
    if (after.count !== before || after.packaged !== 0) throw new Error("Unexpected catalog data change; rolling back.");
    await client.query("INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES ($1,$2,$3,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1)", [randomUUID(), checksum, migrationName]);
    await client.query("COMMIT");
    console.log(JSON.stringify({ migration: migrationName, applied: true, preservedCatalogRows: after.count, checksum }));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { await client.end(); }
}
main().catch(error => { console.error(error.code || error.name, error.message.replace(/postgres(?:ql)?:\/\/[^\s]+/g, "[database URL]")); process.exitCode = 1; });

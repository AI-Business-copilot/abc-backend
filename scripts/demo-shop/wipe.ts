/**
 * Empties a demo shop so `demo:run` can play its story again: every sale, purchase, stock movement, product, promotion,
 * cash and AI record of that one shop goes; the shop itself, its people (members, roles, employees and their pay set-up)
 * and its AI settings stay, so the owner logs in as before.
 *
 *   npm run demo:wipe -- --business <business_id> --name "<exact shop name>"            (counts only)
 *   npm run demo:wipe -- --business <business_id> --name "<exact shop name>" --execute  (deletes, in one transaction)
 *
 * It refuses when the name does not match the shop exactly, and it never touches another shop's rows.
 */
import "dotenv/config";

import { prisma } from "../../src/shared/infrastructure/database/prisma.client";

/** Shop tables that are set-up rather than history: kept. */
export const KEPT = new Set([
  "business_memberships", "business_invitations", "roles", "ai_insight_settings", "ai_setting_plans", "assistant_conversations",
  "platform_audit_logs", "hr_employees", "hr_employee_salaries", "hr_payroll_settings", "hr_attendance_settings", "hr_salary_templates",
  "hr_shifts", "hr_work_schedules", "hr_schedule_assignments", "hr_holidays", "hr_allowances", "hr_deductions",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

interface ForeignKey { child: string; parent: string; childColumns: string[]; parentColumns: string[] }

function argument(name: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

type Runner = { $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T>; $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number> };

/**
 * The statements that delete the rows `where` picks from `table`, children first: a child table without the shop column
 * is reached through the rows it points at. A table pointing at itself is deleted in one statement, which Postgres allows.
 */
function plan(table: string, where: string, keys: readonly ForeignKey[], path: readonly string[] = []): Array<{ table: string; where: string }> {
  if (path.includes(table)) throw new Error(`Vòng khoá ngoại qua ${[...path, table].join(" -> ")}.`);
  const steps: Array<{ table: string; where: string }> = [];
  for (const key of keys.filter((item) => item.parent === table && item.child !== table)) {
    if (KEPT.has(key.child)) throw new Error(`Bảng được giữ ${key.child} trỏ tới ${table}: không xoá được an toàn.`);
    const childWhere = `(${key.childColumns.map(ident).join(", ")}) IN (SELECT ${key.parentColumns.map(ident).join(", ")} FROM ${ident(table)} WHERE ${where})`;
    steps.push(...plan(key.child, childWhere, keys, [...path, table]));
  }
  steps.push({ table, where });
  return steps;
}

async function main() {
  const businessId = argument("business");
  const name = argument("name");
  const execute = process.argv.includes("--execute");
  if (!businessId || !UUID.test(businessId) || !name) throw new Error('Cần --business <uuid> và --name "<tên cửa hàng>".');
  const business = await prisma.business.findUnique({ where: { id: businessId }, select: { name: true } });
  if (!business) throw new Error(`Không tìm thấy cửa hàng ${businessId}.`);
  if (business.name !== name) throw new Error(`Tên không khớp: cửa hàng này tên "${business.name}".`);

  const tables = (await prisma.$queryRawUnsafe<Array<{ name: string }>>(`
    SELECT c.table_name AS name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name = 'business_id' AND c.table_name <> 'businesses'`)).map((row) => row.name);
  const keys = await prisma.$queryRawUnsafe<ForeignKey[]>(`
    SELECT child.relname AS child, parent.relname AS parent,
           ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.i) AS "childColumns",
           ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.i) AS "parentColumns"
    FROM pg_constraint c
    JOIN pg_class child ON child.oid = c.conrelid JOIN pg_namespace cn ON cn.oid = child.relnamespace AND cn.nspname = 'public'
    JOIN pg_class parent ON parent.oid = c.confrelid JOIN pg_namespace pn ON pn.oid = parent.relnamespace AND pn.nspname = 'public'
    WHERE c.contype = 'f' AND c.confdeltype IN ('a', 'r')`); // cascades and set-null take care of themselves

  const own = `"business_id" = '${businessId}'::uuid`;
  const steps: Array<{ table: string; where: string }> = [];
  for (const table of tables.filter((item) => !KEPT.has(item)).sort()) steps.push(...plan(table, own, keys));
  // A row deleted through one parent is not deleted again through another.
  const seen = new Set<string>();
  const ordered = steps.filter((step) => { const key = `${step.table}|${step.where}`; if (seen.has(key)) return false; seen.add(key); return true; });

  const counts = async (runner: Runner) => {
    const result: Array<[string, number]> = [];
    for (const table of tables.filter((item) => !KEPT.has(item)).sort()) {
      const [row] = await runner.$queryRawUnsafe<Array<{ count: number }>>(`SELECT COUNT(*)::int AS count FROM ${ident(table)} WHERE ${own}`);
      if (row.count) result.push([table, row.count]);
    }
    return result;
  };
  const before = await counts(prisma);
  console.log(`Cửa hàng "${business.name}" (${businessId}). Dòng của cửa hàng sẽ xoá:`);
  for (const [table, count] of before) console.log(`  ${table}: ${count}`);
  console.log(`Giữ lại: ${[...KEPT].join(", ")}.`);
  if (!execute) { console.log("Chỉ đếm. Thêm --execute để xoá."); return; }

  await prisma.$transaction(async (tx) => {
    let deleted = 0;
    for (const step of ordered) deleted += await tx.$executeRawUnsafe(`DELETE FROM ${ident(step.table)} WHERE ${step.where}`);
    const left = await counts(tx as unknown as Runner);
    if (left.length) throw new Error(`Còn sót: ${left.map(([table, count]) => `${table}=${count}`).join(", ")}.`);
    console.log(`Đã xoá ${deleted} dòng.`);
  }, { timeout: 600_000, maxWait: 30_000 });
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }).finally(() => prisma.$disconnect());

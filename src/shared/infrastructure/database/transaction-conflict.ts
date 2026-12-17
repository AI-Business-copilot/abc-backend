/** Prisma can surface PostgreSQL commit failures directly through the driver adapter. */
export function isTransactionConflict(error: unknown): boolean {
  const pending: unknown[] = [error];
  const visited = new Set<object>();
  while (pending.length && visited.size < 16) {
    const value = pending.shift();
    if (!value || typeof value !== "object" || visited.has(value)) continue;
    visited.add(value);
    const source = value as Record<string, unknown>;
    if (source.code === "P2034" || source.kind === "TransactionWriteConflict") return true;
    if ([source.code, source.originalCode, source.sqlState].some(code => code === "40001" || code === "40P01")) return true;
    pending.push(source.cause, source.meta, source.driverAdapterError);
  }
  return false;
}

import { Prisma } from "@prisma/client";

/**
 * The demo shop script replays past days through the real services, with the process clock set to each simulated
 * moment. The few places that ask the database for the time (instead of the process) ask here first, so they follow
 * the simulated day too. Only that script turns this on; a running server never does, and then the database clock is
 * used exactly as before.
 */
let simulated = false;

export function useProcessClock(on: boolean) {
  simulated = on;
}

/** The simulated moment while demo data is being made; null otherwise. */
export function demoNow(): Date | null {
  return simulated ? new Date() : null;
}

/** `NOW()` for raw SQL: the database clock, or the simulated moment while demo data is being made. */
export function sqlNow(): Prisma.Sql {
  const now = demoNow();
  return now ? Prisma.sql`${now}::timestamptz` : Prisma.sql`NOW()`;
}

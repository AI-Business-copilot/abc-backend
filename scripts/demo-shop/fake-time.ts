import { useProcessClock } from "../../src/shared/dates/demo-clock";

/**
 * Moves this process's clock to a past moment, so every service called afterwards stamps its rows (created_at,
 * business dates, "today" checks) as if it ran then. Time keeps flowing from that moment at the normal speed.
 * Importing this file replaces the global Date; only the demo shop script imports it.
 */
const Real = Date;
let offset = 0;

const shifted = () => Real.now() + offset;

const Fake = new Proxy(Real, {
  construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [shifted()], newTarget),
  apply: () => new Real(shifted()).toString(),
  get: (target, key, receiver) => (key === "now" ? shifted : Reflect.get(target, key, receiver)),
});

globalThis.Date = Fake;
useProcessClock(true);

/** From now on the clock reads `at` (and moves on from there). */
export function setNow(at: Date | number) {
  offset = +at - Real.now();
}

/** Back to the real time. */
export function resetNow() {
  offset = 0;
}

export const realNow = () => new Real(Real.now());

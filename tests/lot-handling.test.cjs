const assert = require("node:assert/strict");
const { test } = require("node:test");
require("ts-node/register/transpile-only");

const databasePath = require.resolve("../src/shared/infrastructure/database/prisma.client.ts");
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: { prisma: {} } };

const { handlingOf, withLiveLotHandling } = require("../src/modules/inventory/services/lot-handling.ts");

test("alerts keep their stored handling when they have none or when the lots cannot be read", async () => {
  const plain = [{ lotItemId: null, metrics: {} }, { lotItemId: "lot-1", metrics: { stage: "CLEARANCE" } }];
  assert.equal(await withLiveLotHandling("biz-1", plain), plain, "nothing to refresh, nothing read");
  const stored = [{ lotItemId: "lot-1", metrics: { lotHandling: { nextAction: "RETURN" } } }];
  const original = console.warn; console.warn = () => {};
  try {
    // The mocked database has no lot table: the stored handling stays.
    assert.deepEqual(await withLiveLotHandling("biz-1", stored), stored);
  } finally { console.warn = original; }
});

const terms = (over = {}) => ({
  supplier: { id: "s-1", name: "NCC A", isActive: true }, receipt: { id: "r-1", code: "PN-1", itemId: "i-1", receivedAt: null },
  returnable: true, refundPct: 50, minDaysLeft: 14, maxDaysLeft: 30, minOrderQty: null, orderedQty: 24, source: "RECEIPT", ...over,
});
// The lot expires on 2027-01-05; `today` sets how many days it has left.
const lot = (today, over = {}) => handlingOf({
  lotItemId: "lot-1", expirationDate: "2027-01-05", today, clearanceDays: 30, onHand: 30, damaged: 0, status: "WARNING", quarantineQty: null,
  terms: terms(), cap: null, ...over,
});

test("before the mark nothing is to be done; at the mark a lot in its window goes back", () => {
  const before = lot("2026-11-01");
  assert.deepEqual([before.daysToExpiry, before.stage, before.nextAction, before.return.status, before.handling], [65, "BEFORE_MARK", "NONE", "NOT_YET", "RETURN"]);
  const at = lot("2026-12-10");
  assert.deepEqual([at.daysToExpiry, at.stage, at.return.status, at.nextAction, at.return.returnableQty], [26, "AT_MARK", "ELIGIBLE", "RETURN", 30]);
  assert.deepEqual([at.markDate, at.return.opensOn, at.return.deadline], ["2026-12-06", "2026-12-06", "2026-12-22"]);
});

test("the supplier's window moves the mark up when it opens before the SKU's mark", () => {
  const early = lot("2026-11-22", { terms: terms({ minDaysLeft: 20, maxDaysLeft: 45 }) });
  assert.deepEqual([early.markDays, early.markBy, early.markDate, early.stage, early.nextAction], [45, "SUPPLIER", "2026-11-21", "AT_MARK", "RETURN"]);
  const late = lot("2026-12-06", { terms: terms({ minDaysLeft: 5, maxDaysLeft: 20 }) });
  assert.deepEqual([late.markDays, late.markBy, late.stage, late.return.status], [30, "SKU", "AT_MARK", "NOT_YET"]);
  assert.equal(late.nextAction, "QUARANTINE", "off the shelf at the mark, back to the supplier once the window opens");
  assert.equal(lot("2026-12-06", { terms: terms({ minDaysLeft: 5, maxDaysLeft: 20 }), status: "QUARANTINED", quarantineQty: 30 }).nextAction, "WAIT_RETURN");
});

test("past the window, or with no return, the lot is quarantined and then waits for its expiry", () => {
  const passed = lot("2026-12-25");
  assert.deepEqual([passed.daysToExpiry, passed.return.status, passed.handling, passed.nextAction], [11, "WINDOW_PASSED", "QUARANTINE", "QUARANTINE"]);
  assert.equal(lot("2026-12-25", { status: "QUARANTINED", quarantineQty: 30 }).nextAction, "WAIT_EXPIRY");
  assert.equal(lot("2026-12-10", { terms: terms({ returnable: false, refundPct: null, minDaysLeft: null, maxDaysLeft: null }) }).return.status, "NOT_RETURNABLE");
  assert.equal(lot("2026-12-10", { terms: terms({ returnable: null, refundPct: null, minDaysLeft: null, maxDaysLeft: null, source: "NONE" }) }).return.status, "NOT_STATED");
  const short = lot("2026-12-10", { terms: terms({ returnable: false, refundPct: null, minDaysLeft: null, maxDaysLeft: null, minOrderQty: 36, orderedQty: 24 }) });
  assert.deepEqual([short.return.status, short.nextAction], ["BELOW_MIN_ORDER", "QUARANTINE"]);
  assert.deepEqual([lot("2027-01-05").stage, lot("2027-01-05").nextAction], ["EXPIRED", "SCRAP"]);
});

test("a returnable lot with no window goes back from the SKU's mark to its expiry", () => {
  const legacy = lot("2026-12-30", { terms: terms({ minDaysLeft: null, maxDaysLeft: null }) });
  assert.deepEqual([legacy.return.windowStated, legacy.return.minDaysLeft, legacy.return.maxDaysLeft, legacy.return.status], [false, 0, 30, "ELIGIBLE"]);
});

test("the supplier's cap for the cycle limits what can go back now", () => {
  const partly = lot("2026-12-10", { cap: { maxQty: 50, cycle: "MONTH", used: 40 } });
  assert.deepEqual([partly.return.status, partly.return.returnableQty, partly.return.cap.remaining, partly.return.cap.cycleStart], ["ELIGIBLE", 10, 10, "2026-12-01"]);
  const full = lot("2026-12-10", { cap: { maxQty: 50, cycle: "MONTH", used: 55 } });
  assert.deepEqual([full.return.status, full.return.returnableQty, full.handling, full.nextAction], ["CAP_REACHED", 0, "QUARANTINE", "QUARANTINE"]);
});

test("defective quarantined units do not go back; what was returned is reported with the lot", () => {
  const mixed = lot("2026-12-10", { status: "QUARANTINED", quarantineQty: 10, defectiveQty: 4, onHand: 20 });
  assert.deepEqual([mixed.stock, mixed.quarantined, mixed.defective, mixed.onShelf, mixed.return.returnableQty, mixed.nextAction], [20, 10, 4, 10, 16, "RETURN"]);
  // All of the lot is defective: nothing can go back, so it is quarantined in full and waits for its expiry.
  const broken = lot("2026-12-25", { status: "QUARANTINED", quarantineQty: 20, defectiveQty: 20, onHand: 20 });
  assert.deepEqual([broken.return.returnableQty, broken.quarantine, broken.nextAction], [0, "FULL", "WAIT_EXPIRY"]);
  const allDefective = lot("2026-12-10", { status: "QUARANTINED", quarantineQty: 5, defectiveQty: 5, onHand: 5 });
  assert.deepEqual([allDefective.return.status, allDefective.return.returnableQty, allDefective.nextAction], ["ELIGIBLE", 0, "WAIT_EXPIRY"]);
  // The defective count never exceeds what is quarantined.
  assert.equal(lot("2026-12-10", { status: "QUARANTINED", quarantineQty: 2, defectiveQty: 9 }).defective, 2);
  // Part of the lot went back already: the rest is what is left to return or quarantine.
  const partly = lot("2026-12-10", { onHand: 12, returned: { quantity: 18, slips: 2, lastAt: "2026-12-08T03:00:00.000Z" } });
  assert.deepEqual([partly.returned.quantity, partly.returned.slips, partly.stock, partly.return.returnableQty], [18, 2, 12, 12]);
  assert.deepEqual(lot("2026-12-10").returned, { quantity: 0, slips: 0, lastAt: null });
});

test("the quarantine count says whether none, part or all of the lot is off the shelf", () => {
  assert.equal(lot("2026-12-25").quarantine, "NONE");
  const part = lot("2026-12-25", { status: "QUARANTINED", quarantineQty: 20 });
  assert.deepEqual([part.quarantine, part.quarantined, part.stock, part.nextAction], ["PARTIAL", 20, 30, "QUARANTINE"]);
  assert.equal(lot("2026-12-25", { status: "QUARANTINED", quarantineQty: 40 }).quarantined, 30, "never more than the stock");
  assert.equal(lot("2026-12-25", { status: "QUARANTINED", quarantineQty: null }).quarantine, "FULL", "a lot quarantined before counts were kept is wholly off the shelf");
  assert.equal(lot("2026-12-25", { onHand: 0 }).nextAction, "NONE");
});

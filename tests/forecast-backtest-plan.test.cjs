require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildTimeline, demandOn, planStock, eachDay, STANDARD_PRODUCTS, STRESS_PRODUCTS, SCENARIOS } = require("../scripts/forecast-backtest-plan");

const timeline = buildTimeline("2026-12-05");
const product = (code) => STANDARD_PRODUCTS.find((item) => item.code === code);

test("checkpoints are weekly, each block reaches the day before the next and the last one reaches yesterday", () => {
  assert.deepEqual(timeline.checkpoints, ["2026-10-31", "2026-11-07", "2026-11-14", "2026-11-21", "2026-11-28"]);
  assert.deepEqual(timeline.blocks.map((block) => [block.from, block.to]), [
    ["2026-10-31", "2026-11-06"], ["2026-11-07", "2026-11-13"], ["2026-11-14", "2026-11-20"], ["2026-11-21", "2026-11-27"], ["2026-11-28", "2026-12-04"],
  ]);
  assert.equal(timeline.firstDay, "2026-09-01");
  assert.equal(eachDay("2026-09-01", "2026-10-30").length, 60);
});

test("demand is repeatable and follows the scenario only after the first forecast", () => {
  const up = product("AK-GIO");
  const match = { ...up, scenario: "MATCH" };
  assert.equal(demandOn(up, "2026-10-01", timeline), demandOn(up, "2026-10-01", timeline));
  // History is the same whatever the scenario: the forecast sees the same past.
  for (const day of eachDay("2026-09-01", "2026-10-30")) assert.equal(demandOn(up, day, timeline), demandOn(match, day, timeline));
  const weeks = (item, week) => eachDay("2026-10-31", "2026-12-04").slice(week * 7, week * 7 + 7).reduce((sum, day) => sum + demandOn(item, day, timeline), 0);
  for (let week = 0; week < 5; week++) {
    const ratio = weeks(up, week) / weeks(match, week);
    assert.ok(Math.abs(ratio - SCENARIOS.UP.factors[week]) < 0.2, `week ${week}: ${ratio}`);
  }
  const spike = product("MU-LT");
  assert.ok(weeks(spike, 1) > weeks({ ...spike, scenario: "MATCH" }, 1) * 1.8);
  assert.ok(Math.abs(weeks(spike, 2) / weeks({ ...spike, scenario: "MATCH" }, 2) - 1) < 0.01);
});

test("stock never runs out except for the product made to run out, whose week is cut short and then restocked", () => {
  for (const item of STANDARD_PRODUCTS.filter((entry) => entry.scenario !== "STOCKOUT")) {
    const plan = planStock(item, timeline);
    assert.ok(plan.days.every((day) => day.sold === day.demand), item.code);
    assert.ok(plan.days.every((day) => day.balanceAfter >= 15), item.code);
  }
  const plan = planStock(product("GIAY-TT"), timeline);
  const short = plan.days.filter((day) => day.sold < day.demand);
  assert.ok(short.length >= 2);
  assert.ok(short.every((day) => day.day >= "2026-11-17" && day.day < "2026-11-21"));
  assert.ok(plan.days.filter((day) => day.day >= "2026-11-17" && day.day < "2026-11-21" && day.balanceAfter === 0).length >= 3);
  assert.equal(plan.days.find((day) => day.restock > 0).day, "2026-11-21");
  assert.equal(plan.days[plan.days.length - 1].balanceAfter, 15);
});

test("what is on the shelf at the end is the opening stock plus restocks minus what was sold", () => {
  for (const item of STANDARD_PRODUCTS) {
    const plan = planStock(item, timeline);
    const sold = plan.days.reduce((sum, day) => sum + day.sold, 0);
    const restock = plan.days.reduce((sum, day) => sum + day.restock, 0);
    assert.equal(plan.opening + restock - sold, plan.days[plan.days.length - 1].balanceAfter, item.code);
  }
});

test("the stress set is the standard one plus four products that stay far off", () => {
  assert.deepEqual(STRESS_PRODUCTS.slice(0, STANDARD_PRODUCTS.length), STANDARD_PRODUCTS);
  const extra = STRESS_PRODUCTS.slice(STANDARD_PRODUCTS.length);
  assert.equal(extra.length, 4);
  assert.deepEqual(extra.map((item) => item.scenario).sort(), ["DOWN", "DOWN", "ERRATIC", "ERRATIC"]);
  assert.equal(new Set(STRESS_PRODUCTS.map((item) => item.code)).size, STRESS_PRODUCTS.length);
});

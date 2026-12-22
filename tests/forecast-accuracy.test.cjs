require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { accuracyWindows, computeCorrection, correctionsOf, scalesOf, measureAccuracy, CORRECTION } = require("../src/modules/ai-forecast/forecast-accuracy");

const week = (actual, predicted, rawPredicted = predicted, status = "COMPARABLE") =>
  ({ days: 7, status, actual, predicted, rawPredicted });
const item = (asOf, evaluation) => ({ asOf, evaluations: [evaluation, { days: 14, status: "PENDING", actual: null, predicted: 0, rawPredicted: 0 }] });
/** "d3" is the third week of the fixture (a real date, a week after "d2"). */
const dayOf = (name) => (/^d\d+$/.test(name) ? new Date(Date.UTC(2026, 9, 1 + 7 * Number(name.slice(1)))).toISOString().slice(0, 10) : name);
const win = (asOf, actual, predicted, rawPredicted = predicted) => ({ asOf: dayOf(asOf), actual, predicted, rawPredicted });

test("only comparable 7-day weeks count, newest first and a week apart", () => {
  const windows = accuracyWindows([
    item("2026-11-01", week(10, 10)),
    item("2026-11-05", week(11, 10)),
    item("2026-11-08", week(12, 10)),
    item("2026-11-15", week(13, 10, 10, "STOCKOUT")),
    item("2026-11-22", week(14, 10, 10, "PARTIAL_START")),
    item("2026-11-29", week(15, 10)),
    item("2026-12-01", { days: 7, status: "COMPARABLE", actual: 5, predicted: 0, rawPredicted: 0 }),
  ]);
  assert.deepEqual(windows.map((w) => w.asOf), ["2026-11-29", "2026-11-08", "2026-11-01"]);
});

test("a product sold a lot more than forecast for two weeks in a row is raised by two thirds of the gap, and never past the limit", () => {
  const two = computeCorrection([win("d2", 160, 100), win("d1", 160, 100)]);
  assert.deepEqual([two.reason, two.windows, two.medianRatio], ["APPLIED", 2, 1.6]);
  assert.equal(two.scale, 1.4);
  assert.equal(computeCorrection([win("d3", 160, 100), win("d2", 160, 100), win("d1", 160, 100)]).scale, 1.45);
  assert.equal(computeCorrection([win("d2", 300, 100), win("d1", 300, 100)]).scale, CORRECTION.max);
});

test("a product sold much less than forecast is lowered, down to the lower limit", () => {
  assert.equal(computeCorrection([win("d2", 80, 100), win("d1", 80, 100)]).scale, 0.87);
  assert.equal(computeCorrection([win("d2", 40, 100), win("d1", 40, 100)]).scale, CORRECTION.min);
});

test("nothing is corrected from one week, one odd week, mixed directions or a forecast that is only a little off", () => {
  assert.equal(computeCorrection([win("d1", 200, 100)]).reason, "NOT_ENOUGH_WINDOWS");
  assert.equal(computeCorrection([]).scale, 1);
  // A spike followed by weeks in line with the forecast.
  assert.equal(computeCorrection([win("d3", 100, 100), win("d2", 100, 100), win("d1", 200, 100)]).reason, "INCONSISTENT");
  // The newest week is back in line: the correction fades.
  assert.equal(computeCorrection([win("d3", 100, 100), win("d2", 160, 100), win("d1", 160, 100)]).reason, "INCONSISTENT");
  assert.equal(computeCorrection([win("d2", 150, 100), win("d1", 60, 100)]).reason, "INCONSISTENT");
  assert.equal(computeCorrection([win("d2", 105, 100), win("d1", 108, 100)]).reason, "INCONSISTENT");
  assert.equal(computeCorrection([win("d2", 105, 100), win("d1", 108, 100)]).scale, 1);
});

test("the ratio is against the forecast before its correction, so a corrected forecast that now matches does not undo itself", () => {
  // The model said 100, the correction made it 140, and 160 sold: the ratio is still 1.6, not 1.14.
  const windows = [win("d2", 160, 140, 100), win("d1", 160, 140, 100)];
  assert.equal(computeCorrection(windows).scale, 1.4);
});

test("scales are only sent for the products that are corrected", () => {
  const map = new Map([["up", [win("d2", 160, 100), win("d1", 160, 100)]], ["flat", [win("d2", 100, 100), win("d1", 100, 100)]]]);
  const corrections = correctionsOf(map);
  assert.deepEqual([...scalesOf(corrections)], [["up", 1.4]]);
  assert.equal(corrections.get("flat").reason, "INCONSISTENT");
});

test("what the admin is told follows the level, and a drift shared by all products can still be followed by a correction first", () => {
  const { recommendationOf } = require("../src/modules/ai-forecast/forecast-health.service");
  assert.equal(recommendationOf({ level: "RETRAIN", pattern: "SCATTERED" }), "RETRAIN");
  assert.equal(recommendationOf({ level: "RETRAIN", pattern: "SYSTEMATIC" }), "RETRAIN_AFTER_CORRECTION");
  assert.equal(recommendationOf({ level: "WATCH", pattern: "SCATTERED" }), "WATCH");
  assert.equal(recommendationOf({ level: "OK", pattern: null }), "NONE");
  assert.equal(recommendationOf({ level: "INSUFFICIENT", pattern: null }), "NONE");
});

const shop = (specs) => new Map(specs.map(([id, windows]) => [id, windows]));
const pair = (actual, predicted, raw = predicted) => [win("d2", actual, predicted, raw), win("d1", actual, predicted, raw)];

test("a shop whose forecasts match is fine, and one with too little history is not judged", () => {
  const matching = shop([["a", pair(100, 102)], ["b", pair(80, 78)], ["c", pair(60, 62)], ["d", pair(50, 49)]]);
  const fine = measureAccuracy(matching, new Map(), "2026-12-05");
  assert.equal(fine.level, "OK");
  assert.ok(fine.error < 0.05);
  assert.equal(fine.pattern, null);
  assert.equal(measureAccuracy(shop([["a", pair(100, 100)]]), new Map(), "2026-12-05").level, "INSUFFICIENT");
});

test("a shop with some products off is watched, and one where many stay far off is flagged for retraining", () => {
  const watched = shop([["a", pair(100, 60)], ["b", pair(80, 80)], ["c", pair(60, 60)], ["d", pair(50, 50)]]);
  const result = measureAccuracy(watched, new Map(), "2026-12-05");
  assert.equal(result.level, "WATCH");
  assert.equal(result.largeShare, 0.25);
  const many = shop([["a", pair(100, 50)], ["b", pair(80, 160)], ["c", pair(60, 20)], ["d", pair(50, 50)], ["e", pair(70, 70)]]);
  assert.equal(measureAccuracy(many, new Map(), "2026-12-05").level, "RETRAIN");
});

test("a high overall error carried by a few big products asks for retraining only when it lasts two analyses in a row", () => {
  const bigOff = shop([["a", pair(1000, 500)], ["b", pair(100, 100)], ["c", pair(100, 100)], ["d", pair(100, 100)], ["e", pair(100, 100)]]);
  const first = measureAccuracy(bigOff, new Map(), "2026-12-05", null);
  assert.ok(first.error > 0.3);
  assert.equal(first.largeShare, 0.2);
  assert.equal(first.level, "WATCH");
  assert.equal(measureAccuracy(bigOff, new Map(), "2026-12-05", { error: 0.1 }).level, "WATCH");
  assert.equal(measureAccuracy(bigOff, new Map(), "2026-12-05", { error: 0.35 }).level, "RETRAIN");
});

test("drift that all products share is told apart from errors that go every way, and corrections are counted", () => {
  // Forecasts already match after their correction: nothing to report, but the corrections are counted.
  const corrected = shop([["a", pair(150, 150, 100)], ["b", pair(160, 160, 100)], ["c", pair(150, 150, 100)], ["d", pair(170, 170, 100)], ["e", pair(150, 150, 100)]]);
  const fine = measureAccuracy(corrected, new Map([["a", { scale: 1.4, reason: "APPLIED", windows: 2, medianRatio: 1.5 }]]), "2026-12-05");
  assert.deepEqual([fine.level, fine.pattern, fine.corrected, fine.error], ["OK", null, 1, 0]);
  assert.ok(fine.rawError > 0.3);
  // Every product sold more than forecast and nothing corrected it: one shared drift.
  const raw = shop([["a", pair(150, 100)], ["b", pair(150, 100)], ["c", pair(150, 100)], ["d", pair(150, 100)], ["e", pair(150, 100)]]);
  const shared = measureAccuracy(raw, new Map(), "2026-12-05");
  assert.deepEqual([shared.level, shared.pattern, shared.rawBias], ["RETRAIN", "SYSTEMATIC", -0.333]);
  const mixed = shop([["a", pair(150, 100)], ["b", pair(60, 100)], ["c", pair(150, 100)], ["d", pair(60, 100)], ["e", pair(100, 100)]]);
  assert.equal(measureAccuracy(mixed, new Map(), "2026-12-05").pattern, "SCATTERED");
});

test("a product selling a few units a week is not corrected for what chance alone explains, a busy one with the same gap is", () => {
  // 6 sold where 5 were forecast, then 7 where 5: 20% and 40% off in the same direction, but 13 units against 10 is chance.
  const slow = computeCorrection([win("d2", 6, 5), win("d1", 7, 5)]);
  assert.deepEqual([slow.scale, slow.reason], [1, "WITHIN_NOISE"]);
  // Six weeks of 7 sold where 5 were forecast (42 against 30) is still within chance; six weeks of 8 (48 against 30) is not.
  assert.equal(computeCorrection(["d6", "d5", "d4", "d3", "d2", "d1"].map((day) => win(day, 7, 5))).reason, "WITHIN_NOISE");
  const steady = computeCorrection(["d6", "d5", "d4", "d3", "d2", "d1"].map((day) => win(day, 8, 5)));
  assert.deepEqual([steady.reason, steady.scale], ["APPLIED", 1.5]);
  // The same 30% gap on a product selling a hundred a week is corrected at once.
  assert.equal(computeCorrection([win("d2", 130, 100), win("d1", 130, 100)]).reason, "APPLIED");
});

test("products selling a few units a week are not called far off, nor the shop flagged, for errors chance alone explains", () => {
  // Five products at about six a week, each off by two or three units a week either way: what chance gives at that volume.
  const slow = shop(["a", "b", "c", "d", "e"].map((id, index) => [id, [win("d4", index % 2 ? 8 : 4, 6), win("d3", 6, 6), win("d2", index % 2 ? 4 : 9, 6), win("d1", 7, 6)]]));
  const result = measureAccuracy(slow, new Map(), "2026-12-05", { error: 0.33 });
  assert.ok(result.error > 0.2, `error ${result.error}`);
  assert.ok(result.chanceError > result.error * 0.9, `chance ${result.chanceError}`);
  assert.equal(result.largeShare, 0);
  assert.equal(result.level, "OK");
  // Twice what they forecast, week after week: far beyond chance, so still flagged.
  const off = shop(["a", "b", "c", "d", "e"].map((id) => [id, ["d4", "d3", "d2", "d1"].map((day) => win(day, 12, 6))]));
  const flagged = measureAccuracy(off, new Map(), "2026-12-05");
  assert.equal(flagged.largeShare, 1);
  assert.equal(flagged.level, "RETRAIN");
});

test("the level is read on ordinary days only, so a misjudged promotion or gift season is not carried into ordinary weeks", () => {
  const { ordinaryWindows, levelWindows } = require("../src/modules/ai-forecast/forecast-accuracy");
  const { addDays } = require("../src/modules/ai-insights/snapshot/build-snapshot");
  // Four weeks of a product forecast at 20 a day (the shop's factors had already doubled the special days from 10); its
  // ordinary days sold as forecast, its promotion and gift days three times the plain forecast.
  const days = [];
  for (const asOf of ["2026-11-01", "2026-11-08", "2026-11-15", "2026-11-22"]) {
    for (let step = 1; step <= 7; step++) {
      const special = step <= 3;
      const tag = step === 1 ? { plannedDiscount: 0.2, actualDiscount: 0.2 } : {};
      days.push({
        block: `v|${asOf}`, variantId: "v", asOf, day: addDays(asOf, step), predicted: special ? 10 : 20, factor: special ? 2 : 1,
        actual: special ? 30 : 20, plannedDiscount: 0, actualDiscount: 0, events: special && step > 1 ? [{ group: "gift", phase: "BUILDUP", occasion: "x" }] : [], ...tag,
      });
    }
  }
  const windows = ordinaryWindows(days).get("v");
  assert.deepEqual(windows.map((w) => w.asOf), ["2026-11-22", "2026-11-15", "2026-11-08", "2026-11-01"]);
  assert.deepEqual([windows[0].actual, windows[0].rawPredicted], [80, 80]);
  assert.equal(computeCorrection(windows).scale, 1);
  // Read over whole weeks the same product looked 25% under-forecast and would have been raised.
  assert.equal(computeCorrection(windows.map((w) => ({ ...w, actual: w.actual + 90, rawPredicted: w.rawPredicted + 60 }))).reason, "APPLIED");
  // A week with fewer than three ordinary days says nothing; a product never judged day by day keeps its whole weeks.
  const thin = days.filter((day) => !(day.asOf === "2026-11-22" && day.day > "2026-11-25" && day.day < "2026-11-28"));
  assert.equal(ordinaryWindows(thin).get("v").length, 3);
  const level = levelWindows(days, new Map([["v", [win("d1", 1, 1)]], ["fallback", [win("d2", 9, 5)]]]));
  assert.equal(level.get("v").length, 4);
  assert.deepEqual(level.get("fallback"), [win("d2", 9, 5)]);
  // A judged product whose weeks were all special has no ordinary week yet: it waits instead of going unlisted.
  const special = days.filter((day) => day.day <= addDays(day.asOf, 3)).map((day) => ({ ...day, block: `s|${day.asOf}`, variantId: "s" }));
  const waiting = levelWindows([...days, ...special], new Map([["s", [win("d3", 9, 5)]]]));
  assert.deepEqual(waiting.get("s"), []);
  assert.equal(computeCorrection(waiting.get("s")).reason, "NOT_ENOUGH_WINDOWS");
});

test("the decision carries what the screen shows of it: the weeks read, how many must agree and the band chance explains", () => {
  const mixed = computeCorrection([{ ...win("d3", 3, 10), days: 4 }, win("d2", 14, 10), win("d1", 10, 10)]);
  assert.equal(mixed.reason, "INCONSISTENT");
  assert.deepEqual(mixed.weeks[0], { from: "2026-10-23", to: "2026-10-29", days: 4, actual: 3, predicted: 10 });
  assert.equal(mixed.weeks[2].days, 7);
  assert.equal(mixed.recent, 3);
  assert.deepEqual(mixed.noise, { ratio: 0.9, low: 0.639, high: 1.564 });
  // One week: nothing to weigh against chance yet.
  assert.equal(computeCorrection([win("d1", 200, 100)]).noise, null);
  assert.equal(computeCorrection([win("d2", 160, 100), win("d1", 160, 100)]).recent, 2);
});

test("only weeks of the model behind the latest forecast correct the level, so a new model starts with no correction", () => {
  const { ordinaryWindows, levelWindows } = require("../src/modules/ai-forecast/forecast-accuracy");
  const { addDays } = require("../src/modules/ai-insights/snapshot/build-snapshot");
  // Three ordinary weeks of the old model selling 40% over its forecast, then one of the new model selling as forecast.
  const days = [];
  for (const [asOf, model, actual] of [["2026-11-01", "old", 14], ["2026-11-08", "old", 14], ["2026-11-15", "old", 14], ["2026-11-22", "new", 10]]) {
    for (let step = 1; step <= 7; step++) {
      days.push({
        block: `v|${asOf}`, variantId: "v", asOf, day: addDays(asOf, step), predicted: 10, factor: 1, actual,
        plannedDiscount: 0, actualDiscount: 0, events: [], modelVersion: model,
      });
    }
  }
  assert.deepEqual(ordinaryWindows(days).get("v").map((w) => w.modelVersion), ["new", "old", "old", "old"]);
  const fresh = levelWindows(days, new Map(), new Map([["v", "new"]]));
  assert.deepEqual(fresh.get("v").map((w) => w.asOf), ["2026-11-22"]);
  assert.equal(computeCorrection(fresh.get("v")).reason, "NOT_ENOUGH_WINDOWS");
  // The night the service changes model the latest forecast is still the old model's: its weeks keep counting until then.
  const before = levelWindows(days.filter((day) => day.modelVersion === "old"), new Map(), new Map([["v", "old"]])).get("v");
  assert.deepEqual([before.length, computeCorrection(before).reason], [3, "APPLIED"]);
  // Once the new model's first forecast is the latest, the old model's weeks no longer count, even before its own are judged.
  assert.deepEqual(levelWindows(days.filter((day) => day.modelVersion === "old"), new Map(), new Map([["v", "new"]])).get("v"), []);
  // Without the map the newest week's model is taken; a fallback-only product is filtered the same way.
  assert.deepEqual(levelWindows(days, new Map()).get("v").map((w) => w.modelVersion), ["new"]);
  const whole = [{ ...win("d3", 10, 10), modelVersion: "new" }, { ...win("d2", 14, 10), modelVersion: "old" }];
  assert.deepEqual(levelWindows([], new Map([["f", whole]]), new Map([["f", "new"]])).get("f"), [whole[0]]);
  // Forecasts recorded before the model was stored count together, as before.
  const legacy = [win("d2", 14, 10), win("d1", 14, 10)];
  assert.equal(levelWindows([], new Map([["f", legacy]])).get("f").length, 2);
});

test("the comparable weeks carry the model that made the forecast", () => {
  const windows = accuracyWindows([{ ...item("2026-11-01", week(10, 10)), modelVersion: "V4-deploy-price-abc" }, item("2026-11-08", week(10, 10))]);
  assert.deepEqual(windows.map((w) => w.modelVersion), [undefined, "V4-deploy-price-abc"]);
});

test("a correction that waits only because the model changed says since when the new model forecasts", () => {
  const { withModelChange } = require("../src/modules/ai-forecast/forecast-accuracy");
  const { currentModelSince } = require("../src/modules/ai-forecast/forecast-factors.service");
  const at = (asOf, modelVersion) => ({ asOf, issuedAt: new Date(`${asOf}T02:00:00Z`), ...(modelVersion ? { modelVersion } : {}) });
  assert.equal(currentModelSince([at("2026-12-23", "new"), at("2026-12-21", "new"), at("2026-12-20", "old"), at("2026-12-19", "old")]), "2026-12-21");
  assert.equal(currentModelSince([at("2026-12-21", "new"), at("2026-12-20")]), "2026-12-21");
  assert.equal(currentModelSince([at("2026-12-21", "old"), at("2026-12-20", "old")]), null);
  assert.equal(currentModelSince([]), null);
  const waiting = computeCorrection([]);
  const applied = computeCorrection([win("d2", 160, 100), win("d1", 160, 100)]);
  const marked = withModelChange(new Map([["a", waiting], ["b", applied], ["c", waiting]]), new Map([["a", "2026-12-21"], ["b", "2026-12-01"]]));
  assert.equal(marked.get("a").modelSince, "2026-12-21");
  assert.equal(marked.get("b").modelSince, undefined);
  assert.equal(marked.get("c").modelSince, undefined);
});

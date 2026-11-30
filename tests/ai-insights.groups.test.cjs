require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { INSIGHT_GROUPS, INSIGHT_GROUP_TYPES, INSIGHT_TYPES, groupOfType } = require("../src/modules/ai-insights/types.ts");

test("every insight type belongs to exactly one owner-facing group", () => {
  for (const type of INSIGHT_TYPES) {
    const owners = INSIGHT_GROUPS.filter((group) => INSIGHT_GROUP_TYPES[group].includes(type));
    assert.deepEqual(owners, [groupOfType(type)], type);
  }
});

test("groups keep revenue-at-risk and cost-at-risk apart", () => {
  assert.deepEqual([...INSIGHT_GROUP_TYPES.out_of_stock].sort(), ["LOW_STOCK", "STOCKOUT_RISK"]);
  assert.deepEqual([...INSIGHT_GROUP_TYPES.expiry], ["EXPIRATION_RISK"]);
});

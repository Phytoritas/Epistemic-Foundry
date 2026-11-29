import assert from "node:assert/strict";
import test from "node:test";

import {
  boundEvolutionQuiescenceTimeout,
} from "../../plugins/epistemic-foundry/src/python-runtime.mjs";

test("evolution quiescence uses the bounded evolution process budget", () => {
  assert.equal(boundEvolutionQuiescenceTimeout(), 30 * 60_000);
  assert.equal(boundEvolutionQuiescenceTimeout(90_000), 90_000);
  assert.equal(boundEvolutionQuiescenceTimeout(60 * 60_000), 30 * 60_000);
  assert.equal(boundEvolutionQuiescenceTimeout(0), 30 * 60_000);
  assert.equal(boundEvolutionQuiescenceTimeout(-1), 30 * 60_000);
  assert.equal(boundEvolutionQuiescenceTimeout(Number.NaN), 30 * 60_000);
  assert.equal(boundEvolutionQuiescenceTimeout("90000"), 30 * 60_000);
});

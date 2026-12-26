import assert from "node:assert/strict";
import { test } from "node:test";
import { PARAM_KEYS, STRATEGIES, STRATEGY_NAMES } from "@m3t4/sim";
import { featureVector } from "../novelty.js";
import { ROSTER_LIMITS } from "../roster-limits.js";

// ROSTER_ACCEPTANCE.md, "Diversity (hard)": the rules that need no matches played.
const vectors = STRATEGY_NAMES.map((name) => ({ name, vector: featureVector(STRATEGIES[name]) }));

test("no two presets are near duplicates", () => {
  // Installed before this test. Remove the pair when one of the two is retuned.
  const known = ["disruptor + standby"];
  const close: string[] = [];
  vectors.forEach((a, index) => {
    for (const b of vectors.slice(index + 1)) {
      const distance = Math.hypot(...a.vector.map((value, axis) => value - b.vector[axis]));
      if (distance < ROSTER_LIMITS.presetDistance) close.push([a.name, b.name].sort().join(" + "));
    }
  });
  assert.deepEqual(close, known);
});

// The game derives hallucination from the points spent; nobody sets it.
const coverage = PARAM_KEYS.map((key, axis) => {
  const values = vectors.map(({ vector }) => vector[axis]);
  return { key, range: Math.max(...values) - Math.min(...values) };
}).filter(({ key }) => key !== "hallucination");

test("the presets use every attribute", () => {
  assert.deepEqual(coverage.filter(({ range }) => range < ROSTER_LIMITS.weakCoverage), []);
  const wide = coverage.filter(({ range }) => range > ROSTER_LIMITS.wideCoverage);
  assert.ok(wide.length >= ROSTER_LIMITS.wideKnobs, JSON.stringify(coverage));
});

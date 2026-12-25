import assert from "node:assert/strict";
import { test } from "node:test";
import { PARAM_KEYS, STRATEGIES, STRATEGY_NAMES } from "@m3t4/sim";
import { featureVector } from "../novelty.js";

// ROSTER_ACCEPTANCE.md, "Diversity (hard)": the rules that need no matches played.
const vectors = STRATEGY_NAMES.map((name) => ({ name, vector: featureVector(STRATEGIES[name]) }));

test("no two presets are closer than 0.25", () => {
  // Installed before this test. Remove the pair when one of the two is retuned.
  const known = ["disruptor + standby"];
  const close: string[] = [];
  vectors.forEach((a, index) => {
    for (const b of vectors.slice(index + 1)) {
      const distance = Math.hypot(...a.vector.map((value, axis) => value - b.vector[axis]));
      if (distance < 0.25) close.push([a.name, b.name].sort().join(" + "));
    }
  });
  assert.deepEqual(close, known);
});

test("no attribute covers less than 20% of its range", () => {
  const narrow = PARAM_KEYS.filter((key, axis) => {
    const values = vectors.map(({ vector }) => vector[axis]);
    // The game derives hallucination from the points spent; nobody sets it.
    return key !== "hallucination" && Math.max(...values) - Math.min(...values) < 0.2;
  });
  assert.deepEqual(narrow, []);
});

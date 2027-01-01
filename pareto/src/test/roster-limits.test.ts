import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { ROSTER_LIMITS, externalFailures, internalFailures } from "../roster-limits.js";

// Thresholds span checklist items and continuation lines.
const written = fs.readFileSync(new URL("../../../ROSTER_ACCEPTANCE.doc.jsonl", import.meta.url), "utf8")
  .trimEnd().split("\n")
  .map(line => JSON.parse(line))
  .filter(row => row.type === "item" || row.type === "text")
  .map(row => row.text).join(" ").replace(/\s+/g, " ");

function number(pattern: RegExp): number {
  const match = written.match(pattern);
  assert.ok(match, `ROSTER_ACCEPTANCE.doc.jsonl no longer states ${pattern}`);
  return Number(match[1]);
}

test("the gates use the limits written in ROSTER_ACCEPTANCE.doc.jsonl", () => {
  assert.deepEqual(ROSTER_LIMITS, {
    maxWr: number(/Internal max WR < (\d+)%/) / 100,
    p95Wr: number(/Internal p95 WR < (\d+)%/) / 100,
    minCounters: number(/Minimum counter count per preset ≥ (\d+)/),
    minCycles: number(/Cycles ≥ (\d+)/),
    presetDistance: number(/attribute distance < (\d+\.\d+)/),
    weakCoverage: number(/No weak axis below (\d+)%/) / 100,
    wideCoverage: number(/user knobs above (\d+)% range coverage/) / 100,
    wideKnobs: number(/at least (\d+) of \d+ user knobs/),
    attackBudget: number(/--budget ≥ (\d+)/),
    meanValidatedWr: number(/mean validatedWr across 16 targets ≤ (\d+)%/) / 100,
    maxValidatedWr: number(/max validatedWr ≤ (\d+)%/) / 100,
    transferMean: number(/transferMean > (\d+)%/) / 100,
    transferableShare: number(/Fewer than (\d+)% of targets have transferable counters/) / 100,
  });
});

const limits = { maxP95: ROSTER_LIMITS.p95Wr, maxWr: ROSTER_LIMITS.maxWr, minCounters: ROSTER_LIMITS.minCounters, minCycles: ROSTER_LIMITS.minCycles };
const internal = { p95: 0.74, max: { id: "a", wr: 0.749 }, counters: [{ id: "a", count: 1 }], cycles: 40 };

test("each internal gate fails at its limit", () => {
  assert.deepEqual(internalFailures(internal, limits), []);
  for (const [change, message] of [
    [{ p95: 0.75 }, /^p95 75\.0%/],
    [{ max: { id: "a", wr: 0.75 } }, /^max a 75\.0%/],
    [{ counters: [{ id: "b", count: 0 }] }, /^b has only 0 counters/],
    [{ cycles: 39 }, /^cycles 39/],
    [{ p95: NaN }, /^p95/],
  ] as const) {
    const failures = internalFailures({ ...internal, ...change } as typeof internal, limits);
    assert.equal(failures.length, 1, JSON.stringify(change));
    assert.match(failures[0], message);
  }
});

const row = (targetId: string, change = {}) => ({ targetId, validatedWr: 0.65, transferabilityMean: 0.5, searchBudget: 10000, ...change });

test("each external gate fails past its limit", () => {
  const targets = ["a", "b"];
  assert.deepEqual(externalFailures([row("a"), row("b")], targets), []);
  assert.deepEqual(externalFailures([row("a", { transferabilityMean: 0.55 }), row("b", { transferabilityMean: 0.55 })], targets), []);
  assert.deepEqual(externalFailures([row("a", { validatedWr: 0.75 }), row("b", { validatedWr: 0.55 })], targets), []);
  for (const [rows, message, count = 1] of [
    [[], /^no attack result for a, b/],
    [[row("a")], /^no attack result for b/],
    [[row("a"), row("b"), row("c")], /^attack result for c, not in the roster/],
    [[row("a", { searchBudget: 500 }), row("b")], /^a was attacked with budget 500/],
    [[row("a", { transferabilityMean: undefined }), row("b")], /^a has no transferability result/],
    [[row("a", { validatedWr: NaN }), row("b", { validatedWr: NaN })], /^mean validatedWr NaN/, 2],
    [[row("a", { validatedWr: 0.66 }), row("b")], /^mean validatedWr/],
    [[row("a", { validatedWr: 0.76 }), row("b", { validatedWr: 0.5 })], /^max validatedWr/],
    [[row("a", { transferabilityMean: 0.56 }), row("b")], /^1 of 2 targets/],
  ] as const) {
    const failures = externalFailures([...rows], targets);
    assert.equal(failures.length, count, JSON.stringify(failures));
    assert.match(failures[0], message);
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { USER_KNOBS, uiToNative, validateUserSubmission, computedHallucinationForSpend, budgetSpent, type BrainConfig } from "@m3t4/sim";
import { CPU_LANES, WEBGPU_LANES, publicReceipt } from "./compute.js";
import { submitStable } from "./submitStable.js";

function configAt(ui: number): BrainConfig {
  const attributes = Object.fromEntries(USER_KNOBS.map((knob) => [knob, uiToNative(knob, ui)]));
  const hallucination = computedHallucinationForSpend(budgetSpent({ attributes }));
  return { id: "test", attributes: { ...attributes, hallucination } } as BrainConfig;
}

// A reserved handle is refused right after the config is accepted, so no database is needed.
const submit = (config: BrainConfig) => submitStable.run({
  auth: { uid: "player", token: {} },
  data: { slotIdx: 0, handle: "frontier_reserved", config },
} as never);

test("a config over the budget is refused before anything is stored", async () => {
  const over = configAt(100);
  assert.equal(validateUserSubmission(over).ok, false);
  await assert.rejects(submit(over), /brain config invalid: .*budget/);
});

test("a config that misstates its hallucination penalty is refused", async () => {
  const config = configAt(20);
  config.attributes.hallucination = 1;
  await assert.rejects(submit(config), /hallucination must equal/);
});

test("a receipt returned to a worker never holds the expected hash", () => {
  const stored = { receiptId: "r", decision: "rejected", outputHash: { value: "a" }, expectedOutputHash: { value: "b" }, serverNote: 1 };
  assert.deepEqual(publicReceipt(stored), { receiptId: "r", decision: "rejected", outputHash: { value: "a" } });
});

test("every kernel yields real hashes for any worker's inputs", () => {
  for (const lane of [...CPU_LANES, ...WEBGPU_LANES]) {
    assert.match(lane.kernelHash, /^[0-9a-f]{64}$/, lane.kernelId);
    for (let worker = 0; worker < 8; worker++) {
      const params = lane.buildParams(1_700_000_000_000, `worker-${worker}`, worker);
      assert.match(lane.run(params).outputHash, /^[0-9a-f]{64}$/, lane.kernelId);
    }
  }
});

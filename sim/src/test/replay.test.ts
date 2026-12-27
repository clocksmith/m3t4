import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CHARS, simulate } from "../simulate.js";
import {
  createReplayArtifactV1,
  decodeReplayActions,
  isReplayArtifactV1,
  replayArtifactToResultV1,
  replayArtifactWarningsV1,
  replayHashJson,
  REPLAY_CONSTANTS_HASH,
  stableReplayJson,
  verifyReplayIntegrityV1,
} from "../replay.js";
import { STAGES } from "../stage.js";
import { STRATEGIES, STRATEGY_NAMES, type StrategyName } from "../strategies.js";

test("replay artifact v1 stores a verifiable packed action log", () => {
  const stage = STAGES.datacenter;
  const result = simulate({
    stage,
    brainA: STRATEGIES.blitz,
    brainB: STRATEGIES.shipper,
    seed: 123,
  });

  const artifact = createReplayArtifactV1({
    matchId: "test-match",
    mode: "test",
    stage,
    seed: 123,
    chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "system", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "system", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog,
    result,
    createdAt: "2026-04-17T00:00:00.000Z",
  });

  assert.equal(isReplayArtifactV1(artifact), true);
  assert.equal(artifact.match.stageId, "datacenter");
  assert.equal(artifact.actions.byteLength, result.frameLog.length);
  assert.equal(artifact.actions.decisionTicks, result.frameLog.length / 2);
  assert.equal(artifact.players[0].side, 0);
  assert.equal(artifact.players[1].side, 1);
  assert.equal(artifact.players[0].configHash, replayHashJson(STRATEGIES.blitz));
  assert.deepEqual(Array.from(decodeReplayActions(artifact.actions)), Array.from(result.frameLog));
  assert.deepEqual(replayArtifactToResultV1(artifact).result, {
    winner: result.winner,
    finalScore: result.finalScore,
    finalRounds: result.finalRounds,
    ticks: result.ticks,
    logHash: result.logHash,
  });
});

test("replay artifacts decode back to the recorded result across match samples", () => {
  const stages = Object.values(STAGES);
  for (let i = 0; i < 20; i++) {
    const aName = STRATEGY_NAMES[i % STRATEGY_NAMES.length] as StrategyName;
    const bName = STRATEGY_NAMES[(i * 7 + 3) % STRATEGY_NAMES.length] as StrategyName;
    const stage = stages[i % stages.length];
    const seed = (i * 65537 + 17) >>> 0;
    const result = simulate({
      stage,
      brainA: STRATEGIES[aName],
      brainB: STRATEGIES[bName],
      seed,
      maxTicks: 720,
    });
    const artifact = createReplayArtifactV1({
      matchId: `sample-${i}`,
      mode: "test",
      stage,
      seed,
      chars: DEFAULT_CHARS,
      players: [
        { kind: "brain", tier: "system", label: aName, config: STRATEGIES[aName] },
        { kind: "brain", tier: "system", label: bName, config: STRATEGIES[bName] },
      ],
      actionLog: result.frameLog,
      result,
      createdAt: "2026-04-17T00:00:00.000Z",
    });

    const replayed = replayArtifactToResultV1(artifact);
    assert.equal(replayed.consumedBytes, result.frameLog.length);
    assert.equal(replayed.result.logHash, result.logHash);
    assert.equal(replayed.result.winner, result.winner);
    assert.deepEqual(replayed.result.finalScore, result.finalScore);
    assert.deepEqual(replayed.result.finalRounds, result.finalRounds);
    assert.equal(replayed.result.ticks, result.ticks);
  }
});

test("ranked replay artifacts require a sim binding", () => {
  const stage = STAGES.datacenter;
  const result = simulate({
    stage,
    brainA: STRATEGIES.blitz,
    brainB: STRATEGIES.shipper,
    seed: 1,
    maxTicks: 120,
  });

  assert.throws(() => createReplayArtifactV1({
    matchId: "ranked-missing-binding",
    mode: "ranked",
    stage,
    seed: 1,
    chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "system", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "system", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog,
    result,
  }), /sourceHash or sim\.constantsHash/);

  const artifact = createReplayArtifactV1({
    matchId: "ranked-bound",
    mode: "ranked",
    stage,
    seed: 1,
    chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "system", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "system", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog,
    result,
    sim: { constantsHash: REPLAY_CONSTANTS_HASH },
  });
  assert.equal(replayArtifactToResultV1(artifact).result.logHash, result.logHash);
});

test("ranked replay decode rejects mismatched constantsHash (sim/rules drift)", () => {
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 1, maxTicks: 120,
  });
  const artifact = createReplayArtifactV1({
    matchId: "ranked-drift",
    mode: "ranked", stage, seed: 1, chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "system", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "system", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog, result,
    sim: { constantsHash: "00000000" },
  });
  assert.throws(
    () => replayArtifactToResultV1(artifact),
    /constantsHash mismatch/,
  );
  assert.doesNotThrow(
    () => replayArtifactToResultV1(artifact, { allowConstantsMismatch: true }),
  );
});

test("stableReplayJson rejects implicit binary views", () => {
  assert.throws(() => stableReplayJson(new Uint8Array([1, 2, 3])), /binary views/);
});

test("replay decode detects tampered stage, players, action bytes, and characters", () => {
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 42, maxTicks: 360,
  });
  const make = () => createReplayArtifactV1({
    matchId: "tamper", mode: "test", stage, seed: 42, chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "system", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "system", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog, result,
  });

  assert.doesNotThrow(() => replayArtifactToResultV1(make()));

  const a1 = make();
  (a1.initial.stage as { name: string }).name = "tampered";
  assert.throws(() => replayArtifactToResultV1(a1), /stageHash mismatch/);

  const a2 = make();
  (a2.players[0].config as { id: string }).id = "not-blitz";
  assert.throws(() => replayArtifactToResultV1(a2), /playerHashes mismatch/);

  const a3 = make();
  const raw = Buffer.from(a3.actions.bytesBase64, "base64");
  raw[0] ^= 0x01;
  a3.actions.bytesBase64 = raw.toString("base64");
  assert.throws(() => replayArtifactToResultV1(a3), /actions\.hash mismatch|action hash mismatch/);

  const a4 = make();
  const [first, second] = a4.initial.chars;
  a4.initial.chars = [{ ...first, name: "tampered" }, second];
  assert.throws(() => replayArtifactToResultV1(a4), /charsHash mismatch/);
});

test("replayArtifactWarningsV1 flags missing sim binding", () => {
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 7, maxTicks: 120,
  });
  const unbound = createReplayArtifactV1({
    matchId: "warn-unbound", mode: "test", stage, seed: 7, chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "system", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "system", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog, result,
  });
  assert.deepEqual(replayArtifactWarningsV1(unbound), [
    "replay artifact has no sim sourceHash/constantsHash binding",
  ]);

  const bound = createReplayArtifactV1({
    matchId: "warn-bound", mode: "test", stage, seed: 7, chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "system", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "system", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog, result,
    sim: { sourceHash: "abc" },
  });
  assert.deepEqual(replayArtifactWarningsV1(bound), []);
});

test("REPLAY_CONSTANTS_HASH is stable across identical calls and versions", async () => {
  const mod = await import("../replay.js");
  assert.equal(typeof mod.REPLAY_CONSTANTS_HASH, "string");
  assert.equal(mod.REPLAY_CONSTANTS_HASH.length, 8);
  const mod2 = await import("../replay.js");
  assert.equal(mod.REPLAY_CONSTANTS_HASH, mod2.REPLAY_CONSTANTS_HASH);
});

test("REPLAY_CONSTANTS_HASH includes BEHAVIOR_VERSION", async () => {
  const { replayHashJson } = await import("../replay.js");
  const { STEP, STATS } = await import("../constants.js");
  const v1 = replayHashJson({ STEP, STATS, BEHAVIOR_VERSION: 1 });
  const v2 = replayHashJson({ STEP, STATS, BEHAVIOR_VERSION: 2 });
  assert.notEqual(v1, v2, "bumping BEHAVIOR_VERSION must change the constants hash");
});

test("REPLAY_CONSTANTS_HASH includes nested STATS fields", async () => {
  const { replayHashJson } = await import("../replay.js");
  const { STATS, STEP, GRAVITY, GOAL_DWELL_S, GOAL_DWELL_RADIUS } = await import("../constants.js");
  const withCurrent = replayHashJson({
    STEP, GRAVITY, STATS, GOAL_DWELL_S, GOAL_DWELL_RADIUS,
  });
  const withTweakedSwipe = replayHashJson({
    STEP, GRAVITY,
    STATS: { ...STATS, swipeTime: STATS.swipeTime + 0.001 },
    GOAL_DWELL_S,
    GOAL_DWELL_RADIUS,
  });
  assert.notEqual(withCurrent, withTweakedSwipe,
    "changing STATS.swipeTime must bump the constants hash");
  const withTweakedSword = replayHashJson({
    STEP, GRAVITY,
    STATS: { ...STATS, sword: STATS.sword + 1 },
    GOAL_DWELL_S,
    GOAL_DWELL_RADIUS,
  });
  assert.notEqual(withCurrent, withTweakedSword,
    "changing STATS.sword must bump the constants hash");
  const withTweakedDwellRadius = replayHashJson({
    STEP, GRAVITY, STATS, GOAL_DWELL_S,
    GOAL_DWELL_RADIUS: GOAL_DWELL_RADIUS + 1,
  });
  assert.notEqual(withCurrent, withTweakedDwellRadius,
    "changing GOAL_DWELL_RADIUS must bump the constants hash");
});

test("REPLAY_CONSTANTS_HASH includes respawn timing constants", async () => {
  const { replayHashJson } = await import("../replay.js");
  const { RESPAWN_INVULN_S, KILL_RESPAWN_S, DOUBLE_KO_RESPAWN_S } = await import("../constants.js");
  const withCurrent = replayHashJson({
    RESPAWN_INVULN_S, KILL_RESPAWN_S, DOUBLE_KO_RESPAWN_S,
  });
  const withTweakedInvuln = replayHashJson({
    RESPAWN_INVULN_S: RESPAWN_INVULN_S + 0.1,
    KILL_RESPAWN_S,
    DOUBLE_KO_RESPAWN_S,
  });
  assert.notEqual(withCurrent, withTweakedInvuln,
    "changing respawn invulnerability must bump the constants hash");
});

test("verifyReplayIntegrityV1 recomputes action hash from bytes (tamper without decode)", () => {
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 201, maxTicks: 240,
  });
  const artifact = createReplayArtifactV1({
    matchId: "byte-tamper", mode: "test", stage, seed: 201, chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "system", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "system", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog, result,
  });
  const raw = Buffer.from(artifact.actions.bytesBase64, "base64");
  raw[0] ^= 0x01;
  artifact.actions.bytesBase64 = raw.toString("base64");
  assert.throws(() => verifyReplayIntegrityV1(artifact), /actions\.hash mismatch vs bytes/);
});

test("verifyReplayIntegrityV1 compares every stored action and frame hash", () => {
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 202, maxTicks: 60,
  });
  const make = () => createReplayArtifactV1({
    matchId: "stored-hashes", mode: "test", stage, seed: 202, chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "system", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "system", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog, result, frames: [{ tick: 0 }, { tick: 1 }],
  });
  assert.doesNotThrow(() => verifyReplayIntegrityV1(make()));

  const refuses = (change: (a: ReturnType<typeof make>) => void, message: RegExp) => {
    const artifact = make();
    change(artifact);
    assert.throws(() => verifyReplayIntegrityV1(artifact), message);
  };
  refuses((a) => { a.integrity.actionLogHash = "tampered"; }, /integrity\.actionLogHash !== actions\.hash/);
  refuses((a) => { a.actions.sha256 = "tampered"; }, /actions\.sha256 mismatch vs bytes/);
  refuses((a) => { a.integrity.actionLogSha256 = "tampered"; }, /integrity\.actionLogSha256 !== actions\.sha256/);
  refuses((a) => { a.frames!.frames = [{ tick: 0 }]; }, /frameLogHash mismatch/);
  refuses((a) => { a.integrity.frameLogHash = "tampered"; }, /integrity\.frameLogHash !== frames\.hash/);
});

test("verifyReplayIntegrityV1 is idempotent on a fresh artifact", () => {
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 99, maxTicks: 240,
  });
  const artifact = createReplayArtifactV1({
    matchId: "verify", mode: "test", stage, seed: 99, chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "system", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "system", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog, result,
  });
  assert.doesNotThrow(() => verifyReplayIntegrityV1(artifact));
  assert.doesNotThrow(() => verifyReplayIntegrityV1(artifact));
});

// --- Trust label tests ---

test("createReplayArtifactV1 stamps a default trust label from mode", async () => {
  const { createReplayArtifactV1 } = await import("../replay.js");
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 7, maxTicks: 240,
  });
  const ranked = createReplayArtifactV1({
    matchId: "r", mode: "ranked", stage, seed: 7, chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "user", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "user", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog, result,
    sim: { constantsHash: REPLAY_CONSTANTS_HASH },
  });
  assert.equal(ranked.trust?.tier, "ranked-server");
  assert.equal(ranked.trust?.proofIssuer, "server");
  assert.equal(ranked.trust?.ruleset, "m3t4");
  assert.equal(ranked.trust?.simConstantsHash, REPLAY_CONSTANTS_HASH);

  const practice = createReplayArtifactV1({
    matchId: "p", mode: "practice", stage, seed: 7, chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "local", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "local", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog, result,
  });
  assert.equal(practice.trust?.tier, "local-practice");
  assert.equal(practice.trust?.proofIssuer, "client");
});

test("explicit trust label override wins over default", async () => {
  const { createReplayArtifactV1, createTrustLabel } = await import("../replay.js");
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 8, maxTicks: 240,
  });
  const custom = createTrustLabel("p2p-action-verified", "client", {
    verification: { actionLogHash: "deadbeef", stateHashCadenceTicks: 120 },
  });
  const art = createReplayArtifactV1({
    matchId: "x", mode: "generated", stage, seed: 8, chars: DEFAULT_CHARS,
    players: [
      { kind: "brain", tier: "tool", label: "blitz", config: STRATEGIES.blitz },
      { kind: "brain", tier: "tool", label: "shipper", config: STRATEGIES.shipper },
    ],
    actionLog: result.frameLog, result,
    trust: custom,
  });
  assert.equal(art.trust?.tier, "p2p-action-verified");
  assert.equal(art.trust?.verification?.actionLogHash, "deadbeef");
});

test("verifyActionLog re-simulates action log and confirms result", async () => {
  const { verifyActionLog } = await import("../replay.js");
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 12345, maxTicks: 240,
  });
  const out = verifyActionLog({
    seed: 12345,
    stage,
    chars: DEFAULT_CHARS,
    actionLog: result.frameLog,
    maxTicks: 240,
    expectedLogHash: result.logHash,
  });
  assert.equal(out.ok, true);
  assert.equal(out.result.logHash, result.logHash);
  assert.equal(out.result.winner, result.winner);
});

test("verifyActionLog detects logHash mismatch (tampered expectation)", async () => {
  const { verifyActionLog } = await import("../replay.js");
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 54321, maxTicks: 240,
  });
  const out = verifyActionLog({
    seed: 54321,
    stage,
    chars: DEFAULT_CHARS,
    actionLog: result.frameLog,
    maxTicks: 240,
    expectedLogHash: "00000000", // wrong
  });
  assert.equal(out.ok, false);
  assert.ok(out.reason && out.reason.includes("logHash mismatch"));
});

test("verifyActionLog rejects logs that end before the agreed horizon", async () => {
  const { verifyActionLog } = await import("../replay.js");
  const stage = STAGES.datacenter;
  const result = simulate({
    stage, brainA: STRATEGIES.blitz, brainB: STRATEGIES.shipper,
    seed: 222, maxTicks: 240,
  });
  const truncated = result.frameLog.slice(0, Math.max(0, result.frameLog.length - 2));
  const out = verifyActionLog({
    seed: 222,
    stage,
    chars: DEFAULT_CHARS,
    actionLog: truncated,
    maxTicks: 240,
  });
  assert.equal(out.ok, false);
  assert.ok(out.reason && out.reason.includes("ended early"));
});

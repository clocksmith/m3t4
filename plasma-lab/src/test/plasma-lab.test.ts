import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signData, type JsonWebKey, type KeyObject } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { handleComputeLabRequest } from "../routes.js";
import { computeReceiptHash, ComputeLabStore, type ComputeLabSnapshot, referencePrimeReceiptFields, referenceReceiptFields, verifyReceiptLogArchiveBundle, verifyReceiptLogSegmentBundle } from "../store.js";
import type { PlasmaLabConfig } from "../config.js";
import { json } from "../http.js";
import type { WorkerCapability } from "../plasma/types.js";
import { canonicalJson, hashCanonical, sha256 } from "../plasma/hash.js";
import { PersistentComputeLabStore } from "../persistent-store.js";
import { retainLoadWebRtcPair } from "../firestore-persistence.js";
import { IMAGE_TILE_SAMPLE_PRESETS, MICROSCOPY_TILE_SAMPLE_PRESETS } from "../image-tile-presets.js";
import { runReplayVerify } from "../kernels/replay-verify.js";
import { runSeedSweep } from "../kernels/seed-sweep.js";
import { runContactMapTileReference } from "../kernels/contact-map-tile.js";
import { runTensorTileReference } from "../kernels/tensor-tile.js";
import {
  createReplayArtifactV1,
  DEFAULT_CHARS,
  simulate,
  stableReplayJson,
  STAGES,
  STRATEGIES,
} from "@m3t4/sim";

const baseConfig: PlasmaLabConfig = {
  port: 0,
  storeBackend: "memory",
  routesEnabled: true,
  taskAdminEnabled: true,
  publicRegistrationEnabled: true,
  workerInviteTokens: [],
  maxWorkersPerIp: 8,
  maxSessionsPerClient: 4,
  maxActiveAssignmentsPerIdentity: 2,
  strictProofTasksDefault: true,
  acceptAssignments: true,
  webrtcSignalingEnabled: false,
  webrtcDataEnabled: false,
  webrtcTurnEnabled: false,
  stunUrls: [],
  turnUrls: [],
  adminToken: "test",
  assignmentTimeoutMs: 60_000,
  workerSessionTtlMs: 60_000,
  webrtcSessionTtlMs: 60_000,
  requireReceiptSignatures: false,
  maxPendingTasks: 0,
  bootstrapWitnessOnRegister: false,
};

const capability: WorkerCapability = {
  kernels: [
    "prime-search.v0",
    "asset.tile_audit.v0",
    "m3t4.public_artifact_verify.v0",
    "m3t4.replay_verify.v1",
    "m3t4.seed_sweep.v0",
    "ml.image_tile_infer.v0",
    "science.microscopy_tile_score.v0",
    "m3t4.exploit_search.v0",
  ],
  runtimeSurfaces: ["cpu-reference"],
  maxChunkBytes: 1024 * 1024,
  maxConcurrentChunks: 1,
  deviceClass: "test",
  clientVersion: "test",
};

const webgpuCapability: WorkerCapability = {
  ...capability,
  kernels: [
    ...capability.kernels,
    "device_witness.webgpu.v0",
    "device_witness.render_fixture.v0",
    "device_witness.webrtc.v0",
    "device_witness.derived_buffer.v0",
    "science.contact_map_tile.v0",
    "plasma.tensor_tile.v0",
  ],
  runtimeSurfaces: ["browser-js", "browser-webgpu"],
  deviceClass: "desktop-high",
  adapterInfo: {
    userAgentBucket: "chromium",
    webgpu: "available",
    gpuVendorBucket: "apple",
    webgpuBenchmark: "ok",
    webgpuCorrectness: "ok",
    webgpuMismatchBucket: "0",
    webgpuKernelMsBucket: "2-5ms",
    webgpuThroughputBucket: "1m+/s",
    workerFixture: "ok",
    canvas2dFixture: "ok",
    canvas2dFixtureMsBucket: "<2ms",
    canvas2dAlphaBucket: "ok",
    frameP95Bucket: "<2ms",
    batteryBucket: "charging",
    visibilityBucket: "visible",
  },
};

const unwitnessedBrowserCapability: WorkerCapability = {
  ...capability,
  runtimeSurfaces: ["browser-js"],
  deviceClass: "desktop-unwitnessed",
  adapterInfo: {
    userAgentBucket: "chromium",
    workerFixture: "unknown",
    canvas2dFixture: "unknown",
    frameP95Bucket: "unknown",
  },
};

test("canonical JSON key ordering matches browser receipt signing", () => {
  const value = {
    signaturePublicKeyHash: { algorithm: "sha256", value: "b".repeat(64) },
    peerSubreceipt: {
      workerSessionId: "cs-peer",
      requesterWorkerId: "cw-requester",
      artifactHash: undefined,
      kernelHash: { algorithm: "sha256", value: "a".repeat(64) },
      outputHash: { algorithm: "sha256", value: "c".repeat(64) },
    },
    Z: 1,
    a: 2,
  };
  assert.equal(canonicalJson(value), browserStableJson(value));
});

test("prime-search receipts require two expected-hash executions before acceptance", () => {
  const now = clock();
  const store = new ComputeLabStore({
    now,
    acceptAssignments: true,
    assignmentTimeoutMs: 60_000,
    workerSessionTtlMs: 60_000,
  });
  const task = store.seedPrimeTask({ start: 100, endExclusive: 140, chunkSize: 40 });
  const w1 = store.registerWorker({ capability });
  const w2 = store.registerWorker({ capability });
  const a1 = store.assignNext(auth(w1))!;
  const a2 = store.assignNext(auth(w2))!;

  assert.equal(a1.chunk.chunkId, task.chunks[0].chunkId);
  assert.equal(a2.chunk.chunkId, task.chunks[0].chunkId);
  store.acceptAssignment({ ...auth(w1), assignmentId: a1.assignment.assignmentId, assignmentToken: a1.assignment.assignmentToken });
  store.acceptAssignment({ ...auth(w2), assignmentId: a2.assignment.assignmentId, assignmentToken: a2.assignment.assignmentToken });

  const first = store.submitReceipt({
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...referencePrimeReceiptFields(a1.chunk),
    executionMode: "cpu",
    transport: "http",
    governorMode: "quiet",
    computeMs: 3,
  });
  assert.equal(first.receipt.decision, "pending");
  assert.equal(first.validation, undefined);

  const second = store.submitReceipt({
    ...auth(w2),
    assignmentId: a2.assignment.assignmentId,
    assignmentToken: a2.assignment.assignmentToken,
    taskId: a2.task.taskId,
    chunkId: a2.chunk.chunkId,
    ...referencePrimeReceiptFields(a2.chunk),
    executionMode: "cpu",
    transport: "http",
    governorMode: "quiet",
    computeMs: 4,
  });
  assert.equal(second.receipt.decision, "accepted");
  assert.equal(second.validation?.status, "accepted");
  assert.equal(store.getReceipt(first.receipt.receiptId)?.decision, "accepted");
  assert.equal(store.getTask(task.taskId)?.status, "complete");
  assert.equal(store.workerStatus(w1.worker.workerId)?.reputation.accepted, 1);
  assert.equal(store.workerStatus(w2.worker.workerId)?.reputation.accepted, 1);
});

test("receipt submission rejects assignment token mismatches", () => {
  const now = clock();
  const store = new ComputeLabStore({ now, acceptAssignments: true });
  store.seedPrimeTask({ start: 10, endExclusive: 20, chunkSize: 10 });
  const worker = store.registerWorker({ capability });
  const next = store.assignNext(auth(worker))!;
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: "bad-token",
    taskId: next.task.taskId,
    chunkId: next.chunk.chunkId,
    ...referencePrimeReceiptFields(next.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 1,
  });
  assert.equal(result.receipt.decision, "assignment-mismatch");
  assert.equal(store.workerStatus(worker.worker.workerId)?.reputation.rejected, 1);
});

test("assignment issue hides expected output hashes from workers over HTTP", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  store.seedPrimeTask({ start: 100, endExclusive: 140, chunkSize: 40, minExecutions: 1, minAgreeing: 1 });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const worker = await register(srv.port);
  const nextBody = await next(srv.port, worker);
  assert.equal(nextBody.chunk.expectedOutputHash, undefined);
  assert.equal(nextBody.task.validationPolicy.expectedOutputHash, undefined);
  await accept(srv.port, worker, nextBody.assignment.assignmentId, nextBody.assignment.assignmentToken);

  const submitted = await receipt(srv.port, worker, nextBody);
  assert.equal(submitted.receipt.decision, "accepted");
});

test("public artifact assignments hide server-held artifact output hashes", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const artifactJson = canonicalJson({
    matchId: "artifact-hidden-output",
    tuple: { matchId: "artifact-hidden-output", expectedLogHash: "abc123" },
  });
  store.seedPublicArtifactVerifyTask({
    matchId: "artifact-hidden-output",
    artifactHash: "artifact-hidden-output",
    artifactSha256: sha256(artifactJson).value,
    artifactJson,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const worker = await register(srv.port);
  const nextBody = await next(srv.port, worker);
  assert.equal(nextBody.chunk.expectedOutputHash, undefined);
  assert.equal(nextBody.task.validationPolicy.expectedOutputHash, undefined);
  assert.equal(nextBody.chunk.artifactHash, undefined);
  assert.equal(nextBody.chunk.params.artifactHash, undefined);
  assert.equal(nextBody.chunk.params.artifactId, "artifact-hidden-output");
  await accept(srv.port, worker, nextBody.assignment.assignmentId, nextBody.assignment.assignmentToken);

  const submitted = await receipt(srv.port, worker, nextBody);
  assert.equal(submitted.receipt.decision, "accepted");
});

test("public worker registration strips self-reported cpu-reference", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const worker = await req(srv.port, "POST", "/compute/workers/register", {
    capability: {
      ...capability,
      runtimeSurfaces: ["browser-js", "cpu-reference"],
    },
  });
  const snapshotWorker = store.exportSnapshot().workers.find((entry) => entry.workerId === worker.body.workerId);
  assert.deepEqual(snapshotWorker?.capability.runtimeSurfaces, ["browser-js"]);
  const profile = store.workerProfiles().find((entry) => entry.workerId === worker.body.workerId);
  assert.equal(profile?.allowedWorkloadTier, "observe-only");
});

test("public WebGPU worker registration seeds no bootstrap witness task by default", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const worker = await req(srv.port, "POST", "/compute/workers/register", {
    capability: webgpuCapability,
    clientId: "webgpu-browser-a",
  });
  assert.equal(worker.status, 200);
  assert.equal(worker.body.bootstrapWitnessTaskId, null);
  assert.equal(store.exportSnapshot().tasks.length, 0);
});

test("public WebGPU worker registration seeds a bootstrap witness task when enabled", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, bootstrapWitnessOnRegister: true });
  t.after(() => srv.close());

  const worker = await req(srv.port, "POST", "/compute/workers/register", {
    capability: webgpuCapability,
    clientId: "webgpu-browser-a",
  });
  assert.equal(worker.status, 200);
  assert.match(worker.body.bootstrapWitnessTaskId, /^task-/);

  const tasks = store.exportSnapshot().tasks.filter((task) =>
    task.kind === "device_witness.webgpu.v0" &&
    task.targetWorkerIds?.includes(worker.body.workerId)
  );
  assert.equal(tasks.length, 1);

  const assigned = await next(srv.port, worker.body);
  assert.equal(assigned.task.kind, "device_witness.webgpu.v0");
  assert.equal(assigned.task.taskId, worker.body.bootstrapWitnessTaskId);
});

test("public worker registration can require invite tokens", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, {
    ...baseConfig,
    publicRegistrationEnabled: false,
    workerInviteTokens: ["invite-a"],
  });
  t.after(() => srv.close());

  const blocked = await req(srv.port, "POST", "/compute/workers/register", {
    capability,
  });
  assert.equal(blocked.status, 403);

  const invited = await req(srv.port, "POST", "/compute/workers/register", {
    capability,
    clientId: "browser-a",
  }, { "x-compute-invite-token": "invite-a" });
  assert.equal(invited.status, 200);
  const snapshotWorker = store.exportSnapshot().workers.find((entry) => entry.workerId === invited.body.workerId);
  assert.ok(snapshotWorker?.inviteId?.startsWith("invite-"));
  assert.equal(snapshotWorker?.clientIpHash?.algorithm, "sha256");
});

test("worker registration caps apply across active client sessions", () => {
  const store = new ComputeLabStore({ maxSessionsPerClient: 1 });
  store.registerWorker({ capability, clientId: "browser-shared" });
  assert.throws(
    () => store.registerWorker({ capability, clientId: "browser-shared" }),
    /identity cap exceeded/,
  );
});

test("HTTP worker registration caps return retryable status", async (t) => {
  const store = new ComputeLabStore({ maxSessionsPerClient: 1 });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const first = await req(srv.port, "POST", "/compute/workers/register", {
    capability,
    clientId: "browser-shared",
  });
  assert.equal(first.status, 200);

  const second = await req(srv.port, "POST", "/compute/workers/register", {
    capability,
    clientId: "browser-shared",
  });
  assert.equal(second.status, 429);
  assert.match(second.body.error, /identity cap exceeded/);
  assert.equal(second.body.retryAfterMs, 60_000);
});

test("public receipt verifier only exposes accepted receipts", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedPrimeTask({ start: 100, endExclusive: 140, chunkSize: 40, minExecutions: 2, minAgreeing: 2 });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const worker = await register(srv.port);
  const nextBody = await next(srv.port, worker);
  await accept(srv.port, worker, nextBody.assignment.assignmentId, nextBody.assignment.assignmentToken);
  const submitted = await req(srv.port, "POST", "/compute/receipts", {
    ...worker,
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referencePrimeReceiptFields(nextBody.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 1,
  });
  assert.equal(submitted.body.receipt.decision, "pending");

  const verify = await req(srv.port, "GET", `/compute/receipts/${submitted.body.receipt.receiptId}/verify`);
  assert.equal(verify.status, 404);
  assert.equal(verify.body.error, "accepted receipt not found");
});

test("HTTP receipt log endpoints expose sealed segment verification", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedPrimeTask({
    start: 20,
    endExclusive: 22,
    chunkSize: 2,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const worker = store.registerWorker({ capability });
  const nextBody = store.assignNext(auth(worker))!;
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referencePrimeReceiptFields(nextBody.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 2,
  });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const sealed = await req(
    srv.port,
    "POST",
    "/compute/admin/receipt-log/seal",
    { maxEntries: 10 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(sealed.status, 200);
  assert.ok(sealed.body.segment?.segmentId);

  const head = await req(srv.port, "GET", "/compute/public/receipt-log/head");
  assert.equal(head.status, 200);
  assert.equal(head.body.unsealedEntries, 0);
  const segments = await req(srv.port, "GET", "/compute/public/receipt-log/segments");
  assert.equal(segments.status, 200);
  assert.equal(segments.body.segments[0].segmentId, sealed.body.segment.segmentId);
  const manifest = await req(srv.port, "GET", "/compute/public/receipt-log/manifest");
  assert.equal(manifest.status, 200);
  assert.deepEqual(manifest.body.sourceOrder, ["cache", "p2p", "http"]);
  assert.equal(manifest.body.fallback.onMiss, "next");
  assert.equal(manifest.body.segments[0].segmentId, sealed.body.segment.segmentId);
  assert.equal(manifest.body.segments[0].cacheKey, `receipt-log-segment:${sealed.body.segment.segmentHash.value}`);
  assert.equal(manifest.body.manifestHash.algorithm, "sha256");
  const verified = await req(srv.port, "GET", `/compute/public/receipt-log/segments/${sealed.body.segment.segmentId}/verify`);
  assert.equal(verified.status, 200);
  assert.equal(verified.body.ok, true);

  const archiveVerified = await req(srv.port, "GET", "/compute/public/receipt-log/verify");
  assert.equal(archiveVerified.status, 200);
  assert.equal(archiveVerified.body.ok, true);
  assert.equal(archiveVerified.body.acceptedReceipts, 1);

  const projection = await req(srv.port, "GET", "/compute/public/receipt-log/projection");
  assert.equal(projection.status, 200);
  assert.equal(projection.body.source, "receipt-log");
  assert.equal(projection.body.acceptedReceipts, 1);
  assert.equal(projection.body.acceptedKernels["prime-search.v0"], 1);
});

test("duplicate receipts from one assignment do not satisfy quorum", () => {
  const now = clock();
  const store = new ComputeLabStore({ now, acceptAssignments: true });
  const task = store.seedPrimeTask({ start: 100, endExclusive: 140, chunkSize: 40 });
  const w1 = store.registerWorker({ capability });
  const w2 = store.registerWorker({ capability });
  const a1 = store.assignNext(auth(w1))!;
  const a2 = store.assignNext(auth(w2))!;
  store.acceptAssignment({ ...auth(w1), assignmentId: a1.assignment.assignmentId, assignmentToken: a1.assignment.assignmentToken });
  store.acceptAssignment({ ...auth(w2), assignmentId: a2.assignment.assignmentId, assignmentToken: a2.assignment.assignmentToken });

  const first = store.submitReceipt({
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...referencePrimeReceiptFields(a1.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 3,
  });
  assert.equal(first.receipt.decision, "pending");

  const idempotent = store.submitReceipt({
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...referencePrimeReceiptFields(a1.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 3,
  });
  assert.equal(idempotent.receipt.receiptId, first.receipt.receiptId);
  assert.equal(idempotent.validation, undefined);

  const duplicate = store.submitReceipt({
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...referencePrimeReceiptFields(a1.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 4,
  });
  assert.equal(duplicate.receipt.decision, "duplicate-receipt");
  assert.equal(duplicate.validation, undefined);
  assert.equal(store.getTask(task.taskId)?.status, "running");

  const second = store.submitReceipt({
    ...auth(w2),
    assignmentId: a2.assignment.assignmentId,
    assignmentToken: a2.assignment.assignmentToken,
    taskId: a2.task.taskId,
    chunkId: a2.chunk.chunkId,
    ...referencePrimeReceiptFields(a2.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 5,
  });
  assert.equal(second.receipt.decision, "accepted");
  assert.equal(second.validation?.status, "accepted");
  assert.deepEqual(second.validation?.acceptedReceiptIds.sort(), [
    first.receipt.receiptId,
    second.receipt.receiptId,
  ].sort());
  assert.equal(second.validation?.comparedReceiptIds.includes(duplicate.receipt.receiptId), false);
});

test("validation-eligible production stores require signing keys before assignment", () => {
  const store = new ComputeLabStore({ acceptAssignments: true, requireReceiptSignatures: true });
  store.seedPrimeTask({ start: 10, endExclusive: 20, chunkSize: 10 });
  const unsigned = store.registerWorker({ capability });
  assert.equal(store.assignNext(auth(unsigned)), null);
});

test("HTTP worker registration requires signing keys when configured", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true, requireReceiptSignatures: true });
  const srv = await boot(store, { ...baseConfig, requireReceiptSignatures: true });
  t.after(() => srv.close());

  const unsigned = await req(srv.port, "POST", "/compute/workers/register", { capability });
  assert.equal(unsigned.status, 400);
  assert.equal(unsigned.body.error, "signingPublicKey required");
});

test("signed receipts verify against the registered worker session key", () => {
  const now = clock();
  const store = new ComputeLabStore({ now, acceptAssignments: true });
  store.seedPrimeTask({ start: 10, endExclusive: 20, chunkSize: 10, minExecutions: 1, minAgreeing: 1 });
  const signing = signingKeyPair();
  const worker = store.registerWorker({ capability, signingPublicKey: signing.publicJwk });
  const next = store.assignNext(auth(worker))!;
  store.acceptAssignment({ ...auth(worker), assignmentId: next.assignment.assignmentId, assignmentToken: next.assignment.assignmentToken });
  const receiptFields = {
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: next.assignment.assignmentToken,
    taskId: next.task.taskId,
    chunkId: next.chunk.chunkId,
    ...referencePrimeReceiptFields(next.chunk),
    executionMode: "cpu" as const,
    transport: "http" as const,
    governorMode: "quiet" as const,
    computeMs: 5,
    clientVersion: "signed-test",
  };
  const result = store.submitReceipt({
    ...receiptFields,
    ...signedReceiptFields(receiptFields, signing.privateKey),
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal((result.receipt as any).assignmentToken, undefined);
  assert.equal((result.receipt as any).workerSessionToken, undefined);
  assert.equal(result.receipt.signatureStatus, "verified");
  assert.ok(result.receipt.receiptHash?.value);
  assert.equal(result.receipt.signaturePublicKeyHash?.value, worker.session.signingPublicKeyHash?.value);
  const verification = store.verifyReceipt(result.receipt.receiptId);
  assert.equal(verification?.ok, true);
  assert.equal(verification?.receiptHashMatches, true);
  assert.equal(verification?.signatureVerified, true);
});

test("signed worker sessions reject missing and invalid receipt signatures", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const signing = signingKeyPair();
  const unsignedWorker = store.registerWorker({ capability, signingPublicKey: signing.publicJwk });
  store.seedPrimeTask({ start: 20, endExclusive: 30, chunkSize: 10, minExecutions: 1, minAgreeing: 1 });
  const unsignedNext = store.assignNext(auth(unsignedWorker))!;
  store.acceptAssignment({
    ...auth(unsignedWorker),
    assignmentId: unsignedNext.assignment.assignmentId,
    assignmentToken: unsignedNext.assignment.assignmentToken,
  });
  const unsigned = store.submitReceipt({
    ...auth(unsignedWorker),
    assignmentId: unsignedNext.assignment.assignmentId,
    assignmentToken: unsignedNext.assignment.assignmentToken,
    taskId: unsignedNext.task.taskId,
    chunkId: unsignedNext.chunk.chunkId,
    ...referencePrimeReceiptFields(unsignedNext.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 1,
  });
  assert.equal(unsigned.receipt.decision, "malformed");
  assert.equal(unsigned.receipt.reason, "receipt signature required");
  assert.equal(unsigned.receipt.signatureStatus, "missing");

  const invalidWorker = store.registerWorker({ capability, signingPublicKey: signing.publicJwk });
  store.seedPrimeTask({ start: 30, endExclusive: 40, chunkSize: 10, minExecutions: 1, minAgreeing: 1 });
  const invalidNext = store.assignNext(auth(invalidWorker))!;
  store.acceptAssignment({
    ...auth(invalidWorker),
    assignmentId: invalidNext.assignment.assignmentId,
    assignmentToken: invalidNext.assignment.assignmentToken,
  });
  const invalidFields = {
    ...auth(invalidWorker),
    assignmentId: invalidNext.assignment.assignmentId,
    assignmentToken: invalidNext.assignment.assignmentToken,
    taskId: invalidNext.task.taskId,
    chunkId: invalidNext.chunk.chunkId,
    ...referencePrimeReceiptFields(invalidNext.chunk),
    executionMode: "cpu" as const,
    transport: "http" as const,
    computeMs: 2,
  };
  const invalid = store.submitReceipt({
    ...invalidFields,
    receiptHash: computeReceiptHash(invalidFields),
    signature: "bad-signature",
  });
  assert.equal(invalid.receipt.decision, "malformed");
  assert.equal(invalid.receipt.reason, "receipt signature invalid");
  assert.equal(invalid.receipt.signatureStatus, "invalid");
  assert.equal(store.verifyReceipt(invalid.receipt.receiptId)?.ok, false);
});

test("HTTP receipt verifier returns canonical hash and signature status", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const signing = signingKeyPair();
  const worker = store.registerWorker({ capability, signingPublicKey: signing.publicJwk });
  store.seedPrimeTask({ start: 40, endExclusive: 50, chunkSize: 10, minExecutions: 1, minAgreeing: 1 });
  const next = store.assignNext(auth(worker))!;
  store.acceptAssignment({ ...auth(worker), assignmentId: next.assignment.assignmentId, assignmentToken: next.assignment.assignmentToken });
  const receiptFields = {
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: next.assignment.assignmentToken,
    taskId: next.task.taskId,
    chunkId: next.chunk.chunkId,
    ...referencePrimeReceiptFields(next.chunk),
    executionMode: "cpu" as const,
    transport: "http" as const,
    computeMs: 3,
  };
  const submitted = store.submitReceipt({
    ...receiptFields,
    ...signedReceiptFields(receiptFields, signing.privateKey),
  });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());
  const verified = await req(srv.port, "GET", `/compute/receipts/${submitted.receipt.receiptId}/verify`);
  assert.equal(verified.status, 200);
  assert.equal(verified.body.ok, true);
  assert.equal(verified.body.receiptHashMatches, true);
  assert.equal(verified.body.signatureVerified, true);
  assert.equal(verified.body.receipt.signature, undefined);
});

test("scheduler honors worker concurrency and quarantines repeated bad receipts", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const oneAtATime: WorkerCapability = { ...capability, maxConcurrentChunks: 1 };
  store.seedPrimeTask({ start: 100, endExclusive: 140, chunkSize: 20, minExecutions: 1, minAgreeing: 1 });
  const worker = store.registerWorker({ capability: oneAtATime });
  const first = store.assignNext(auth(worker));
  assert.ok(first);
  assert.equal(store.assignNext(auth(worker)), null);

  const badWorker = store.registerWorker({ capability });
  for (let i = 0; i < 3; i++) {
    store.seedPrimeTask({ start: 200 + i * 10, endExclusive: 210 + i * 10, chunkSize: 10, minExecutions: 1, minAgreeing: 1 });
    const next = store.assignNext(auth(badWorker))!;
    store.acceptAssignment({ ...auth(badWorker), assignmentId: next.assignment.assignmentId, assignmentToken: next.assignment.assignmentToken });
    store.submitReceipt({
      ...auth(badWorker),
      assignmentId: next.assignment.assignmentId,
      assignmentToken: next.assignment.assignmentToken,
      taskId: next.task.taskId,
      chunkId: next.chunk.chunkId,
      ...referencePrimeReceiptFields(next.chunk),
      outputHash: { algorithm: "sha256", value: "0".repeat(64) },
      executionMode: "cpu",
      transport: "http",
      computeMs: 1,
    });
  }
  assert.equal(store.workerTrustState(badWorker.worker.workerId).quarantined, true);
  store.seedPrimeTask({ start: 500, endExclusive: 510, chunkSize: 10, minExecutions: 1, minAgreeing: 1 });
  assert.equal(store.assignNext(auth(badWorker)), null);
});

test("scheduler gates public artifact work behind witnessed cpu-light profiles", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const payload = {
    matchId: "tier-gate",
    tuple: { matchId: "tier-gate", expectedLogHash: "abc123" },
  };
  const artifactJson = canonicalJson(payload);
  const task = store.seedPublicArtifactVerifyTask({
    matchId: "tier-gate",
    artifactHash: "artifact-tier-gate",
    artifactSha256: sha256(artifactJson).value,
    artifactJson,
    minExecutions: 1,
    minAgreeing: 1,
  });

  const unwitnessed = store.registerWorker({ capability: unwitnessedBrowserCapability });
  assert.equal(store.workerProfiles().find((profile) => profile.workerId === unwitnessed.worker.workerId)?.allowedWorkloadTier, "observe-only");
  assert.equal(store.assignNext(auth(unwitnessed)), null);

  const trusted = store.registerWorker({ capability: webgpuCapability });
  assert.equal(store.workerProfiles().find((profile) => profile.workerId === trusted.worker.workerId)?.allowedWorkloadTier, "observe-only");
  assert.equal(store.assignNext(auth(trusted)), null);

  const witnessTask = store.seedDeviceWitnessRenderTask({ minExecutions: 1, minAgreeing: 1 });
  const witness = store.assignNext(auth(trusted))!;
  assert.equal(witness.task.taskId, witnessTask.taskId);
  store.acceptAssignment({
    ...auth(trusted),
    assignmentId: witness.assignment.assignmentId,
    assignmentToken: witness.assignment.assignmentToken,
  });
  const witnessReceipt = store.submitReceipt({
    ...auth(trusted),
    assignmentId: witness.assignment.assignmentId,
    assignmentToken: witness.assignment.assignmentToken,
    taskId: witness.task.taskId,
    chunkId: witness.chunk.chunkId,
    ...referenceReceiptFields(witness.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 4,
  });
  assert.equal(witnessReceipt.receipt.decision, "accepted");

  const next = store.assignNext(auth(trusted));
  assert.equal(next?.task.taskId, task.taskId);
  assert.equal(next?.task.kind, "m3t4.public_artifact_verify.v0");
  const profile = store.workerProfiles().find((candidate) => candidate.workerId === trusted.worker.workerId);
  assert.equal(profile?.allowedWorkloadTier, "cpu-light");
  assert.equal(profile?.renderWitnessReceipts, 1);
  assert.ok((profile?.trustScore ?? 0) > 0.5);
});

test("public artifact verification receipts accept exported artifact hashes", () => {
  const now = clock();
  const store = new ComputeLabStore({ now, acceptAssignments: true });
  const payload = {
    matchId: "m1",
    tuple: { matchId: "m1", expectedLogHash: "abc123" },
  };
  const artifactJson = canonicalJson(payload);
  const task = store.seedPublicArtifactVerifyTask({
    matchId: "m1",
    artifactHash: "artifact-fnv",
    artifactSha256: sha256(artifactJson).value,
    artifactJson,
  });
  const w1 = store.registerWorker({ capability });
  const w2 = store.registerWorker({ capability });
  const a1 = store.assignNext(auth(w1))!;
  const a2 = store.assignNext(auth(w2))!;

  assert.equal(a1.task.kind, "m3t4.public_artifact_verify.v0");
  assert.equal(a1.chunk.chunkId, task.chunks[0].chunkId);
  store.acceptAssignment({ ...auth(w1), assignmentId: a1.assignment.assignmentId, assignmentToken: a1.assignment.assignmentToken });
  store.acceptAssignment({ ...auth(w2), assignmentId: a2.assignment.assignmentId, assignmentToken: a2.assignment.assignmentToken });

  const first = store.submitReceipt({
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...referenceReceiptFields(a1.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 1,
  });
  assert.equal(first.receipt.decision, "pending");

  const second = store.submitReceipt({
    ...auth(w2),
    assignmentId: a2.assignment.assignmentId,
    assignmentToken: a2.assignment.assignmentToken,
    taskId: a2.task.taskId,
    chunkId: a2.chunk.chunkId,
    ...referenceReceiptFields(a2.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 1,
  });
  assert.equal(second.receipt.decision, "accepted");
  assert.equal(second.validation?.status, "accepted");
  const stats = store.publicStats({ suppressSmall: false });
  assert.equal(stats.scoreVersion, "compute-score-v1");
  assert.equal(stats.scoreBreakdown.acceptedPublicArtifactChunks, 1);
  assert.equal(stats.scoreBreakdown.acceptedSeedSweepChunks, 0);
  assert.equal(stats.scoreBreakdown.acceptedReceipts, 2);
  assert.ok(stats.computeScore > 0);
});

test("replay verify receipts accept public action-log replay artifacts", () => {
  const now = clock();
  const store = new ComputeLabStore({ now, acceptAssignments: true });
  const replayArtifactJson = publicReplayArtifactJson("rv-store");
  const task = store.seedReplayVerifyTask({ replayArtifactJson });
  const w1 = store.registerWorker({ capability });
  const w2 = store.registerWorker({ capability });
  const a1 = store.assignNext(auth(w1))!;
  const a2 = store.assignNext(auth(w2))!;

  assert.equal(a1.task.kind, "m3t4.replay_verify.v1");
  assert.equal(a1.chunk.chunkId, task.chunks[0].chunkId);
  assert.equal(task.validationPolicy.expectedOutputHash?.value, runReplayVerify({ replayArtifactJson }).outputHash.value);
  store.acceptAssignment({ ...auth(w1), assignmentId: a1.assignment.assignmentId, assignmentToken: a1.assignment.assignmentToken });
  store.acceptAssignment({ ...auth(w2), assignmentId: a2.assignment.assignmentId, assignmentToken: a2.assignment.assignmentToken });

  const first = store.submitReceipt({
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...referenceReceiptFields(a1.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 2,
  });
  assert.equal(first.receipt.decision, "pending");

  const second = store.submitReceipt({
    ...auth(w2),
    assignmentId: a2.assignment.assignmentId,
    assignmentToken: a2.assignment.assignmentToken,
    taskId: a2.task.taskId,
    chunkId: a2.chunk.chunkId,
    ...referenceReceiptFields(a2.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 2,
  });
  assert.equal(second.receipt.decision, "accepted");
  assert.equal(second.validation?.status, "accepted");

  const badge = store.replayBadge("rv-store");
  const replayArtifact = JSON.parse(replayArtifactJson);
  assert.equal(badge?.status, "verified");
  assert.equal(badge?.workload, "m3t4.replay_verify.v1");
  assert.equal(badge?.agreedReceipts, 2);
  assert.equal(badge?.rulesHash, replayArtifact.trust.simConstantsHash);
  assert.equal(badge?.stageHash, replayArtifact.integrity.stageHash);
  assert.equal(badge?.actionLogHash, replayArtifact.actions.hash);
  assert.equal(badge?.outputHash, task.validationPolicy.expectedOutputHash?.value);
  assert.deepEqual(badge?.transports, ["http"]);
});

test("replay verify rejects private player configs before assignment", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const replayArtifactJson = publicReplayArtifactJson("rv-private", { includePrivateConfig: true });
  assert.throws(
    () => store.seedReplayVerifyTask({ replayArtifactJson }),
    /private player config is not allowed/,
  );
});

test("dashboard separates WebRTC public artifact receipts from measurement receipts", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const payload = {
    matchId: "webrtc-artifact-dashboard",
    tuple: { matchId: "webrtc-artifact-dashboard", expectedLogHash: "abc123" },
  };
  const artifactJson = canonicalJson(payload);
  store.seedPublicArtifactVerifyTask({
    matchId: "webrtc-artifact-dashboard",
    artifactHash: "artifact-fnv",
    artifactSha256: sha256(artifactJson).value,
    artifactJson,
  });
  const s1 = signingKeyPair();
  const s2 = signingKeyPair();
  const w1 = store.registerWorker({ capability, signingPublicKey: s1.publicJwk });
  const w2 = store.registerWorker({ capability, signingPublicKey: s2.publicJwk });
  store.joinWebRtcPair(auth(w1));
  const pair = store.joinWebRtcPair(auth(w2)).pair;
  const a1 = store.assignNext(auth(w1))!;
  const a2 = store.assignNext(auth(w2))!;
  store.acceptAssignment({ ...auth(w1), assignmentId: a1.assignment.assignmentId, assignmentToken: a1.assignment.assignmentToken });
  store.acceptAssignment({ ...auth(w2), assignmentId: a2.assignment.assignmentId, assignmentToken: a2.assignment.assignmentToken });
  const adapterInfo = {
    transfer: "plasma-data",
    dataChannelBucket: "open",
    dataReceiptBucket: "ok",
  };
  const fields1 = referenceReceiptFields(a1.chunk);
  const receipt1 = {
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...fields1,
    executionMode: "cpu" as const,
    transport: "webrtc" as const,
    adapterInfo: {
      ...adapterInfo,
      peerSubreceipt: signedPeerSubreceipt({
        pairId: pair.pairId,
        requestId: "dashboard-1",
        requester: w1,
        peer: w2,
        assignmentId: a1.assignment.assignmentId,
        taskId: a1.task.taskId,
        chunkId: a1.chunk.chunkId,
        kernelId: fields1.kernelId,
        kernelHash: fields1.kernelHash,
        inputHash: fields1.inputHash,
        artifactHash: fields1.artifactHash,
        outputHash: fields1.outputHash,
        executionMode: "cpu",
        computeMs: 1,
        clientVersion: "dashboard-test",
      }, s2.privateKey),
    },
    computeMs: 1,
  };
  store.submitReceipt({
    ...receipt1,
    ...signedReceiptFields(receipt1, s1.privateKey),
  });
  const fields2 = referenceReceiptFields(a2.chunk);
  const receipt2 = {
    ...auth(w2),
    assignmentId: a2.assignment.assignmentId,
    assignmentToken: a2.assignment.assignmentToken,
    taskId: a2.task.taskId,
    chunkId: a2.chunk.chunkId,
    ...fields2,
    executionMode: "cpu" as const,
    transport: "webrtc" as const,
    adapterInfo: {
      ...adapterInfo,
      peerSubreceipt: signedPeerSubreceipt({
        pairId: pair.pairId,
        requestId: "dashboard-2",
        requester: w2,
        peer: w1,
        assignmentId: a2.assignment.assignmentId,
        taskId: a2.task.taskId,
        chunkId: a2.chunk.chunkId,
        kernelId: fields2.kernelId,
        kernelHash: fields2.kernelHash,
        inputHash: fields2.inputHash,
        artifactHash: fields2.artifactHash,
        outputHash: fields2.outputHash,
        executionMode: "cpu",
        computeMs: 1,
        clientVersion: "dashboard-test",
      }, s1.privateKey),
    },
    computeMs: 1,
  };
  store.submitReceipt({
    ...receipt2,
    ...signedReceiptFields(receipt2, s2.privateKey),
  });

  const dashboard = store.dashboard() as any;
  assert.deepEqual(dashboard.receiptTransportSummary, [{
    taskKind: "m3t4.public_artifact_verify.v0",
    validationMode: "expected-hash",
    transport: "webrtc",
    transfer: "plasma-data",
    dataChannelBucket: "open",
    dataReceiptBucket: "ok",
    decision: "accepted",
    count: 2,
  }]);
});

test("public artifact verification produces replay badge summaries", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const payload = {
    matchId: "badge-1",
    tuple: { matchId: "badge-1", expectedLogHash: "abc123", simConstantsHash: "rules-1" },
    integrity: { stageHash: "stage-1" },
  };
  const artifactJson = canonicalJson(payload);
  store.seedPublicArtifactVerifyTask({
    matchId: "badge-1",
    artifactHash: "artifact-fnv",
    artifactSha256: sha256(artifactJson).value,
    artifactJson,
  });
  const w1 = store.registerWorker({ capability });
  const w2 = store.registerWorker({ capability });
  const a1 = store.assignNext(auth(w1))!;
  const a2 = store.assignNext(auth(w2))!;
  store.acceptAssignment({ ...auth(w1), assignmentId: a1.assignment.assignmentId, assignmentToken: a1.assignment.assignmentToken });
  store.acceptAssignment({ ...auth(w2), assignmentId: a2.assignment.assignmentId, assignmentToken: a2.assignment.assignmentToken });
  store.submitReceipt({
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...referenceReceiptFields(a1.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 1,
  });
  store.submitReceipt({
    ...auth(w2),
    assignmentId: a2.assignment.assignmentId,
    assignmentToken: a2.assignment.assignmentToken,
    taskId: a2.task.taskId,
    chunkId: a2.chunk.chunkId,
    ...referenceReceiptFields(a2.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 1,
  });

  const badge = store.replayBadge("badge-1");
  assert.equal(badge?.status, "verified");
  assert.equal(badge?.agreedReceipts, 2);
  assert.equal(badge?.rulesHash, "rules-1");
  assert.equal(badge?.stageHash, "stage-1");
});

test("seed sweep receipts accept deterministic public preset batches", () => {
  const now = clock();
  const store = new ComputeLabStore({ now, acceptAssignments: true });
  const task = store.seedSeedSweepTask({
    stageId: "boardroom",
    brainA: "unicorn",
    brainB: "disruptor",
    seedStart: 10,
    seedEndExclusive: 14,
    seedChunkSize: 4,
  });
  const w1 = store.registerWorker({ capability });
  const w2 = store.registerWorker({ capability });
  const a1 = store.assignNext(auth(w1))!;
  const a2 = store.assignNext(auth(w2))!;
  assert.equal(a1.task.kind, "m3t4.seed_sweep.v0");
  assert.equal(a1.chunk.chunkId, task.chunks[0].chunkId);
  assert.equal(runSeedSweep(a1.chunk.params as any).outputHash.value, a1.chunk.expectedOutputHash.value);

  store.acceptAssignment({ ...auth(w1), assignmentId: a1.assignment.assignmentId, assignmentToken: a1.assignment.assignmentToken });
  store.acceptAssignment({ ...auth(w2), assignmentId: a2.assignment.assignmentId, assignmentToken: a2.assignment.assignmentToken });
  const first = store.submitReceipt({
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...referenceReceiptFields(a1.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 10,
  });
  assert.equal(first.receipt.decision, "pending");
  const second = store.submitReceipt({
    ...auth(w2),
    assignmentId: a2.assignment.assignmentId,
    assignmentToken: a2.assignment.assignmentToken,
    taskId: a2.task.taskId,
    chunkId: a2.chunk.chunkId,
    ...referenceReceiptFields(a2.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 11,
  });
  assert.equal(second.receipt.decision, "accepted");
  assert.equal(second.validation?.status, "accepted");
  const stats = store.publicStats({ suppressSmall: false });
  assert.equal(stats.scoreVersion, "compute-score-v1");
  assert.equal(stats.scoreBreakdown.acceptedSeedSweepChunks, 1);
  assert.equal(stats.scoreBreakdown.acceptedSeedSweepSeeds, 4);
  assert.equal(stats.scoreBreakdown.acceptedReceipts, 2);
  assert.ok(stats.computeScore > 0);
});

test("image tile infer receipts accept deterministic low-bandwidth tile classification", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const preset = IMAGE_TILE_SAMPLE_PRESETS[0];
  const task = store.seedImageTileInferTask({
    sourceId: preset.sourceId,
    width: preset.width,
    height: preset.height,
    rgbaBase64: preset.rgbaBase64,
    topK: 3,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const worker = store.registerWorker({ capability });
  const nextBody = store.assignNext(auth(worker))!;
  assert.equal(nextBody.task.kind, "ml.image_tile_infer.v0");
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referenceReceiptFields(nextBody.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 4,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal(result.validation?.status, "accepted");
  assert.equal(store.getTask(task.taskId)?.status, "complete");
});

test("microscopy tile score receipts accept deterministic scorecards", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const preset = MICROSCOPY_TILE_SAMPLE_PRESETS[0];
  const task = store.seedMicroscopyTileScoreTask({
    sourceId: preset.sourceId,
    width: preset.width,
    height: preset.height,
    rgbaBase64: preset.rgbaBase64,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const worker = store.registerWorker({ capability });
  const nextBody = store.assignNext(auth(worker))!;
  assert.equal(nextBody.task.kind, "science.microscopy_tile_score.v0");
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referenceReceiptFields(nextBody.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 4,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal(result.validation?.status, "accepted");
  assert.equal(store.getTask(task.taskId)?.status, "complete");
});

test("exploit search receipts accept deterministic flagged-findings summaries", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedExploitSearchTask({
    stageId: "boardroom",
    brainA: "unicorn",
    brainB: "disruptor",
    seedStart: 1,
    seedEndExclusive: 5,
    maxTicks: 3600,
    topFindings: 4,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const worker = store.registerWorker({ capability });
  const nextBody = store.assignNext(auth(worker))!;
  assert.equal(nextBody.task.kind, "m3t4.exploit_search.v0");
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referenceReceiptFields(nextBody.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 12,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal(result.validation?.status, "accepted");
  assert.equal(store.getTask(task.taskId)?.status, "complete");
});

test("asset tile audit receipts accept deterministic trim and bleed summaries", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const preset = IMAGE_TILE_SAMPLE_PRESETS[1];
  const task = store.seedAssetTileAuditTask({
    sourceId: preset.sourceId,
    width: preset.width,
    height: preset.height,
    rgbaBase64: preset.rgbaBase64,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const worker = store.registerWorker({ capability });
  const nextBody = store.assignNext(auth(worker))!;
  assert.equal(nextBody.task.kind, "asset.tile_audit.v0");
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referenceReceiptFields(nextBody.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 4,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal(result.validation?.status, "accepted");
  assert.equal(store.getTask(task.taskId)?.status, "complete");
});

test("tensor tile receipts require webgpu-light workers and accept CPU reference hashes", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const worker = store.registerWorker({ capability: webgpuCapability });
  const task = store.seedTensorTileTask({
    seed: 9,
    rows: 4,
    cols: 5,
    depth: 6,
    minExecutions: 1,
    minAgreeing: 1,
  });
  assert.equal(store.workerProfiles().find((profile) => profile.workerId === worker.worker.workerId)?.allowedWorkloadTier, "observe-only");
  assert.equal(store.assignNext(auth(worker)), null);

  const witnessTask = store.seedDeviceWitnessWebGpuTask({ seed: 7, count: 16, minExecutions: 1, minAgreeing: 1 });
  const witness = store.assignNext(auth(worker))!;
  assert.equal(witness.task.taskId, witnessTask.taskId);
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: witness.assignment.assignmentId,
    assignmentToken: witness.assignment.assignmentToken,
  });
  const witnessReceipt = store.submitReceipt({
    ...auth(worker),
    assignmentId: witness.assignment.assignmentId,
    assignmentToken: witness.assignment.assignmentToken,
    taskId: witness.task.taskId,
    chunkId: witness.chunk.chunkId,
    ...referenceReceiptFields(witness.chunk),
    executionMode: "webgpu",
    transport: "http",
    computeMs: 4,
  });
  assert.equal(witnessReceipt.receipt.decision, "accepted");

  const next = store.assignNext(auth(worker))!;
  assert.equal(next.task.taskId, task.taskId);
  assert.equal(next.task.kind, "plasma.tensor_tile.v0");
  assert.equal(runTensorTileReference(next.chunk.params as any).outputHash.value, next.chunk.expectedOutputHash.value);
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: next.assignment.assignmentToken,
  });
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: next.assignment.assignmentToken,
    taskId: next.task.taskId,
    chunkId: next.chunk.chunkId,
    ...referenceReceiptFields(next.chunk),
    executionMode: "webgpu",
    transport: "http",
    computeMs: 6,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal(result.validation?.status, "accepted");
  const stats = store.publicStats({ suppressSmall: false });
  assert.equal(stats.scoreBreakdown.acceptedTensorTileChunks, 1);
  assert.equal(stats.scoreBreakdown.acceptedTensorTileCells, 20);
  assert.ok(stats.computeScore > 0);
});

test("contact map tile receipts require webgpu-light workers and accept CPU reference hashes", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const worker = store.registerWorker({ capability: webgpuCapability });
  acceptWebGpuWitness(store, worker);
  const task = store.seedContactMapTileTask({
    rowResidues: "MKTAYIAKQRQISFVK",
    colResidues: "SHFSRQDILDLIPTSS",
    rowStart: 0,
    colStart: 24,
    minSeparation: 8,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const next = store.assignNext(auth(worker))!;
  assert.equal(next.task.taskId, task.taskId);
  assert.equal(next.task.kind, "science.contact_map_tile.v0");
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: next.assignment.assignmentToken,
  });
  const expectedOutputHash = runContactMapTileReference({
    rowResidues: "MKTAYIAKQRQISFVK",
    colResidues: "SHFSRQDILDLIPTSS",
    rowStart: 0,
    colStart: 24,
    minSeparation: 8,
  }).outputHash;
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: next.assignment.assignmentToken,
    taskId: next.task.taskId,
    chunkId: next.chunk.chunkId,
    ...referenceReceiptFields(next.chunk),
    outputHash: expectedOutputHash,
    executionMode: "webgpu",
    transport: "http",
    computeMs: 11,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal(result.validation?.status, "accepted");
  const stats = store.publicStats({ suppressSmall: false });
  assert.equal(stats.scoreBreakdown.acceptedContactMapTileChunks, 1);
  assert.equal(stats.scoreBreakdown.acceptedContactMapTileCells, 256);
  assert.ok(stats.computeScore > 0);
});

test("genome kmer receipts accept CPU reference hashes and update compute score", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const kmerCapability: WorkerCapability = {
    ...capability,
    kernels: [...capability.kernels, "science.genome_kmer.v0"],
  };
  const worker = store.registerWorker({ capability: kmerCapability });
  const task = store.seedGenomeKmerTask({
    sequenceId: "test-snippet",
    sequence: "ACGTACGTACGTACGT",
    k: 3,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const next = store.assignNext(auth(worker))!;
  assert.equal(next.task.kind, "science.genome_kmer.v0");
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: next.assignment.assignmentToken,
  });
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: next.assignment.assignmentToken,
    taskId: next.task.taskId,
    chunkId: next.chunk.chunkId,
    ...referenceReceiptFields(next.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 1,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal(result.validation?.status, "accepted");
});

test("public contact map aggregate endpoint lists accepted receipts", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const worker = store.registerWorker({ capability: webgpuCapability });
  acceptWebGpuWitness(store, worker);
  const task = store.seedContactMapTileTask({
    rowResidues: "MKTAYIAKQRQISFVK",
    colResidues: "SHFSRQDILDLIPTSS",
    rowStart: 0,
    colStart: 24,
    minSeparation: 8,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const next = store.assignNext(auth(worker))!;
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: next.assignment.assignmentToken,
  });
  const expectedOutputHash = runContactMapTileReference({
    rowResidues: "MKTAYIAKQRQISFVK",
    colResidues: "SHFSRQDILDLIPTSS",
    rowStart: 0,
    colStart: 24,
    minSeparation: 8,
  }).outputHash;
  store.submitReceipt({
    ...auth(worker),
    assignmentId: next.assignment.assignmentId,
    assignmentToken: next.assignment.assignmentToken,
    taskId: next.task.taskId,
    chunkId: next.chunk.chunkId,
    ...referenceReceiptFields(next.chunk),
    outputHash: expectedOutputHash,
    executionMode: "webgpu",
    transport: "http",
    computeMs: 9,
  });
  const aggregate = store.publicContactMapAggregate();
  assert.equal(aggregate.kernelId, "science.contact_map_tile.v0");
  assert.equal(aggregate.totalTasks, 1);
  assert.equal(aggregate.totalAcceptedReceipts, 1);
  assert.equal(aggregate.tiles.length, 1);
  assert.equal(aggregate.tiles[0].taskId, task.taskId);
  assert.equal(aggregate.tiles[0].rowStart, 0);
  assert.equal(aggregate.tiles[0].colStart, 24);
  assert.equal(aggregate.tiles[0].receipts.length, 1);
  assert.equal(aggregate.tiles[0].receipts[0].transport, "http");
});

test("WebRTC tensor tile peer subassignments require webgpu-light peers", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const requesterSigning = signingKeyPair();
  const peerSigning = signingKeyPair();
  const requester = store.registerWorker({ capability: webgpuCapability, signingPublicKey: requesterSigning.publicJwk });
  const peer = store.registerWorker({ capability: webgpuCapability, signingPublicKey: peerSigning.publicJwk });
  acceptWebGpuWitness(store, requester, requesterSigning.privateKey);
  const task = store.seedTensorTileTask({
    seed: 5,
    rows: 4,
    cols: 4,
    depth: 8,
    minExecutions: 1,
    minAgreeing: 1,
    requiredTransport: "webrtc",
    requiredPeerSubreceipt: true,
  });
  store.joinWebRtcPair(auth(requester));
  const pair = store.joinWebRtcPair(auth(peer)).pair;
  const nextBody = store.assignNext(auth(requester))!;
  store.acceptAssignment({
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  assert.throws(() => store.issuePeerSubassignment({
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    pairId: pair.pairId,
    pairToken: pair.token,
    requestId: "tensor-peer-tier",
  }), /peer workload tier insufficient/);
  assert.equal(task.kind, "plasma.tensor_tile.v0");
});

test("WebRTC data receipts require peer-signed subreceipts bound to the pair", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const requesterSigning = signingKeyPair();
  const peerSigning = signingKeyPair();
  const task = store.seedSeedSweepTask({
    stageId: "boardroom",
    brainA: "unicorn",
    brainB: "disruptor",
    seedStart: 10,
    seedEndExclusive: 14,
    seedChunkSize: 4,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const requester = store.registerWorker({ capability, signingPublicKey: requesterSigning.publicJwk });
  const peer = store.registerWorker({ capability, signingPublicKey: peerSigning.publicJwk });
  store.joinWebRtcPair(auth(requester));
  const pair = store.joinWebRtcPair(auth(peer)).pair;
  const nextBody = store.assignNext(auth(requester))!;
  store.acceptAssignment({
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const fields = referenceReceiptFields(nextBody.chunk);
  const receiptFields = {
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...fields,
    executionMode: "cpu" as const,
    transport: "webrtc" as const,
    computeMs: 12,
    clientVersion: "webrtc-peer-test",
    adapterInfo: {
      peerSubreceipt: signedPeerSubreceipt({
        pairId: pair.pairId,
        requestId: "peer-test-1",
        requester,
        peer,
        assignmentId: nextBody.assignment.assignmentId,
        taskId: task.taskId,
        chunkId: nextBody.chunk.chunkId,
        kernelId: fields.kernelId,
        kernelHash: fields.kernelHash,
        inputHash: fields.inputHash,
        artifactHash: fields.artifactHash,
        outputHash: fields.outputHash,
        executionMode: "cpu",
        computeMs: 8,
        clientVersion: "peer-test",
      }, peerSigning.privateKey),
    },
  };

  const accepted = store.submitReceipt({
    ...receiptFields,
    ...signedReceiptFields(receiptFields, requesterSigning.privateKey),
  });
  assert.equal(accepted.receipt.decision, "accepted");
  assert.equal(accepted.validation?.status, "accepted");
});

test("WebRTC data receipts reject missing peer subreceipts", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const signing = signingKeyPair();
  const task = store.seedSeedSweepTask({
    stageId: "boardroom",
    brainA: "unicorn",
    brainB: "disruptor",
    seedStart: 20,
    seedEndExclusive: 24,
    seedChunkSize: 4,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const worker = store.registerWorker({ capability, signingPublicKey: signing.publicJwk });
  const nextBody = store.assignNext(auth(worker))!;
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const receiptFields = {
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referenceReceiptFields(nextBody.chunk),
    executionMode: "cpu" as const,
    transport: "webrtc" as const,
    computeMs: 12,
    clientVersion: "webrtc-peer-test",
  };

  const rejected = store.submitReceipt({
    ...receiptFields,
    ...signedReceiptFields(receiptFields, signing.privateKey),
  });
  assert.equal(rejected.receipt.decision, "malformed");
  assert.equal(rejected.receipt.reason, "peer subreceipt required");
});

test("WebRTC data receipts reject expired pair evidence", () => {
  let nowMs = 1_000;
  const store = new ComputeLabStore({
    acceptAssignments: true,
    now: () => nowMs,
    webrtcSessionTtlMs: 500,
  });
  const requesterSigning = signingKeyPair();
  const peerSigning = signingKeyPair();
  const task = store.seedSeedSweepTask({
    stageId: "boardroom",
    brainA: "unicorn",
    brainB: "disruptor",
    seedStart: 24,
    seedEndExclusive: 28,
    seedChunkSize: 4,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const requester = store.registerWorker({ capability, signingPublicKey: requesterSigning.publicJwk });
  const peer = store.registerWorker({ capability, signingPublicKey: peerSigning.publicJwk });
  store.joinWebRtcPair(auth(requester));
  const pair = store.joinWebRtcPair(auth(peer)).pair;
  const nextBody = store.assignNext(auth(requester))!;
  store.acceptAssignment({
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  nowMs = pair.expiresAt + 1;
  const fields = referenceReceiptFields(nextBody.chunk);
  const receiptFields = {
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...fields,
    executionMode: "cpu" as const,
    transport: "webrtc" as const,
    computeMs: 12,
    adapterInfo: {
      peerSubreceipt: signedPeerSubreceipt({
        pairId: pair.pairId,
        requestId: "peer-expired-1",
        requester,
        peer,
        assignmentId: nextBody.assignment.assignmentId,
        taskId: task.taskId,
        chunkId: nextBody.chunk.chunkId,
        kernelId: fields.kernelId,
        kernelHash: fields.kernelHash,
        inputHash: fields.inputHash,
        artifactHash: fields.artifactHash,
        outputHash: fields.outputHash,
        executionMode: "cpu",
        computeMs: 8,
      }, peerSigning.privateKey),
    },
  };
  const rejected = store.submitReceipt({
    ...receiptFields,
    ...signedReceiptFields(receiptFields, requesterSigning.privateKey),
  });
  assert.equal(rejected.receipt.decision, "malformed");
  assert.equal(rejected.receipt.reason, "peer subreceipt pair expired");
});

test("WebRTC proof tasks reject informal peer subreceipts", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const requesterSigning = signingKeyPair();
  const peerSigning = signingKeyPair();
  const task = store.seedSeedSweepTask({
    stageId: "boardroom",
    brainA: "unicorn",
    brainB: "disruptor",
    seedStart: 30,
    seedEndExclusive: 34,
    seedChunkSize: 4,
    minExecutions: 1,
    minAgreeing: 1,
    requiredTransport: "webrtc",
    requiredPeerSubreceipt: true,
  });
  const requester = store.registerWorker({ capability, signingPublicKey: requesterSigning.publicJwk });
  const peer = store.registerWorker({ capability, signingPublicKey: peerSigning.publicJwk });
  store.joinWebRtcPair(auth(requester));
  const pair = store.joinWebRtcPair(auth(peer)).pair;
  const nextBody = store.assignNext(auth(requester))!;
  store.acceptAssignment({
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const fields = referenceReceiptFields(nextBody.chunk);
  const baseReceipt = {
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...fields,
    executionMode: "cpu" as const,
    transport: "webrtc" as const,
    computeMs: 12,
    clientVersion: "webrtc-peer-test",
  };
  const peerSubreceipt = signedPeerSubreceipt({
    pairId: pair.pairId,
    requestId: "peer-required-1",
    requester,
    peer,
    assignmentId: nextBody.assignment.assignmentId,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    kernelId: fields.kernelId,
    kernelHash: fields.kernelHash,
    inputHash: fields.inputHash,
    artifactHash: fields.artifactHash,
    outputHash: fields.outputHash,
    executionMode: "cpu",
    computeMs: 8,
    clientVersion: "peer-test",
  }, peerSigning.privateKey);
  const rejected = store.submitReceipt({
    ...baseReceipt,
    adapterInfo: { peerSubreceipt },
    ...signedReceiptFields({ ...baseReceipt, adapterInfo: { peerSubreceipt } }, requesterSigning.privateKey),
  });
  assert.equal(rejected.receipt.decision, "malformed");
  assert.equal(rejected.receipt.reason, "peer subassignment required");
});

test("WebRTC proof tasks require accepted server-issued peer subassignments", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const requesterSigning = signingKeyPair();
  const peerSigning = signingKeyPair();
  const task = store.seedSeedSweepTask({
    stageId: "boardroom",
    brainA: "unicorn",
    brainB: "disruptor",
    seedStart: 30,
    seedEndExclusive: 34,
    seedChunkSize: 4,
    minExecutions: 1,
    minAgreeing: 1,
    requiredTransport: "webrtc",
    requiredPeerSubreceipt: true,
  });
  const requester = store.registerWorker({ capability, signingPublicKey: requesterSigning.publicJwk });
  const peer = store.registerWorker({ capability, signingPublicKey: peerSigning.publicJwk });
  store.joinWebRtcPair(auth(requester));
  const pair = store.joinWebRtcPair(auth(peer)).pair;
  const nextBody = store.assignNext(auth(requester))!;
  store.acceptAssignment({
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const fields = referenceReceiptFields(nextBody.chunk);
  const baseReceipt = {
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...fields,
    executionMode: "cpu" as const,
    transport: "webrtc" as const,
    computeMs: 12,
    clientVersion: "webrtc-peer-test",
  };

  const peerSubassignment = store.issuePeerSubassignment({
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    pairId: pair.pairId,
    pairToken: pair.token,
    requestId: "peer-required-2",
  });
  const peerSubreceipt = signedPeerSubreceipt({
    peerAssignmentId: peerSubassignment.peerAssignmentId,
    pairId: pair.pairId,
    requestId: peerSubassignment.requestId,
    requester,
    peer,
    assignmentId: nextBody.assignment.assignmentId,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    kernelId: fields.kernelId,
    kernelHash: fields.kernelHash,
    inputHash: fields.inputHash,
    artifactHash: fields.artifactHash,
    outputHash: fields.outputHash,
    executionMode: "cpu",
    computeMs: 8,
    clientVersion: "peer-test",
  }, peerSigning.privateKey);
  const peerReceipt = store.submitPeerSubassignmentReceipt({
    ...auth(peer),
    peerAssignmentId: peerSubassignment.peerAssignmentId,
    peerAssignmentToken: peerSubassignment.peerAssignmentToken,
    peerSubreceipt,
  });
  assert.equal(peerReceipt.status, "accepted");

  const acceptedFields = {
    ...baseReceipt,
    adapterInfo: { peerSubreceipt },
  };
  const accepted = store.submitReceipt({
    ...acceptedFields,
    ...signedReceiptFields(acceptedFields, requesterSigning.privateKey),
  });
  assert.equal(accepted.receipt.decision, "accepted");
  assert.equal(accepted.validation?.status, "accepted");

  const segment = store.sealReceiptLogSegment({ maxEntries: 20 });
  assert.ok(segment);
  const archiveVerified = store.verifyReceiptLogArchive();
  assert.equal(archiveVerified.ok, true);
  assert.equal(archiveVerified.acceptedReceipts, 1);
  assert.equal(archiveVerified.acceptedWebRtcReceipts, 1);
  assert.equal(archiveVerified.acceptedStrictWebRtcReceipts, 1);
  assert.equal(archiveVerified.acceptedKernels["m3t4.seed_sweep.v0"], 1);
  const projection = store.publicReceiptLogProjection();
  assert.equal(projection.acceptedStrictWebRtcReceipts, 1);
});

test("WebRTC tensor tile proof tasks accept accepted peer subassignments from webgpu-light peers", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const requesterSigning = signingKeyPair();
  const peerSigning = signingKeyPair();
  const requester = store.registerWorker({ capability: webgpuCapability, signingPublicKey: requesterSigning.publicJwk });
  const peer = store.registerWorker({ capability: webgpuCapability, signingPublicKey: peerSigning.publicJwk });
  acceptWebGpuWitness(store, requester, requesterSigning.privateKey);
  acceptWebGpuWitness(store, peer, peerSigning.privateKey);
  const task = store.seedTensorTileTask({
    seed: 11,
    rows: 4,
    cols: 5,
    depth: 6,
    minExecutions: 1,
    minAgreeing: 1,
    requiredTransport: "webrtc",
    requiredPeerSubreceipt: true,
  });
  store.joinWebRtcPair(auth(requester));
  const pair = store.joinWebRtcPair(auth(peer)).pair;
  const nextBody = store.assignNext(auth(requester))!;
  store.acceptAssignment({
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const fields = referenceReceiptFields(nextBody.chunk);
  const baseReceipt = {
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...fields,
    executionMode: "webgpu" as const,
    transport: "webrtc" as const,
    computeMs: 9,
    clientVersion: "webrtc-tensor-test",
  };
  const peerSubassignment = store.issuePeerSubassignment({
    ...auth(requester),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    pairId: pair.pairId,
    pairToken: pair.token,
    requestId: "tensor-peer-ok",
  });
  const peerSubreceipt = signedPeerSubreceipt({
    peerAssignmentId: peerSubassignment.peerAssignmentId,
    pairId: pair.pairId,
    requestId: peerSubassignment.requestId,
    requester,
    peer,
    assignmentId: nextBody.assignment.assignmentId,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    kernelId: fields.kernelId,
    kernelHash: fields.kernelHash,
    inputHash: fields.inputHash,
    artifactHash: fields.artifactHash,
    outputHash: fields.outputHash,
    executionMode: "webgpu",
    computeMs: 7,
    clientVersion: "tensor-peer-test",
  }, peerSigning.privateKey);
  const peerReceipt = store.submitPeerSubassignmentReceipt({
    ...auth(peer),
    peerAssignmentId: peerSubassignment.peerAssignmentId,
    peerAssignmentToken: peerSubassignment.peerAssignmentToken,
    peerSubreceipt,
  });
  assert.equal(peerReceipt.status, "accepted");

  const acceptedFields = {
    ...baseReceipt,
    adapterInfo: { peerSubreceipt },
  };
  const accepted = store.submitReceipt({
    ...acceptedFields,
    ...signedReceiptFields(acceptedFields, requesterSigning.privateKey),
  });
  assert.equal(accepted.receipt.decision, "accepted");
  assert.equal(accepted.validation?.status, "accepted");
});

test("WebRTC proof tasks reject HTTP receipts even with correct output", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const signing = signingKeyPair();
  const task = store.seedSeedSweepTask({
    stageId: "boardroom",
    brainA: "unicorn",
    brainB: "disruptor",
    seedStart: 40,
    seedEndExclusive: 44,
    seedChunkSize: 4,
    minExecutions: 1,
    minAgreeing: 1,
    requiredTransport: "webrtc",
    requiredPeerSubreceipt: true,
  });
  const worker = store.registerWorker({ capability, signingPublicKey: signing.publicJwk });
  const nextBody = store.assignNext(auth(worker))!;
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const receiptFields = {
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referenceReceiptFields(nextBody.chunk),
    executionMode: "cpu" as const,
    transport: "http" as const,
    computeMs: 12,
  };
  const rejected = store.submitReceipt({
    ...receiptFields,
    ...signedReceiptFields(receiptFields, signing.privateKey),
  });
  assert.equal(rejected.receipt.decision, "malformed");
  assert.equal(rejected.receipt.reason, "required transport mismatch");
});

test("receipt log records submitted and decision events in verifiable sealed segments", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedPrimeTask({
    start: 10,
    endExclusive: 12,
    chunkSize: 2,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const worker = store.registerWorker({ capability });
  const nextBody = store.assignNext(auth(worker))!;
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const submitted = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referencePrimeReceiptFields(nextBody.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 3,
  });

  assert.equal(submitted.receipt.decision, "accepted");
  const entries = store.listReceiptLogEntries({ includeSegmented: true, limit: 10 });
  assert.deepEqual(entries.map((entry) => entry.eventKind), [
    "receipt-submitted",
    "validation-recorded",
    "receipt-decision",
  ]);
  const segment = store.sealReceiptLogSegment({ maxEntries: 10 });
  assert.ok(segment);
  const verified = store.verifyReceiptLogSegment(segment.segmentId);
  assert.equal(verified?.ok, true);
  const bundle = store.getReceiptLogSegment(segment.segmentId);
  assert.ok(bundle);
  const archiveVerified = verifyReceiptLogArchiveBundle([bundle]);
  assert.equal(archiveVerified.ok, true);
  assert.equal(archiveVerified.acceptedReceipts, 1);
  assert.equal(archiveVerified.acceptedKernels["prime-search.v0"], 1);
  const tampered = [
    { ...bundle.entries[0], decision: "rejected" as const },
    ...bundle.entries.slice(1),
  ];
  const tamperedVerification = verifyReceiptLogSegmentBundle(bundle.segment, tampered);
  assert.equal(tamperedVerification.ok, false);
  assert.ok(tamperedVerification.errors.some((error) => error.includes("entry hash mismatch")));
});

test("closed unexpired WebRTC pairs remain loadable as receipt evidence", () => {
  const pair = {
    pairId: "rtcpair-test",
    token: "ptok-test",
    createdAt: 1_000,
    expiresAt: 10_000,
    status: "closed" as const,
    offererWorkerId: "cw-a",
    offererSessionId: "cs-a",
    answererWorkerId: "cw-b",
    answererSessionId: "cs-b",
    candidates: [],
  };
  assert.equal(retainLoadWebRtcPair(pair, 5_000), true);
  assert.equal(retainLoadWebRtcPair(pair, 10_001), false);
});

test("persistent store saves and restores compute snapshots", async () => {
  let saved: Partial<ComputeLabSnapshot> = {};
  const persistence = {
    load: async () => saved,
    save: async (snapshot: ComputeLabSnapshot) => {
      saved = snapshot;
    },
  };
  const store = await PersistentComputeLabStore.create({ acceptAssignments: true }, persistence);
  const task = store.seedPrimeTask({ start: 10, endExclusive: 30, chunkSize: 20 });
  store.registerWorker({ capability });
  await store.flush();

  assert.equal(saved.tasks?.length, 1);
  assert.equal(saved.workers?.length, 1);

  const restored = await PersistentComputeLabStore.create({ acceptAssignments: true }, persistence);
  assert.equal(restored.getTask(task.taskId)?.chunks.length, 1);
  assert.equal(restored.summary().workers, 1);
});

test("persistent store saves and restores compute bundles", async () => {
  let saved: Partial<ComputeLabSnapshot> = {};
  const persistence = {
    load: async () => clone(saved),
    save: async (snapshot: ComputeLabSnapshot) => {
      saved = clone(snapshot);
    },
    savePatch: async (patch: Partial<ComputeLabSnapshot>) => {
      saved = mergeSnapshotPatch(saved, patch);
    },
  };
  const store = await PersistentComputeLabStore.create({ acceptAssignments: true }, persistence);
  const task = store.seedContactMapTileTask({
    rowResidues: "ACDE",
    colResidues: "FGHI",
    minExecutions: 1,
    minAgreeing: 1,
  });
  const bundle = store.createBundle({
    kind: "science",
    kernelId: "science.contact_map_tile.v0",
    matchId: "m-bundle",
    chunkIds: [task.chunks[0].chunkId],
  });
  store.markBundleRunning(bundle.bundleId);
  store.sealBundle({
    bundleId: bundle.bundleId,
    matchId: "m-bundle",
    matchReceiptHash: { algorithm: "sha256", value: "a".repeat(64) },
  });
  await store.flush();

  const restored = await PersistentComputeLabStore.create({ acceptAssignments: true }, persistence);
  const restoredBundle = restored.getBundle(bundle.bundleId);
  assert.ok(restoredBundle);
  assert.equal(restoredBundle.status, "sealed");
  assert.equal(restoredBundle.matchId, "m-bundle");
  assert.equal((restored.getTask(task.taskId) as any)?.bundleId, bundle.bundleId);
});

test("persistent store honors bounded assignment intake windows", async () => {
  let now = 1_000;
  let saved: Partial<ComputeLabSnapshot> = {};
  const persistence = {
    load: async () => saved,
    save: async (snapshot: ComputeLabSnapshot) => {
      saved = snapshot;
    },
  };
  const store = await PersistentComputeLabStore.create({ now: () => now, acceptAssignments: false }, persistence);

  store.setAcceptAssignments(true, 1000);
  assert.equal(store.summary().acceptAssignments, true);
  assert.equal(store.summary().assignmentIntakeClosesAt, 2_000);

  now = 2_001;
  assert.equal(store.summary().acceptAssignments, false);
  assert.equal(store.summary().assignmentIntakeClosesAt, null);
  await store.flush();
  assert.ok(saved);
});

test("persistent HTTP routes refresh and flush across store instances", async (t) => {
  let saved: Partial<ComputeLabSnapshot> = {};
  const persistence = {
    load: async () => clone(saved),
    save: async (snapshot: ComputeLabSnapshot) => {
      saved = clone(snapshot);
    },
  };
  const storeA = await PersistentComputeLabStore.create({ acceptAssignments: false }, persistence);
  const storeB = await PersistentComputeLabStore.create({ acceptAssignments: false }, persistence);
  const srvA = await boot(storeA, { ...baseConfig, adminToken: "secret", acceptAssignments: false });
  const srvB = await boot(storeB, { ...baseConfig, adminToken: "secret", acceptAssignments: false });
  t.after(async () => {
    await srvA.close();
    await srvB.close();
  });

  const seeded = await req(
    srvA.port,
    "POST",
    "/compute/admin/tasks/seed",
    { kind: "prime-search.v0", start: 10, endExclusive: 20, chunkSize: 10, minExecutions: 1, minAgreeing: 1 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(seeded.status, 200);

  const taskFromB = await req(
    srvB.port,
    "GET",
    `/compute/admin/tasks/${seeded.body.taskId}`,
    undefined,
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(taskFromB.status, 200);
  assert.equal(taskFromB.body.taskId, seeded.body.taskId);

  const enabled = await req(
    srvA.port,
    "POST",
    "/compute/admin/assignments",
    { acceptAssignments: true, durationMs: 60_000 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.acceptAssignments, true);

  const worker = await register(srvB.port, capability, "secret");
  const assigned = await next(srvB.port, worker);
  assert.equal(assigned.task.taskId, seeded.body.taskId);
});

test("persistent HTTP routes keep image tile tasks across store instances", async (t) => {
  let saved: Partial<ComputeLabSnapshot> = {};
  const persistence = {
    load: async () => clone(saved),
    save: async (snapshot: ComputeLabSnapshot) => {
      saved = clone(snapshot);
    },
  };
  const storeA = await PersistentComputeLabStore.create({ acceptAssignments: false }, persistence);
  const storeB = await PersistentComputeLabStore.create({ acceptAssignments: false }, persistence);
  const srvA = await boot(storeA, { ...baseConfig, adminToken: "secret", acceptAssignments: false });
  const srvB = await boot(storeB, { ...baseConfig, adminToken: "secret", acceptAssignments: false });
  t.after(async () => {
    await srvA.close();
    await srvB.close();
  });

  const preset = IMAGE_TILE_SAMPLE_PRESETS[0];
  const seeded = await req(
    srvA.port,
    "POST",
    "/compute/admin/tasks/image-tile-infer",
    {
      sourceId: preset.sourceId,
      width: preset.width,
      height: preset.height,
      rgbaBase64: preset.rgbaBase64,
      topK: 3,
      minExecutions: 1,
      minAgreeing: 1,
    },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(seeded.status, 200);

  const taskFromB = await req(
    srvB.port,
    "GET",
    `/compute/admin/tasks/${seeded.body.taskId}`,
    undefined,
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(taskFromB.status, 200);
  assert.equal(taskFromB.body.taskId, seeded.body.taskId);
  assert.equal(taskFromB.body.kind, "ml.image_tile_infer.v0");
});

test("persistent refresh reconciles quorum after concurrent receipt writes", async () => {
  let saved: Partial<ComputeLabSnapshot> = {};
  const persistence = {
    load: async () => clone(saved),
    save: async (snapshot: ComputeLabSnapshot) => {
      saved = clone(snapshot);
    },
    savePatch: async (patch: Partial<ComputeLabSnapshot>) => {
      saved = mergeSnapshotPatch(saved, patch);
    },
  };
  const setup = await PersistentComputeLabStore.create({ acceptAssignments: true }, persistence);
  setup.seedPrimeTask({ start: 10, endExclusive: 20, chunkSize: 10, minExecutions: 2, minAgreeing: 2 });
  const w1 = setup.registerWorker({ capability });
  const w2 = setup.registerWorker({ capability });
  const a1 = setup.assignNext(auth(w1))!;
  const a2 = setup.assignNext(auth(w2))!;
  setup.acceptAssignment({ ...auth(w1), assignmentId: a1.assignment.assignmentId, assignmentToken: a1.assignment.assignmentToken });
  setup.acceptAssignment({ ...auth(w2), assignmentId: a2.assignment.assignmentId, assignmentToken: a2.assignment.assignmentToken });
  await setup.flush();

  const instanceA = await PersistentComputeLabStore.create({ acceptAssignments: true }, persistence);
  const instanceB = await PersistentComputeLabStore.create({ acceptAssignments: true }, persistence);
  const r1 = instanceA.submitReceipt({
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...referenceReceiptFields(a1.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 10,
  });
  const r2 = instanceB.submitReceipt({
    ...auth(w2),
    assignmentId: a2.assignment.assignmentId,
    assignmentToken: a2.assignment.assignmentToken,
    taskId: a2.task.taskId,
    chunkId: a2.chunk.chunkId,
    ...referenceReceiptFields(a2.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 11,
  });
  assert.equal(r1.receipt.decision, "pending");
  assert.equal(r2.receipt.decision, "pending");
  await instanceA.flush();
  await instanceB.flush();

  const observer = await PersistentComputeLabStore.create({ acceptAssignments: true }, persistence);
  await observer.refresh();
  const task = observer.getTask(a1.task.taskId)!;
  assert.equal(task.chunks[0].status, "accepted");
  const dashboard = observer.dashboard() as any;
  const validations = dashboard.validationList.filter((entry: any) => entry.taskId === task.taskId);
  assert.equal(validations.length, 1);
  const validation = validations[0];
  assert.equal(validation.status, "accepted");
  assert.equal(observer.getReceipt(r1.receipt.receiptId)?.decision, "accepted");
  assert.equal(observer.getReceipt(r2.receipt.receiptId)?.decision, "accepted");
});

test("dashboard aggregates bucketed capability map", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  store.registerWorker({ capability: webgpuCapability });
  const dashboard = store.dashboard() as any;
  assert.equal(dashboard.capabilityMap.webgpu.available, 1);
  assert.equal(dashboard.capabilityMap.gpuVendorBucket.apple, 1);
  assert.equal(dashboard.capabilityMap.webgpuCorrectness.ok, 1);
  assert.equal(dashboard.capabilityMap.canvas2dFixture.ok, 1);
  assert.equal(dashboard.capabilityMap.webgpuThroughputBucket["1m+/s"], 1);
  assert.equal(dashboard.capabilityObservationMap.webgpuCorrectness.ok, 1);
  assert.equal(dashboard.workerList[0].adapterInfo.webgpuBenchmark, "ok");
});

test("dashboard derives worker profiles, class profiles, and public-safe stats", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const worker = store.registerWorker({ capability: webgpuCapability });
  store.submitConnectivityObservation({
    ...auth(worker),
    observation: {
      transport: "webrtc-signaling",
      status: "ok",
      mode: "quiet",
      networkTypeBucket: "4g",
      webrtcOpenMsBucket: "10-20ms",
      iceHostBucket: "yes",
      iceSrflxBucket: "yes",
      iceRelayBucket: "no",
      stunSuccessBucket: "yes",
      turnNeedBucket: "unknown",
    },
  });
  const witnessTask = store.seedDeviceWitnessWebGpuTask({ minExecutions: 1, minAgreeing: 1 });
  const witness = store.assignNext(auth(worker))!;
  assert.equal(witness.task.taskId, witnessTask.taskId);
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: witness.assignment.assignmentId,
    assignmentToken: witness.assignment.assignmentToken,
  });
  const witnessReceipt = store.submitReceipt({
    ...auth(worker),
    assignmentId: witness.assignment.assignmentId,
    assignmentToken: witness.assignment.assignmentToken,
    taskId: witness.task.taskId,
    chunkId: witness.chunk.chunkId,
    ...referenceReceiptFields(witness.chunk),
    executionMode: "webgpu",
    transport: "http",
    computeMs: 4,
  });
  assert.equal(witnessReceipt.receipt.decision, "accepted");

  const dashboard = store.dashboard() as any;
  assert.equal(dashboard.workerProfiles.length, 1);
  assert.equal(dashboard.workerProfiles[0].allowedWorkloadTier, "webgpu-light");
  assert.equal(dashboard.workerProfiles[0].webgpuWitnessReceipts, 1);
  assert.equal(dashboard.workerProfiles[0].webrtcDirectSuccessRate, 1);
  assert.ok(dashboard.workerProfiles[0].trustScore > 0.5);
  assert.equal(dashboard.workerProfiles[0].recentFailureRate, 0);
  assert.equal(dashboard.deviceClassProfiles[0].classId, "desktop-high");
  assert.equal(dashboard.networkClassProfiles[0].classId, "4g");
  assert.equal(dashboard.publicStats.privacy, "full");
  assert.equal(dashboard.publicStats.webgpuSupportedPct, 100);
  assert.equal(dashboard.publicStats.webrtcDirectSuccessPct, 100);
});

test("device witness connectivity observations stay bucketed and aggregate for admin", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const worker = store.registerWorker({ capability: webgpuCapability });
  const observation = store.submitConnectivityObservation({
    ...auth(worker),
    observation: {
      transport: "webrtc-local",
      status: "ok",
      mode: "quiet",
      networkTypeBucket: "4g",
      downlinkBucket: "20-99mbps",
      rttBucket: "20-50ms",
      webrtcOpenMsBucket: "10-20ms",
      iceGatherMsBucket: "20-50ms",
      iceHostBucket: "yes",
      iceSrflxBucket: "no",
      iceRelayBucket: "no",
      stunSuccessBucket: "unconfigured",
      turnNeedBucket: "unknown",
      dataChannelBucket: "open",
      dataWorkBucket: "request-ok",
      dataReceiptBucket: "ok",
      visibilityBucket: "visible",
      batteryBucket: "charging",
      notes: "opaque raw candidate should be discarded 192.168.1.10",
    },
  });
  assert.equal(observation.workerId, worker.worker.workerId);
  assert.equal(observation.notes, "other");
  const dashboard = store.dashboard() as any;
  assert.equal(dashboard.connectivityMap.transport["webrtc-local"], 1);
  assert.equal(dashboard.connectivityMap.iceHostBucket.yes, 1);
  assert.equal(dashboard.connectivityMap.networkTypeBucket["4g"], 1);
  assert.equal(dashboard.connectivityMap.dataWorkBucket["request-ok"], 1);
});

test("Device Witness WebGPU challenge validates as an assignment-bound receipt", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedDeviceWitnessWebGpuTask({ seed: 7, count: 64 });
  const worker = store.registerWorker({ capability: webgpuCapability });
  const nextBody = store.assignNext(auth(worker))!;
  assert.equal(nextBody.task.kind, "device_witness.webgpu.v0");
  assert.equal(nextBody.chunk.chunkId, task.chunks[0].chunkId);
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referenceReceiptFields(nextBody.chunk),
    executionMode: "webgpu",
    transport: "http",
    governorMode: "quiet",
    deviceClass: "desktop-high",
    adapterInfo: { webgpu: "available", webgpuCorrectness: "ok" },
    computeMs: 3,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal(result.validation?.status, "accepted");
  assert.equal(store.getTask(task.taskId)?.status, "complete");
});

test("Device Witness render fixture validates as an assignment-bound receipt", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedDeviceWitnessRenderTask();
  const worker = store.registerWorker({ capability: webgpuCapability });
  const nextBody = store.assignNext(auth(worker))!;
  assert.equal(nextBody.task.kind, "device_witness.render_fixture.v0");
  assert.equal(nextBody.chunk.chunkId, task.chunks[0].chunkId);
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referenceReceiptFields(nextBody.chunk),
    executionMode: "cpu",
    transport: "http",
    governorMode: "quiet",
    deviceClass: "desktop-high",
    adapterInfo: { canvas2dFixture: "ok" },
    computeMs: 2,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal(result.validation?.status, "accepted");
  assert.equal(store.getTask(task.taskId)?.status, "complete");
});

test("Device Witness derived buffer fixture binds source region kernel and output hashes", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedDeviceWitnessDerivedBufferTask({ seed: 5, count: 16 });
  const worker = store.registerWorker({ capability: webgpuCapability });
  const nextBody = store.assignNext(auth(worker))!;
  assert.equal(nextBody.task.kind, "device_witness.derived_buffer.v0");
  assert.equal(nextBody.chunk.chunkId, task.chunks[0].chunkId);
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referenceReceiptFields(nextBody.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 3,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal(result.validation?.status, "accepted");
  assert.equal(result.receipt.derived?.contractVersion, "derived-compute-extension.v0");
  assert.equal(
    result.receipt.derived?.sourceHashes[nextBody.chunk.params.sourceId as string]?.value,
    nextBody.chunk.params.sourceHash,
  );
  assert.equal(store.getTask(task.taskId)?.status, "complete");
});

test("Device Witness derived buffer fixture rejects mismatched derived output hash", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedDeviceWitnessDerivedBufferTask({ seed: 5, count: 16 });
  const worker = store.registerWorker({ capability: webgpuCapability });
  const nextBody = store.assignNext(auth(worker))!;
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const fields = referenceReceiptFields(nextBody.chunk);
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...fields,
    derived: {
      ...fields.derived!,
      derivedOutputHash: { algorithm: "sha256", value: "00".repeat(32) },
    },
    executionMode: "cpu",
    transport: "http",
    computeMs: 3,
  });
  assert.equal(result.receipt.decision, "output-mismatch");
  assert.equal(result.receipt.reason, "derived output hash mismatch");
  assert.notEqual(store.getTask(task.taskId)?.status, "complete");
});

test("Device Witness derived buffer fixture rejects missing source hash evidence", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedDeviceWitnessDerivedBufferTask({ seed: 5, count: 16 });
  const worker = store.registerWorker({ capability: webgpuCapability });
  const nextBody = store.assignNext(auth(worker))!;
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const fields = referenceReceiptFields(nextBody.chunk);
  const derived = {
    ...fields.derived!,
    sourceHashes: { ...fields.derived!.sourceHashes },
  };
  delete derived.sourceHashes[nextBody.chunk.params.sourceId as string];
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...fields,
    derived,
    executionMode: "cpu",
    transport: "http",
    computeMs: 3,
  });
  assert.equal(result.receipt.decision, "malformed");
  assert.equal(result.receipt.reason, "derived source hash required");
  assert.notEqual(store.getTask(task.taskId)?.status, "complete");
});

test("Device Witness derived buffer fixture rejects unknown producer kernel evidence", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedDeviceWitnessDerivedBufferTask({ seed: 5, count: 16 });
  const worker = store.registerWorker({ capability: webgpuCapability });
  const nextBody = store.assignNext(auth(worker))!;
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const fields = referenceReceiptFields(nextBody.chunk);
  const outputId = nextBody.chunk.params.outputId as string;
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...fields,
    derived: {
      ...fields.derived!,
      producerKernelHashes: {
        ...fields.derived!.producerKernelHashes,
        [outputId]: { algorithm: "sha256", value: "11".repeat(32) },
      },
    },
    executionMode: "cpu",
    transport: "http",
    computeMs: 3,
  });
  assert.equal(result.receipt.decision, "kernel-mismatch");
  assert.equal(result.receipt.reason, "derived producer kernel hash mismatch");
  assert.notEqual(store.getTask(task.taskId)?.status, "complete");
});

test("Device Witness WebRTC challenge validates as an assignment-bound measurement receipt", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedDeviceWitnessWebRtcTask({ timeoutMs: 500 });
  const worker = store.registerWorker({ capability: webgpuCapability });
  const nextBody = store.assignNext(auth(worker))!;
  assert.equal(nextBody.task.kind, "device_witness.webrtc.v0");
  assert.equal(nextBody.chunk.chunkId, task.chunks[0].chunkId);
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const transcript = {
    status: "ok",
    mode: "quiet",
    browserFamily: "chromium",
    deviceClass: "desktop-high",
    networkTypeBucket: "4g",
    downlinkBucket: "20-99mbps",
    rttBucket: "20-50ms",
    webrtcOpenMsBucket: "10-20ms",
    iceGatherMsBucket: "20-50ms",
    iceHostBucket: "yes",
    iceSrflxBucket: "no",
    iceRelayBucket: "no",
    stunSuccessBucket: "unconfigured",
    turnNeedBucket: "unknown",
    dataChannelBucket: "open",
    dataWorkBucket: "request-ok",
    dataReceiptBucket: "ok",
    visibilityBucket: "visible",
    batteryBucket: "charging",
  };
  const outputHash = hashCanonical({
    kind: nextBody.chunk.kind,
    params: nextBody.chunk.params,
    transcript,
  });
  const result = store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    kernelId: nextBody.chunk.kernelId,
    kernelHash: nextBody.chunk.kernelHash,
    inputHash: nextBody.chunk.inputHash,
    outputHash,
    determinismClass: "replicated-quorum",
    validationMode: "measurement",
    executionMode: "cpu",
    transport: "webrtc",
    governorMode: "quiet",
    deviceClass: "desktop-high",
    adapterInfo: {
      ...transcript,
      rawCandidate: "candidate:1 1 udp 123 192.168.1.2 54321 typ host",
    },
    computeMs: 12,
  });
  assert.equal(result.receipt.decision, "accepted");
  assert.equal((result.receipt.adapterInfo as any).rawCandidate, undefined);
  assert.equal(result.validation?.status, "accepted");
  assert.equal(result.validation?.reason, "measurement transcript accepted");
  assert.equal(store.getTask(task.taskId)?.status, "complete");
});

test("HTTP routes keep admin task creation behind the admin flag", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, taskAdminEnabled: false });
  t.after(() => srv.close());

  const resp = await req(srv.port, "POST", "/compute/admin/tasks/seed", {
    kind: "prime-search.v0",
  });
  assert.equal(resp.status, 403);
});

test("HTTP admin routes require the plasma admin token", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const missing = await req(srv.port, "POST", "/compute/admin/tasks/seed", {
    kind: "prime-search.v0",
  });
  assert.equal(missing.status, 403);

  const seeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/seed",
    { kind: "prime-search.v0", start: 10, endExclusive: 20, chunkSize: 5 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(seeded.status, 200);
  assert.equal(seeded.body.chunks, 2);
});

test("HTTP admin can seed public artifact verification from exported artifact", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());
  const payload = {
    matchId: "m2",
    tuple: { matchId: "m2", expectedLogHash: "ff00" },
  };
  const artifact = {
    matchId: "m2",
    artifactHash: "artifact-fnv",
    artifactSha256: sha256(canonicalJson(payload)).value,
    payload,
  };

  const seeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/public-artifact",
    { artifact },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(seeded.status, 200);
  assert.equal(seeded.body.chunks, 1);
  assert.equal(seeded.body.validationPolicy.requiredTransport, "webrtc");
  assert.equal(seeded.body.validationPolicy.requiredPeerSubreceipt, true);

  const worker = await register(srv.port, capability, "secret");
  const n = await next(srv.port, worker);
  assert.equal(n.task.kind, "m3t4.public_artifact_verify.v0");
});

test("HTTP admin can seed public replay verification artifacts", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());
  const replayArtifact = JSON.parse(publicReplayArtifactJson("rv-http"));

  const seeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/replay-verify",
    { replayArtifact },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(seeded.status, 200);
  assert.equal(seeded.body.chunks, 1);
  assert.equal(seeded.body.validationPolicy.requiredTransport, "webrtc");
  assert.equal(seeded.body.validationPolicy.requiredPeerSubreceipt, true);

  const worker = await register(srv.port, capability, "secret");
  const n = await next(srv.port, worker);
  assert.equal(n.task.kind, "m3t4.replay_verify.v1");
});

test("HTTP admin can seed public preset seed sweeps", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const seeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/seed-sweep",
    {
      stageId: "boardroom",
      brainA: "unicorn",
      brainB: "disruptor",
      seedStart: 1,
      seedEndExclusive: 9,
      seedChunkSize: 4,
    },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(seeded.status, 200);
  assert.equal(seeded.body.chunks, 2);
  assert.equal(seeded.body.validationPolicy.requiredTransport, "webrtc");
  assert.equal(seeded.body.validationPolicy.requiredPeerSubreceipt, true);

  const worker = await register(srv.port, capability, "secret");
  const n = await next(srv.port, worker);
  assert.equal(n.task.kind, "m3t4.seed_sweep.v0");
});

test("HTTP admin can seed WebGPU tensor tiles", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const seeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/tensor-tile",
    { seed: 3, rows: 4, cols: 4, depth: 8, minExecutions: 1, minAgreeing: 1 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(seeded.status, 200);
  assert.equal(seeded.body.chunks, 1);
  assert.equal(seeded.body.validationPolicy.requiredTransport, "webrtc");
  assert.equal(seeded.body.validationPolicy.requiredPeerSubreceipt, true);

  const worker = await register(srv.port, webgpuCapability, "secret");
  const witness = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/device-witness-webgpu",
    { seed: 5, count: 16, minExecutions: 1, minAgreeing: 1 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(witness.status, 200);
  const first = await next(srv.port, worker);
  assert.equal(first.task.kind, "device_witness.webgpu.v0");
});

test("HTTP admin can seed image tile infer and asset tile audit tasks from sample presets", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const imageSeeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/image-tile-infer",
    {
      presetId: IMAGE_TILE_SAMPLE_PRESETS[0].id,
      topK: 3,
      minExecutions: 1,
      minAgreeing: 1,
    },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(imageSeeded.status, 200);
  assert.equal(imageSeeded.body.chunks, 1);
  assert.equal(imageSeeded.body.presetId, IMAGE_TILE_SAMPLE_PRESETS[0].id);

  const assetSeeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/asset-tile-audit",
    {
      presetId: IMAGE_TILE_SAMPLE_PRESETS[1].id,
      minExecutions: 1,
      minAgreeing: 1,
    },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(assetSeeded.status, 200);
  assert.equal(assetSeeded.body.chunks, 1);
  assert.equal(assetSeeded.body.presetId, IMAGE_TILE_SAMPLE_PRESETS[1].id);
});

test("HTTP admin can seed microscopy tile scores and exploit searches", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const microscopySeeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/microscopy-tile-score",
    {
      presetId: MICROSCOPY_TILE_SAMPLE_PRESETS[0].id,
      minExecutions: 1,
      minAgreeing: 1,
    },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(microscopySeeded.status, 200);
  assert.equal(microscopySeeded.body.chunks, 1);
  assert.equal(microscopySeeded.body.presetId, MICROSCOPY_TILE_SAMPLE_PRESETS[0].id);

  const exploitSeeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/exploit-search",
    {
      stageId: "boardroom",
      brainA: "unicorn",
      brainB: "disruptor",
      seedStart: 1,
      seedEndExclusive: 5,
      maxTicks: 3600,
      minExecutions: 1,
      minAgreeing: 1,
    },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(exploitSeeded.status, 200);
  assert.equal(exploitSeeded.body.chunks, 1);
});

test("HTTP admin can seed contact map tiles", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const seeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/contact-map-tile",
    {
      rowResidues: "MKTAYIAKQRQISFVK",
      colResidues: "SHFSRQDILDLIPTSS",
      rowStart: 0,
      colStart: 24,
      minSeparation: 8,
      minExecutions: 1,
      minAgreeing: 1,
    },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(seeded.status, 200);
  assert.equal(seeded.body.chunks, 1);

  const worker = await register(srv.port, webgpuCapability, "secret");
  const witness = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/device-witness-webgpu",
    { seed: 5, count: 16, minExecutions: 1, minAgreeing: 1 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(witness.status, 200);
  const first = await next(srv.port, worker);
  assert.equal(first.task.kind, "device_witness.webgpu.v0");
});

test("HTTP admin can seed contact map tiles from a public preset id", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const seeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/contact-map-tile",
    {
      presetId: "human-myoglobin-core-helices",
      minExecutions: 1,
      minAgreeing: 1,
    },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(seeded.status, 200);
  assert.equal(seeded.body.chunks, 1);
  assert.equal(seeded.body.presetId, "human-myoglobin-core-helices");
});

test("HTTP admin can cron-seed science preset cycles", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const seeded = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/science-cycle",
    {
      genomePresetIds: ["synthetic-balanced-tetramer", "synthetic-at-rich"],
      contactPresetIds: ["human-myoglobin-core-helices"],
      minExecutions: 1,
      minAgreeing: 1,
    },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(seeded.status, 200);
  assert.deepEqual(
    seeded.body.seeded.map((entry: any) => `${entry.workload}:${entry.presetId}`),
    [
      "science.genome_kmer.v0:synthetic-balanced-tetramer",
      "science.genome_kmer.v0:synthetic-at-rich",
      "science.contact_map_tile.v0:human-myoglobin-core-helices",
    ],
  );
  assert.equal(store.summary().tasks, 3);
});

test("HTTP admin can seed Device Witness receipt workloads", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const webgpu = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/device-witness-webgpu",
    { seed: 11, count: 32 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(webgpu.status, 200);
  assert.equal(webgpu.body.chunks, 1);

  const render = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/device-witness-render",
    {},
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(render.status, 200);
  assert.equal(render.body.chunks, 1);

  const webrtc = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/device-witness-webrtc",
    { timeoutMs: 500 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(webrtc.status, 200);
  assert.equal(webrtc.body.chunks, 1);
  assert.equal(webrtc.body.validationPolicy.validationMode, "measurement");

  const derived = await req(
    srv.port,
    "POST",
    "/compute/admin/tasks/device-witness-derived-buffer",
    { seed: 13, count: 16, minExecutions: 1, minAgreeing: 1 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(derived.status, 200);
  assert.equal(derived.body.chunks, 1);
  assert.equal(derived.body.validationPolicy.minExecutions, 1);
  assert.equal(derived.body.validationPolicy.minAgreeing, 1);

  const worker = await register(srv.port, webgpuCapability);
  const first = await next(srv.port, worker);
  assert.equal(first.task.kind, "device_witness.webgpu.v0");
});

test("HTTP admin can toggle assignment acceptance without redeploying", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: false });
  store.seedPrimeTask({ start: 20, endExclusive: 50, chunkSize: 30 });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret", acceptAssignments: false });
  t.after(() => srv.close());

  const worker = await register(srv.port);
  const idle = await req(
    srv.port,
    "GET",
    `/compute/tasks/next?workerId=${worker.workerId}&workerSessionId=${worker.workerSessionId}`,
    undefined,
    { "x-worker-session-token": worker.workerSessionToken },
  );
  assert.equal(idle.body.reason, "assignments-disabled");

  const enabled = await req(
    srv.port,
    "POST",
    "/compute/admin/assignments",
    { acceptAssignments: true },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.acceptAssignments, true);

  const nextBody = await next(srv.port, worker);
  assert.equal(nextBody.task.kind, "prime-search.v0");

  const disabled = await req(
    srv.port,
    "POST",
    "/compute/admin/assignments",
    { acceptAssignments: false },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.acceptAssignments, false);
});

test("assignment intake can be bounded by a runtime deadline", async () => {
  let now = 1_000;
  const store = new ComputeLabStore({ now: () => now, acceptAssignments: false });
  store.seedPrimeTask({ start: 20, endExclusive: 50, chunkSize: 30 });
  const worker = store.registerWorker({ capability });

  store.setAcceptAssignments(true, 5000);
  assert.equal(store.summary().acceptAssignments, true);
  assert.equal(store.summary().assignmentIntakeClosesAt, 6_000);
  assert.ok(store.assignNext(auth(worker)));

  now = 6_001;
  assert.equal(store.summary().acceptAssignments, false);
  assert.equal(store.summary().assignmentIntakeClosesAt, null);
  assert.equal(store.assignNext(auth(worker)), null);
});

test("HTTP admin can enable assignment intake for a bounded window", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: false });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret", acceptAssignments: false });
  t.after(() => srv.close());

  const enabled = await req(
    srv.port,
    "POST",
    "/compute/admin/assignments",
    { acceptAssignments: true, durationMs: 1500 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.acceptAssignments, true);
  assert.equal(typeof enabled.body.assignmentIntakeClosesAt, "number");

  const invalid = await req(
    srv.port,
    "POST",
    "/compute/admin/assignments",
    { acceptAssignments: true, durationMs: 999 },
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(invalid.status, 400);
});

test("HTTP derived receipts log structured evidence field status", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  store.seedDeviceWitnessDerivedBufferTask({ seed: 13, count: 16, minExecutions: 1, minAgreeing: 1 });
  const events: Record<string, any>[] = [];
  const srv = await boot(store, baseConfig, { eventLog: (event) => events.push(event) });
  t.after(() => srv.close());

  const worker = await register(srv.port, webgpuCapability);
  const nextBody = await next(srv.port, worker);
  assert.equal(nextBody.task.kind, "device_witness.derived_buffer.v0");
  await accept(srv.port, worker, nextBody.assignment.assignmentId, nextBody.assignment.assignmentToken);

  const fields = referenceReceiptFields(nextBody.chunk);
  const resp = await req(srv.port, "POST", "/compute/receipts", {
    ...worker,
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...fields,
    executionMode: "cpu",
    transport: "http",
    computeMs: 5,
  });
  assert.equal(resp.status, 200);
  assert.equal(resp.body.receipt.decision, "accepted");

  const event = events.find((entry) => entry.event === "plasma-lab.derived-receipt")!;
  assert.equal(event.accepted, true);
  assert.equal(event.decision, "accepted");
  assert.equal(event.validationStatus, "accepted");
  assert.deepEqual(event.derivedFields, {
    sourceFrameHash: "matches",
    bufferRegionHash: "matches",
    producerKernelHash: "matches",
    outputHash: "matches",
    derivedOutputHash: "matches",
  });
});

test("HTTP compute routes are disabled behind the lab route flag", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, routesEnabled: false });
  t.after(() => srv.close());

  const health = await req(srv.port, "GET", "/healthz");
  assert.equal(health.status, 200);

  const computeHealth = await req(srv.port, "GET", "/compute/healthz?witness=test");
  assert.equal(computeHealth.status, 200);
  assert.equal(computeHealth.body.service, "plasma-lab");

  const resp = await req(srv.port, "GET", "/compute/status");
  assert.equal(resp.status, 404);
});

test("HTTP use case registry reports implemented advisory workloads", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const resp = await req(srv.port, "GET", "/compute/use-cases");
  assert.equal(resp.status, 200);
  assert.ok(resp.body.useCases.some((useCase: any) =>
    useCase.id === "replay-verification" &&
    useCase.workload === "m3t4.replay_verify.v1" &&
    useCase.authority === "advisory"
  ));
  assert.ok(resp.body.useCases.some((useCase: any) =>
    useCase.id === "public-artifact-verification" &&
    useCase.workload === "m3t4.public_artifact_verify.v0"
  ));
  // seed-sweeps is admin-preview in the workload policy and no longer
  // public-visible. It must not appear in the public registry.
  assert.ok(!resp.body.useCases.some((useCase: any) => useCase.id === "seed-sweeps"));
  assert.ok(resp.body.useCases.some((useCase: any) =>
    useCase.id === "contact-map-tiles" &&
    useCase.workload === "science.contact_map_tile.v0" &&
    useCase.status === "experimental"
  ));
  assert.ok(resp.body.useCases.some((useCase: any) => useCase.id === "device-witness-webgpu"));
  assert.ok(resp.body.useCases.some((useCase: any) => useCase.id === "device-witness-webrtc"));
  assert.ok(resp.body.useCases.some((useCase: any) => useCase.id === "device-witness-render-fixtures"));
});

test("HTTP device witness observations are collected but maps are admin-only", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const worker = await register(srv.port);
  const posted = await req(srv.port, "POST", "/compute/connectivity", {
    ...worker,
    transport: "http",
    status: "ok",
    mode: "quiet",
    networkTypeBucket: "4g",
    downlinkBucket: "20-99mbps",
    rttBucket: "20-50ms",
    httpRttBucket: "10-20ms",
    visibilityBucket: "visible",
    batteryBucket: "charging",
  });
  assert.equal(posted.status, 200);
  assert.equal(posted.body.ok, true);

  const publicMap = await req(srv.port, "GET", "/compute/connectivity-map");
  assert.equal(publicMap.status, 404);

  const noToken = await req(srv.port, "GET", "/compute/admin/connectivity-map");
  assert.equal(noToken.status, 403);

  const adminMap = await req(
    srv.port,
    "GET",
    "/compute/admin/connectivity-map",
    undefined,
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(adminMap.status, 200);
  assert.equal(adminMap.body.map.transport.http, 1);
  assert.equal(adminMap.body.map.httpRttBucket["10-20ms"], 1);
});

test("HTTP public stats suppress detailed aggregates until enough workers exist", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  await register(srv.port, webgpuCapability);
  const resp = await req(srv.port, "GET", "/compute/public/stats");
  const summary = await req(srv.port, "GET", "/compute/public/summary");
  assert.equal(resp.status, 200);
  assert.equal(resp.body.privacy, "suppressed");
  assert.equal(resp.body.totalWorkers, 1);
  assert.equal(resp.body.scoreVersion, "compute-score-v1");
  assert.equal(typeof resp.body.computeScore, "number");
  assert.equal(resp.body.webgpuSupportedPct, null);
  assert.equal(summary.status, 200);
  assert.equal(summary.body.stats.scoreVersion, "compute-score-v1");
  assert.equal(summary.body.status.acceptAssignments, true);
  assert.ok(summary.body.useCases.some((useCase: any) => useCase.workload === "science.contact_map_tile.v0"));
});

test("HTTP worker receipts endpoint returns only the authenticated worker's receipts", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  store.seedPrimeTask({ start: 200, endExclusive: 220, chunkSize: 20 });
  const w1 = store.registerWorker({ capability });
  const w2 = store.registerWorker({ capability });
  const a1 = store.assignNext(auth(w1))!;
  store.acceptAssignment({ ...auth(w1), assignmentId: a1.assignment.assignmentId, assignmentToken: a1.assignment.assignmentToken });
  store.submitReceipt({
    ...auth(w1),
    assignmentId: a1.assignment.assignmentId,
    assignmentToken: a1.assignment.assignmentToken,
    taskId: a1.task.taskId,
    chunkId: a1.chunk.chunkId,
    ...referencePrimeReceiptFields(a1.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 4,
  });
  const a2 = store.assignNext(auth(w2))!;
  store.acceptAssignment({ ...auth(w2), assignmentId: a2.assignment.assignmentId, assignmentToken: a2.assignment.assignmentToken });
  store.submitReceipt({
    ...auth(w2),
    assignmentId: a2.assignment.assignmentId,
    assignmentToken: a2.assignment.assignmentToken,
    taskId: a2.task.taskId,
    chunkId: a2.chunk.chunkId,
    ...referencePrimeReceiptFields(a2.chunk),
    executionMode: "cpu",
    transport: "http",
    computeMs: 4,
  });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const creds = auth(w1);
  const resp = await req(srv.port, "GET",
    `/compute/workers/receipts?workerId=${encodeURIComponent(creds.workerId)}&workerSessionId=${encodeURIComponent(creds.workerSessionId)}&limit=10`,
    undefined,
    { "x-worker-session-token": creds.workerSessionToken },
  );
  assert.equal(resp.status, 200);
  assert.equal(resp.body.scope, "session");
  assert.equal(resp.body.clientId, null);
  assert.equal(resp.body.accountUid, null);
  assert.ok(Array.isArray(resp.body.receipts));
  assert.ok(resp.body.receipts.length >= 1);
  for (const r of resp.body.receipts) {
    assert.equal(r.decision === "accepted" || r.decision === "pending" || r.decision === "rejected", true);
    assert.ok(r.kernelId);
    assert.ok(r.taskKind);
    assert.ok(r.outputHash);
  }

  const wrongToken = await req(srv.port, "GET",
    `/compute/workers/receipts?workerId=${encodeURIComponent(creds.workerId)}&workerSessionId=${encodeURIComponent(creds.workerSessionId)}`,
    undefined,
    { "x-worker-session-token": "bogus" },
  );
  assert.equal(wrongToken.status, 400);
});

test("receipts list merges across sessions that share a clientId", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  store.seedPrimeTask({ start: 300, endExclusive: 340, chunkSize: 40 });
  const shared = "browser-1234";
  const sessionA = store.registerWorker({ capability, clientId: shared });
  const sessionB = store.registerWorker({ capability, clientId: shared });
  const sessionOther = store.registerWorker({ capability, clientId: "browser-other" });
  const submit = (reg: ReturnType<ComputeLabStore["registerWorker"]>) => {
    const next = store.assignNext(auth(reg));
    if (!next) return;
    store.acceptAssignment({
      ...auth(reg),
      assignmentId: next.assignment.assignmentId,
      assignmentToken: next.assignment.assignmentToken,
    });
    store.submitReceipt({
      ...auth(reg),
      assignmentId: next.assignment.assignmentId,
      assignmentToken: next.assignment.assignmentToken,
      taskId: next.task.taskId,
      chunkId: next.chunk.chunkId,
      ...referencePrimeReceiptFields(next.chunk),
      executionMode: "cpu",
      transport: "http",
      computeMs: 2,
    });
  };
  submit(sessionA);
  submit(sessionB);
  submit(sessionOther);
  const view = store.listReceiptsForIdentity({ ...auth(sessionA), limit: 10 });
  assert.equal(view.scope, "browser");
  assert.equal(view.clientId, shared);
  assert.ok(view.receipts.every((r) => r.kernelId === "prime-search.v0"));
  assert.ok(view.receipts.length >= 2, "expected both shared-clientId receipts");
  for (const receipt of view.receipts) {
    const matches = receipt.taskKind === "prime-search.v0";
    assert.equal(matches, true);
  }
});

test("HTTP public contact map aggregate exposes accepted receipts", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const worker = store.registerWorker({ capability: webgpuCapability });
  acceptWebGpuWitness(store, worker);
  const task = store.seedContactMapTileTask({
    rowResidues: "MKTAYIAKQRQISFVK",
    colResidues: "SHFSRQDILDLIPTSS",
    rowStart: 0,
    colStart: 24,
    minSeparation: 8,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const nextBody = store.assignNext(auth(worker))!;
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
  });
  const expectedOutputHash = runContactMapTileReference({
    rowResidues: "MKTAYIAKQRQISFVK",
    colResidues: "SHFSRQDILDLIPTSS",
    rowStart: 0,
    colStart: 24,
    minSeparation: 8,
  }).outputHash;
  store.submitReceipt({
    ...auth(worker),
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...referenceReceiptFields(nextBody.chunk),
    outputHash: expectedOutputHash,
    executionMode: "webgpu",
    transport: "http",
    computeMs: 7,
  });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const resp = await req(srv.port, "GET", "/compute/public/contact-map/aggregate");
  assert.equal(resp.status, 200);
  assert.equal(resp.body.kernelId, "science.contact_map_tile.v0");
  assert.equal(resp.body.totalTasks, 1);
  assert.equal(resp.body.totalAcceptedReceipts, 1);
  assert.equal(resp.body.tiles.length, 1);
  assert.equal(resp.body.tiles[0].taskId, task.taskId);
  assert.equal(resp.body.tiles[0].rowStart, 0);
  assert.equal(resp.body.tiles[0].colStart, 24);
  assert.equal(resp.body.tiles[0].receipts.length, 1);
  assert.equal(resp.body.tiles[0].receipts[0].transport, "http");
});

test("HTTP public replay badge route exposes verified artifact summaries only", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const payload = {
    matchId: "route-badge-1",
    tuple: { matchId: "route-badge-1", expectedLogHash: "abc123", simConstantsHash: "rules-route" },
    integrity: { stageHash: "stage-route" },
  };
  const artifactJson = canonicalJson(payload);
  store.seedPublicArtifactVerifyTask({
    matchId: "route-badge-1",
    artifactHash: "artifact-fnv",
    artifactSha256: sha256(artifactJson).value,
    artifactJson,
  });
  const w1 = store.registerWorker({ capability });
  const w2 = store.registerWorker({ capability });
  const a1 = store.assignNext(auth(w1))!;
  const a2 = store.assignNext(auth(w2))!;
  store.acceptAssignment({ ...auth(w1), assignmentId: a1.assignment.assignmentId, assignmentToken: a1.assignment.assignmentToken });
  store.acceptAssignment({ ...auth(w2), assignmentId: a2.assignment.assignmentId, assignmentToken: a2.assignment.assignmentToken });
  for (const [worker, nextBody] of [[w1, a1], [w2, a2]] as const) {
    store.submitReceipt({
      ...auth(worker),
      assignmentId: nextBody.assignment.assignmentId,
      assignmentToken: nextBody.assignment.assignmentToken,
      taskId: nextBody.task.taskId,
      chunkId: nextBody.chunk.chunkId,
      ...referenceReceiptFields(nextBody.chunk),
      executionMode: "cpu",
      transport: "http",
      computeMs: 1,
    });
  }
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const resp = await req(srv.port, "GET", "/compute/public/replay-badges/route-badge-1");
  assert.equal(resp.status, 200);
  assert.equal(resp.body.status, "verified");
  assert.equal(resp.body.rulesHash, "rules-route");

  const missing = await req(srv.port, "GET", "/compute/public/replay-badges/missing");
  assert.equal(missing.status, 200);
  assert.equal(missing.body.status, "pending");
});

test("WebRTC signaling routes are disabled behind the signaling flag", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const srv = await boot(store, baseConfig);
  t.after(() => srv.close());

  const resp = await req(srv.port, "POST", "/compute/webrtc/sessions", {});
  assert.equal(resp.status, 404);
});

test("WebRTC signaling stores opaque offer answer and candidate payloads", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true, webrtcSessionTtlMs: 60_000 });
  const srv = await boot(store, { ...baseConfig, webrtcSignalingEnabled: true, webrtcDataEnabled: true });
  t.after(() => srv.close());

  const session = await req(srv.port, "POST", "/compute/webrtc/sessions", {});
  assert.equal(session.status, 200);
  assert.equal(session.body.dataEnabled, true);
  assert.ok(session.body.channels.includes("plasma-data"));

  const token = session.body.sessionToken;
  const headers = { "x-webrtc-session-token": token };
  const offer = await req(srv.port, "POST", `/compute/webrtc/sessions/${session.body.sessionId}/offer`, {
    offer: { type: "offer", sdp: "opaque-offer" },
  }, headers);
  assert.equal(offer.status, 200);
  assert.equal(offer.body.offer.sdp, "opaque-offer");

  const answer = await req(srv.port, "POST", `/compute/webrtc/sessions/${session.body.sessionId}/answer`, {
    answer: { type: "answer", sdp: "opaque-answer" },
  }, headers);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.answer.sdp, "opaque-answer");

  const candidates = await req(srv.port, "POST", `/compute/webrtc/sessions/${session.body.sessionId}/candidates`, {
    peerId: "peer-a",
    candidates: [{ candidate: "candidate-a" }, { candidate: "candidate-b" }],
  }, headers);
  assert.equal(candidates.status, 200);
  assert.equal(candidates.body.candidates.length, 2);

  const fetched = await req(
    srv.port,
    "GET",
    `/compute/webrtc/sessions/${session.body.sessionId}/candidates`,
    undefined,
    headers,
  );
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.candidates[0].payload.candidate, "candidate-a");

  const bad = await req(srv.port, "GET", `/compute/webrtc/sessions/${session.body.sessionId}/candidates`, undefined, {
    "x-webrtc-session-token": "wrong",
  });
  assert.equal(bad.status, 400);
});

test("WebRTC pairing joins two workers and exchanges offer answer candidates", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true, webrtcSessionTtlMs: 60_000 });
  const srv = await boot(store, {
    ...baseConfig,
    webrtcSignalingEnabled: true,
    webrtcDataEnabled: true,
    stunUrls: ["stun:stun.example.test:19302"],
    adminToken: "secret",
  });
  t.after(() => srv.close());
  const w1 = await register(srv.port, webgpuCapability);
  const w2 = await register(srv.port, webgpuCapability);

  const p1 = await req(srv.port, "POST", "/compute/webrtc/pairs/join", w1);
  assert.equal(p1.status, 200);
  assert.equal(p1.body.role, "offerer");
  assert.equal(p1.body.status, "waiting");
  assert.equal(p1.body.iceServers[0].urls[0], "stun:stun.example.test:19302");

  const p1Retry = await req(srv.port, "POST", "/compute/webrtc/pairs/join", w1);
  assert.equal(p1Retry.status, 200);
  assert.equal(p1Retry.body.role, "offerer");
  assert.equal(p1Retry.body.status, "waiting");
  assert.equal(p1Retry.body.pairId, p1.body.pairId);
  assert.equal(p1Retry.body.pairToken, p1.body.pairToken);

  const p2 = await req(srv.port, "POST", "/compute/webrtc/pairs/join", w2);
  assert.equal(p2.status, 200);
  assert.equal(p2.body.role, "answerer");
  assert.equal(p2.body.status, "matched");
  assert.equal(p2.body.pairId, p1.body.pairId);

  const p2Retry = await req(srv.port, "POST", "/compute/webrtc/pairs/join", w2);
  assert.equal(p2Retry.status, 200);
  assert.equal(p2Retry.body.role, "answerer");
  assert.equal(p2Retry.body.status, "matched");
  assert.equal(p2Retry.body.pairId, p1.body.pairId);
  assert.equal(p2Retry.body.pairToken, p1.body.pairToken);

  const headers = { "x-webrtc-pair-token": p1.body.pairToken };
  const offer = await req(srv.port, "POST", `/compute/webrtc/pairs/${p1.body.pairId}/offer`, {
    offer: { type: "offer", sdp: "opaque-offer" },
  }, headers);
  assert.equal(offer.status, 200);
  assert.equal(offer.body.offer.sdp, "opaque-offer");

  const answer = await req(srv.port, "POST", `/compute/webrtc/pairs/${p1.body.pairId}/answer`, {
    answer: { type: "answer", sdp: "opaque-answer" },
  }, headers);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.answer.sdp, "opaque-answer");

  const candidates = await req(srv.port, "POST", `/compute/webrtc/pairs/${p1.body.pairId}/candidates`, {
    peerId: w1.workerId,
    candidates: [{ candidate: "candidate-a" }],
  }, headers);
  assert.equal(candidates.status, 200);
  assert.equal(candidates.body.candidates[0].payload.candidate, "candidate-a");

  const fetched = await req(srv.port, "GET", `/compute/webrtc/pairs/${p1.body.pairId}`, undefined, headers);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.candidates.length, 1);

  const dashboard = await req(srv.port, "GET", "/compute/admin/dashboard", undefined, { "x-plasma-admin-token": "secret" });
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.body.webRtcPairList.length, 1);
  assert.equal(dashboard.body.webRtcPairList[0].pairId, p1.body.pairId);
  assert.equal(dashboard.body.webRtcPairList[0].status, "matched");
  assert.equal(dashboard.body.webRtcPairList[0].hasOffer, true);
  assert.equal(dashboard.body.webRtcPairList[0].hasAnswer, true);
  assert.equal(dashboard.body.webRtcPairList[0].candidateCount, 1);
  assert.equal("pairToken" in dashboard.body.webRtcPairList[0], false);
  assert.equal("token" in dashboard.body.webRtcPairList[0], false);
  assert.equal("offer" in dashboard.body.webRtcPairList[0], false);
  assert.equal("answer" in dashboard.body.webRtcPairList[0], false);
});

test("HTTP task assignment is disabled behind the assignment kill switch", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: false });
  store.seedPrimeTask({ start: 20, endExclusive: 50, chunkSize: 30 });
  const srv = await boot(store, { ...baseConfig, acceptAssignments: false });
  t.after(() => srv.close());

  const worker = await register(srv.port);
  const resp = await req(
    srv.port,
    "GET",
    `/compute/tasks/next?workerId=${worker.workerId}&workerSessionId=${worker.workerSessionId}`,
    undefined,
    { "x-worker-session-token": worker.workerSessionToken },
  );
  assert.equal(resp.status, 200);
  assert.equal(resp.body.idle, true);
  assert.equal(resp.body.reason, "assignments-disabled");
  assert.equal(resp.body.retryAfterMs, 60_000);
});

test("HTTP public reads use cached persistent refreshes", async (t) => {
  class CountingStore extends ComputeLabStore {
    refreshCalls = 0;
    async refresh(): Promise<void> {
      this.refreshCalls++;
    }
  }
  const store = new CountingStore({ acceptAssignments: false });
  const srv = await boot(store, { ...baseConfig, acceptAssignments: false });
  t.after(() => srv.close());

  const firstStatus = await req(srv.port, "GET", "/compute/status");
  const secondStatus = await req(srv.port, "GET", "/compute/status");
  const summary = await req(srv.port, "GET", "/compute/public/summary");
  const useCases = await req(srv.port, "GET", "/compute/use-cases");
  assert.equal(firstStatus.status, 200);
  assert.equal(secondStatus.status, 200);
  assert.equal(summary.status, 200);
  assert.equal(useCases.status, 200);
  assert.equal(summary.body.status.acceptAssignments, false);
  assert.ok(Array.isArray(summary.body.useCases));
  assert.equal(store.refreshCalls, 1);
});

test("HTTP closed assignment polling uses cached refresh and retry hints", async (t) => {
  class CountingStore extends ComputeLabStore {
    refreshCalls = 0;
    async refresh(): Promise<void> {
      this.refreshCalls++;
    }
  }
  const store = new CountingStore({ acceptAssignments: false });
  store.seedPrimeTask({ start: 20, endExclusive: 50, chunkSize: 30 });
  const srv = await boot(store, { ...baseConfig, acceptAssignments: false });
  t.after(() => srv.close());

  const worker = await register(srv.port);
  const path = `/compute/tasks/next?workerId=${worker.workerId}&workerSessionId=${worker.workerSessionId}`;
  const headers = { "x-worker-session-token": worker.workerSessionToken };
  const first = await req(srv.port, "GET", path, undefined, headers);
  const second = await req(srv.port, "GET", path, undefined, headers);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.body.idle, true);
  assert.equal(first.body.reason, "assignments-disabled");
  assert.equal(first.body.retryAfterMs, 60_000);
  assert.equal(store.refreshCalls, 2);
});

test("HTTP worker flow issues assignment-bound receipts", async (t) => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const task = store.seedPrimeTask({ start: 20, endExclusive: 50, chunkSize: 30 });
  const srv = await boot(store, { ...baseConfig, adminToken: "secret" });
  t.after(() => srv.close());

  const w1 = await register(srv.port);
  const w2 = await register(srv.port);
  const n1 = await next(srv.port, w1);
  const n2 = await next(srv.port, w2);
  assert.equal(n1.chunk.chunkId, task.chunks[0].chunkId);
  assert.equal(n2.chunk.chunkId, task.chunks[0].chunkId);

  await accept(srv.port, w1, n1.assignment.assignmentId, n1.assignment.assignmentToken);
  await accept(srv.port, w2, n2.assignment.assignmentId, n2.assignment.assignmentToken);

  const r1 = await receipt(srv.port, w1, n1);
  assert.equal(r1.receipt.decision, "pending");
  const r2 = await receipt(srv.port, w2, n2);
  assert.equal(r2.receipt.decision, "accepted");
  assert.equal(r2.validation.status, "accepted");

  const publicReceipt = await req(srv.port, "GET", `/compute/receipts/${r2.receipt.receiptId}`);
  assert.equal(publicReceipt.status, 404);
  const adminReceipt = await req(
    srv.port,
    "GET",
    `/compute/admin/receipts/${r2.receipt.receiptId}`,
    undefined,
    { "x-plasma-admin-token": "secret" },
  );
  assert.equal(adminReceipt.status, 200);
  assert.equal(adminReceipt.body.receiptId, r2.receipt.receiptId);
});

test("targeted witness tasks only assign to the requested smoke workers", () => {
  const store = new ComputeLabStore({ acceptAssignments: true });
  const w1 = store.registerWorker({ capability: webgpuCapability });
  const w2 = store.registerWorker({ capability: webgpuCapability });
  const stray = store.registerWorker({ capability: webgpuCapability });
  const task = store.seedDeviceWitnessWebGpuTask({
    seed: 7,
    count: 16,
    minExecutions: 2,
    minAgreeing: 2,
    targetWorkerIds: [w1.worker.workerId, w2.worker.workerId],
  });

  const a1 = store.assignNext(auth(w1));
  const a2 = store.assignNext(auth(w2));
  const a3 = store.assignNext(auth(stray));

  assert.ok(a1);
  assert.ok(a2);
  assert.equal(a1.task.taskId, task.taskId);
  assert.equal(a2.task.taskId, task.taskId);
  assert.equal(a3, null);
});

function publicReplayArtifactJson(matchId: string, options: { includePrivateConfig?: boolean } = {}): string {
  const stage = STAGES.boardroom;
  const brainA = STRATEGIES.unicorn;
  const brainB = STRATEGIES.disruptor;
  const result = simulate({
    stage,
    brainA,
    brainB,
    seed: 1234,
    maxTicks: 180,
  });
  const artifact = createReplayArtifactV1({
    matchId,
    mode: "test",
    stage,
    seed: 1234,
    chars: DEFAULT_CHARS,
    players: [
      {
        kind: "brain",
        tier: "system",
        label: "unicorn",
        ...(options.includePrivateConfig ? { config: brainA } : {}),
      },
      {
        kind: "brain",
        tier: "system",
        label: "disruptor",
        ...(options.includePrivateConfig ? { config: brainB } : {}),
      },
    ],
    actionLog: result.frameLog,
    result,
    createdAt: "2026-04-22T00:00:00.000Z",
  });
  return stableReplayJson(artifact);
}

function clock(): () => number {
  let now = 1_000_000;
  return () => now++;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function mergeSnapshotPatch(
  saved: Partial<ComputeLabSnapshot>,
  patch: Partial<ComputeLabSnapshot>,
): Partial<ComputeLabSnapshot> {
  const next = clone(saved);
  if (patch.control) next.control = clone(patch.control);
  mergeById(next, patch, "tasks", "taskId");
  mergeById(next, patch, "workers", "workerId");
  mergeById(next, patch, "sessions", "workerSessionId");
  mergeById(next, patch, "assignments", "assignmentId");
  mergeById(next, patch, "receipts", "receiptId");
  mergeById(next, patch, "validations", "validationId");
  mergeById(next, patch, "reputation", "workerId");
  mergeById(next, patch, "webrtcSessions", "sessionId");
  mergeById(next, patch, "webrtcPairs", "pairId");
  mergeById(next, patch, "peerSubassignments", "peerAssignmentId");
  mergeById(next, patch, "capabilityObservations", "observationId");
  mergeById(next, patch, "connectivityObservations", "observationId");
  mergeById(next, patch, "receiptLogEntries", "entryId");
  mergeById(next, patch, "receiptLogSegments", "segmentId");
  mergeById(next, patch, "publicTiles", "sha256");
  mergeById(next, patch, "bundles", "bundleId");
  mergeById(next, patch, "witnessAttestations", "attestationId");
  return next;
}

function mergeById(
  target: Record<string, any>,
  patch: Record<string, any>,
  collection: string,
  idKey: string,
): void {
  if (!Array.isArray(patch[collection])) return;
  const byId = new Map((target[collection] ?? []).map((entry: any) => [entry[idKey], entry]));
  for (const entry of patch[collection]) byId.set(entry[idKey], clone(entry));
  target[collection] = Array.from(byId.values());
}

function auth(reg: ReturnType<ComputeLabStore["registerWorker"]>) {
  return {
    workerId: reg.worker.workerId,
    workerSessionId: reg.session.workerSessionId,
    workerSessionToken: reg.session.token,
  };
}

function acceptWebGpuWitness(
  store: ComputeLabStore,
  worker: ReturnType<ComputeLabStore["registerWorker"]>,
  privateKey?: KeyObject,
) {
  const witnessTask = store.seedDeviceWitnessWebGpuTask({
    seed: 7,
    count: 16,
    minExecutions: 1,
    minAgreeing: 1,
  });
  const witness = store.assignNext(auth(worker));
  assert.ok(witness);
  assert.equal(witness.task.taskId, witnessTask.taskId);
  store.acceptAssignment({
    ...auth(worker),
    assignmentId: witness.assignment.assignmentId,
    assignmentToken: witness.assignment.assignmentToken,
  });
  const receiptFields = {
    ...auth(worker),
    assignmentId: witness.assignment.assignmentId,
    assignmentToken: witness.assignment.assignmentToken,
    taskId: witness.task.taskId,
    chunkId: witness.chunk.chunkId,
    ...referenceReceiptFields(witness.chunk),
    executionMode: "webgpu" as const,
    transport: "http" as const,
    computeMs: 4,
  };
  const result = store.submitReceipt(privateKey
    ? { ...receiptFields, ...signedReceiptFields(receiptFields, privateKey) }
    : receiptFields);
  assert.equal(result.receipt.decision, "accepted");
}

function signingKeyPair(): { publicJwk: JsonWebKey; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const exported = publicKey.export({ format: "jwk" }) as JsonWebKey;
  return {
    publicJwk: {
      kty: exported.kty,
      crv: exported.crv,
      x: exported.x,
      y: exported.y,
    },
    privateKey,
  };
}

function signedReceiptFields(
  receiptFields: Parameters<typeof computeReceiptHash>[0],
  privateKey: KeyObject,
): { receiptHash: ReturnType<typeof computeReceiptHash>; signature: string } {
  const receiptHash = computeReceiptHash(receiptFields);
  return {
    receiptHash,
    signature: signData(
      "sha256",
      Buffer.from(receiptHash.value, "utf8"),
      { key: privateKey, dsaEncoding: "ieee-p1363" },
    ).toString("base64url"),
  };
}

function browserStableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(browserStableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${browserStableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function signedPeerSubreceipt(input: {
  peerAssignmentId?: string;
  pairId: string;
  requestId: string;
  requester: ReturnType<ComputeLabStore["registerWorker"]>;
  peer: ReturnType<ComputeLabStore["registerWorker"]>;
  assignmentId: string;
  taskId: string;
  chunkId: string;
  kernelId: string;
  kernelHash: ReturnType<typeof hashCanonical>;
  inputHash: ReturnType<typeof hashCanonical>;
  artifactHash?: ReturnType<typeof hashCanonical>;
  outputHash: ReturnType<typeof hashCanonical>;
  executionMode: "cpu" | "webgpu";
  computeMs: number;
  clientVersion?: string;
}, privateKey: KeyObject) {
  const payload = {
    peerReceiptVersion: 1,
    protocol: "plasma-peer-result.v1" as const,
    peerAssignmentId: input.peerAssignmentId,
    pairId: input.pairId,
    requestId: input.requestId,
    requesterWorkerId: input.requester.worker.workerId,
    requesterSessionId: input.requester.session.workerSessionId,
    workerId: input.peer.worker.workerId,
    workerSessionId: input.peer.session.workerSessionId,
    assignmentId: input.assignmentId,
    taskId: input.taskId,
    chunkId: input.chunkId,
    kernelId: input.kernelId,
    kernelHash: input.kernelHash,
    inputHash: input.inputHash,
    artifactHash: input.artifactHash,
    outputHash: input.outputHash,
    executionMode: input.executionMode,
    computeMs: input.computeMs,
    clientVersion: input.clientVersion,
  };
  const peerReceiptHash = hashCanonical(payload);
  return {
    protocol: payload.protocol,
    peerAssignmentId: payload.peerAssignmentId,
    pairId: payload.pairId,
    requestId: payload.requestId,
    requesterWorkerId: payload.requesterWorkerId,
    requesterSessionId: payload.requesterSessionId,
    workerId: payload.workerId,
    workerSessionId: payload.workerSessionId,
    assignmentId: payload.assignmentId,
    taskId: payload.taskId,
    chunkId: payload.chunkId,
    kernelId: payload.kernelId,
    kernelHash: payload.kernelHash,
    inputHash: payload.inputHash,
    artifactHash: payload.artifactHash,
    outputHash: payload.outputHash,
    executionMode: payload.executionMode,
    computeMs: payload.computeMs,
    clientVersion: payload.clientVersion,
    peerReceiptHash,
    signature: signData(
      "sha256",
      Buffer.from(peerReceiptHash.value, "utf8"),
      { key: privateKey, dsaEncoding: "ieee-p1363" },
    ).toString("base64url"),
    signaturePublicKeyHash: input.peer.session.signingPublicKeyHash,
  };
}

async function boot(
  store: ComputeLabStore,
  config: PlasmaLabConfig,
  options: { eventLog?: (event: Record<string, unknown>) => void } = {},
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (await handleComputeLabRequest(request, response, url, { store, config, ...options })) return;
    json(response, 404, { error: "not found" });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        port: typeof addr === "object" && addr ? addr.port : 0,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

async function req(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request({
      host: "127.0.0.1",
      port,
      method,
      path,
      headers: {
        "content-type": "application/json",
        ...(payload ? { "content-length": Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (response) => {
      let raw = "";
      response.on("data", (chunk) => { raw += chunk; });
      response.on("end", () => {
        try {
          resolve({ status: response.statusCode ?? 0, body: raw ? JSON.parse(raw) : null });
        } catch (e) {
          reject(e);
        }
      });
    });
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

async function register(port: number, workerCapability: WorkerCapability = capability, adminToken = "test") {
  const resp = await req(
    port,
    "POST",
    "/compute/workers/register",
    { label: "plasma-lab-reference:test", capability: workerCapability },
    { "x-plasma-admin-token": adminToken },
  );
  assert.equal(resp.status, 200);
  return resp.body as {
    workerId: string;
    workerSessionId: string;
    workerSessionToken: string;
  };
}

async function next(port: number, worker: { workerId: string; workerSessionId: string; workerSessionToken: string }) {
  const resp = await req(
    port,
    "GET",
    `/compute/tasks/next?workerId=${worker.workerId}&workerSessionId=${worker.workerSessionId}`,
    undefined,
    { "x-worker-session-token": worker.workerSessionToken },
  );
  assert.equal(resp.status, 200);
  assert.equal(resp.body.idle, undefined);
  return resp.body;
}

async function accept(
  port: number,
  worker: { workerId: string; workerSessionId: string; workerSessionToken: string },
  assignmentId: string,
  assignmentToken: string,
) {
  const resp = await req(port, "POST", "/compute/assignments/accept", {
    ...worker,
    assignmentId,
    assignmentToken,
  });
  assert.equal(resp.status, 200);
  assert.equal(resp.body.ok, true);
}

async function receipt(
  port: number,
  worker: { workerId: string; workerSessionId: string; workerSessionToken: string },
  nextBody: any,
) {
  const fields = referencePrimeReceiptFields(nextBody.chunk);
  const resp = await req(port, "POST", "/compute/receipts", {
    ...worker,
    assignmentId: nextBody.assignment.assignmentId,
    assignmentToken: nextBody.assignment.assignmentToken,
    taskId: nextBody.task.taskId,
    chunkId: nextBody.chunk.chunkId,
    ...fields,
    executionMode: "cpu",
    transport: "http",
    governorMode: "quiet",
    computeMs: 5,
  });
  assert.equal(resp.status, 200);
  return resp.body;
}

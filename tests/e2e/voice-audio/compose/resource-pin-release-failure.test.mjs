// VOICE-E2E-COMPOSE-001-DEV-6: offline runLifecycle regressions proving that a
// releaseResource failure during pin-drift cleanup never overwrites the primary
// ResourcePinDriftError verdict and remains independently traceable.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  fixtureSha256,
  LIVE,
} from "../evidence/format.mjs";
import { createManualScheduler, runLifecycle } from "./lifecycle.mjs";
import {
  createPinnedResourceStage,
  RESOURCE_PIN_FIELDS,
  ResourcePinDriftError,
} from "./resource-pins.mjs";

const candidateSha = "ab".repeat(20);
const id = (label) => digestBytes(`resource-pins-fixture:${label}`);
const modules = Buffer.from(
  "synthetic PBX module manifest for resource-pins tests",
);

function validScope() {
  return {
    candidateSha,
    candidateIdHash: id("candidate"),
    apiImageDigest: `sha256:${id("api")}`,
    workerImageDigest: `sha256:${id("worker")}`,
    pbxPackageDigest: `sha256:${id("pbx")}`,
    pbxModuleManifest: artifactRef(digestBytes(modules)),
    schemaVersion: "1",
    migrationSha256: id("migration"),
    fixtureSha256,
    dataSha256: id("data"),
    configSha256: id("config"),
    corpusSha256: id("corpus"),
    promptSha256: id("prompt"),
    toolSchemaSha256: id("tools"),
    environment: "isolated_hosted",
    runNamespaceHash: id("namespace"),
    evidenceClass: LIVE,
    provider: "gemini_live",
    model: "gemini-live-2.5-flash-native-audio",
    region: "us-central1",
    protocol: "v1beta1",
    profile: LIVE,
    audioProfile: {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: 20,
    },
    costCeilingUsdMicros: 1_000_000,
  };
}

function observedFromScope(scope) {
  const observed = { runNamespaceHash: scope.runNamespaceHash };
  for (const name of RESOURCE_PIN_FIELDS) observed[name] = scope[name];
  observed.pbxModuleManifest = { ...scope.pbxModuleManifest };
  observed.audioProfile = { ...scope.audioProfile };
  return observed;
}

function plainStage(stageId, { starts, releaseCalls, releaseImpl }) {
  return {
    id: stageId,
    timeoutMs: 1000,
    acquire: async () => {
      starts.push(stageId);
      return `${stageId}-resource`;
    },
    release: async (resource, info) => {
      releaseCalls.push({ id: stageId, resource, info });
      if (releaseImpl) return releaseImpl(resource, info);
    },
  };
}

function pinnedStage({
  stageId,
  timeoutMs = 1000,
  approvedScope,
  starts,
  releaseCalls,
  observeResources,
  releaseImpl,
}) {
  return createPinnedResourceStage({
    id: stageId,
    timeoutMs,
    approvedScope,
    acquireResource: async () => {
      starts.push(stageId);
      return `${stageId}-resource`;
    },
    releaseResource: (resource, info) => {
      releaseCalls.push({ id: stageId, resource, info });
      if (releaseImpl) return releaseImpl(resource, info);
      return Promise.resolve();
    },
    observeResources,
  });
}

test("observeResources returning null with async release failure preserves no_observation drift and releaseError", async () => {
  const approved = validScope();
  const starts = [];
  const releaseCalls = [];
  const releaseErr = new Error("B release failed");

  const stageA = plainStage("A", { starts, releaseCalls });
  const stageB = pinnedStage({
    stageId: "B",
    approvedScope: approved,
    starts,
    releaseCalls,
    observeResources: async () => null,
    releaseImpl: async () => {
      throw releaseErr;
    },
  });
  const stageC = plainStage("C", { starts, releaseCalls });

  const scheduler = createManualScheduler(0);
  const result = await runLifecycle({
    runId: "pin-null-release-fail",
    scheduler,
    overallTimeoutMs: 10_000,
    stages: [stageA, stageB, stageC],
  });

  assert.equal(result.status, "failed");
  assert.equal(result.resources, null);
  assert.equal(result.dispose, null);
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "acquire_rejected");

  const error = result.firstFailure.error;
  assert.ok(error instanceof ResourcePinDriftError);
  assert.equal(error.stageId, "B");
  assert.equal(error.reason, "no_observation");
  assert.equal(error.fields, null);
  assert.equal(error.cause, undefined);
  assert.equal(error.releaseStatus, "release_failed");
  assert.equal(error.releaseError, releaseErr);
  assert.equal(error.message, "resource_pin_drift:B:no_observation");

  assert.deepEqual(
    releaseCalls.filter((call) => call.id === "B"),
    [{ id: "B", resource: "B-resource", info: { lateArrival: false } }],
  );
  assert.deepEqual(starts, ["A", "B"]);
  assert.deepEqual(
    result.stages.map((stage) => stage.status),
    ["acquired", "failed", "skipped"],
  );
  assert.equal(result.stages[2].reason, "previous_stage_failed");
  assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);
  assert.deepEqual(
    releaseCalls.filter((call) => call.id === "A"),
    [{ id: "A", resource: "A-resource", info: { lateArrival: false } }],
  );
});

test("mismatched apiImageDigest with sync release throw and earlier cleanup failure keeps all diagnostics traceable", async () => {
  const approved = validScope();
  const observed = observedFromScope(approved);
  observed.apiImageDigest = `sha256:${digestBytes("resource-pins-fixture:other-api-image")}`;
  const starts = [];
  const releaseCalls = [];
  const a2ReleaseErr = new Error("A2 release failed");
  const bReleaseErr = new Error("B release threw synchronously");

  const stageA1 = plainStage("A1", { starts, releaseCalls });
  const stageA2 = plainStage("A2", {
    starts,
    releaseCalls,
    releaseImpl: async () => {
      throw a2ReleaseErr;
    },
  });
  const stageB = pinnedStage({
    stageId: "B",
    approvedScope: approved,
    starts,
    releaseCalls,
    observeResources: async () => observed,
    releaseImpl: () => {
      throw bReleaseErr;
    },
  });
  const stageC = plainStage("C", { starts, releaseCalls });

  const scheduler = createManualScheduler(0);
  const result = await runLifecycle({
    runId: "pin-drift-sync-release-fail",
    scheduler,
    overallTimeoutMs: 10_000,
    stages: [stageA1, stageA2, stageB, stageC],
  });

  assert.equal(result.status, "failed");
  assert.equal(result.resources, null);
  assert.equal(result.dispose, null);
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "acquire_rejected");

  const error = result.firstFailure.error;
  assert.ok(error instanceof ResourcePinDriftError);
  assert.equal(error.stageId, "B");
  assert.equal(error.reason, "apiImageDigest_mismatch");
  assert.equal(error.fields.apiImageDigest.status, "mismatch");
  assert.equal(error.fields.workerImageDigest.status, "match");
  assert.equal(Object.isFrozen(error.fields), true);
  assert.equal(error.releaseStatus, "release_failed");
  assert.equal(error.releaseError, bReleaseErr);
  assert.equal(error.message, "resource_pin_drift:B:apiImageDigest_mismatch");

  assert.deepEqual(starts, ["A1", "A2", "B"]);
  assert.deepEqual(
    result.stages.map((stage) => stage.status),
    ["acquired", "acquired", "failed", "skipped"],
  );
  assert.deepEqual(releaseCalls, [
    { id: "B", resource: "B-resource", info: { lateArrival: false } },
    { id: "A2", resource: "A2-resource", info: { lateArrival: false } },
    { id: "A1", resource: "A1-resource", info: { lateArrival: false } },
  ]);
  assert.deepEqual(result.cleanup, [
    { id: "A2", status: "release_failed", error: a2ReleaseErr },
    { id: "A1", status: "released" },
  ]);
});

test("observeResources throwing and releaseResource rejecting preserve cause and releaseError separately", async () => {
  const approved = validScope();
  const starts = [];
  const releaseCalls = [];
  const observeErr = new Error("observe transport unreachable");
  const releaseErr = new Error("B release rejected");

  const stageA = plainStage("A", { starts, releaseCalls });
  const stageB = pinnedStage({
    stageId: "B",
    approvedScope: approved,
    starts,
    releaseCalls,
    observeResources: async () => {
      throw observeErr;
    },
    releaseImpl: async () => {
      throw releaseErr;
    },
  });
  const stageC = plainStage("C", { starts, releaseCalls });

  const scheduler = createManualScheduler(0);
  const result = await runLifecycle({
    runId: "pin-observe-throw-release-fail",
    scheduler,
    overallTimeoutMs: 10_000,
    stages: [stageA, stageB, stageC],
  });

  assert.equal(result.status, "failed");
  assert.equal(result.resources, null);
  assert.equal(result.dispose, null);
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "acquire_rejected");

  const error = result.firstFailure.error;
  assert.ok(error instanceof ResourcePinDriftError);
  assert.equal(error.stageId, "B");
  assert.equal(error.reason, "no_observation");
  assert.equal(error.fields, null);
  assert.equal(error.cause, observeErr);
  assert.equal(error.releaseStatus, "release_failed");
  assert.equal(error.releaseError, releaseErr);
  assert.notEqual(error.cause, error.releaseError);

  assert.deepEqual(
    releaseCalls.filter((call) => call.id === "B"),
    [{ id: "B", resource: "B-resource", info: { lateArrival: false } }],
  );
  assert.deepEqual(starts, ["A", "B"]);
  assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);
});

test("drift with successful release records releaseStatus released and null releaseError", async () => {
  const approved = validScope();
  const observed = observedFromScope(approved);
  observed.runNamespaceHash = digestBytes("resource-pins-fixture:other-run");
  const starts = [];
  const releaseCalls = [];

  const stage = pinnedStage({
    stageId: "A",
    approvedScope: approved,
    starts,
    releaseCalls,
    observeResources: async () => observed,
  });

  const scheduler = createManualScheduler(0);
  const result = await runLifecycle({
    runId: "pin-drift-release-ok",
    scheduler,
    overallTimeoutMs: 10_000,
    stages: [stage],
  });

  assert.equal(result.status, "failed");
  const error = result.firstFailure.error;
  assert.ok(error instanceof ResourcePinDriftError);
  assert.equal(error.reason, "runNamespaceHash_cross_run");
  assert.equal(error.fields.runNamespaceHash.status, "cross_run");
  assert.equal(error.releaseStatus, "released");
  assert.equal(error.releaseError, null);
  assert.deepEqual(releaseCalls, [
    { id: "A", resource: "A-resource", info: { lateArrival: false } },
  ]);
});

test("late completion after timeout with drifted observation and release failure keeps drift verdict in lateArrivals", async () => {
  const approved = validScope();
  const drifted = observedFromScope(approved);
  drifted.configSha256 = digestBytes("resource-pins-fixture:drifted-config");
  const starts = [];
  const releaseCalls = [];
  const lateReleaseErr = new Error("B late drift release failed");
  const entered = Promise.withResolvers();
  const finishObserve = Promise.withResolvers();

  const stageA = plainStage("A", { starts, releaseCalls });
  const stageB = pinnedStage({
    stageId: "B",
    timeoutMs: 100,
    approvedScope: approved,
    starts,
    releaseCalls,
    observeResources: async () => {
      entered.resolve();
      return finishObserve.promise;
    },
    releaseImpl: async () => {
      throw lateReleaseErr;
    },
  });
  const stageC = plainStage("C", { starts, releaseCalls });

  const scheduler = createManualScheduler(0);
  const pending = runLifecycle({
    runId: "pin-late-drift-release-fail",
    scheduler,
    overallTimeoutMs: 10_000,
    stages: [stageA, stageB, stageC],
  });

  await entered.promise;
  scheduler.advance(100);
  finishObserve.resolve(drifted);

  const result = await pending;
  assert.equal(result.status, "failed");
  assert.equal(result.resources, null);
  assert.equal(result.dispose, null);
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
  assert.deepEqual(
    result.stages.map((stage) => stage.status),
    ["acquired", "timed_out", "skipped"],
  );
  assert.deepEqual(starts, ["A", "B"]);
  assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);

  assert.equal(result.lateArrivals.length, 1);
  assert.equal(result.lateArrivals[0].id, "B");
  assert.equal(result.lateArrivals[0].status, "late_failed");
  const lateError = result.lateArrivals[0].error;
  assert.ok(lateError instanceof ResourcePinDriftError);
  assert.equal(lateError.stageId, "B");
  assert.equal(lateError.reason, "configSha256_mismatch");
  assert.equal(lateError.fields.configSha256.status, "mismatch");
  assert.equal(lateError.releaseStatus, "release_failed");
  assert.equal(lateError.releaseError, lateReleaseErr);

  assert.deepEqual(
    releaseCalls.filter((call) => call.id === "B"),
    [{ id: "B", resource: "B-resource", info: { lateArrival: false } }],
  );
});

test("late completion after timeout with matching pins records runLifecycle late_release_failed once", async () => {
  const approved = validScope();
  const starts = [];
  const releaseCalls = [];
  const lateReleaseErr = new Error("B late release failed");
  const entered = Promise.withResolvers();
  const finishObserve = Promise.withResolvers();

  const stageA = plainStage("A", { starts, releaseCalls });
  const stageB = pinnedStage({
    stageId: "B",
    timeoutMs: 100,
    approvedScope: approved,
    starts,
    releaseCalls,
    observeResources: async () => {
      entered.resolve();
      return finishObserve.promise;
    },
    releaseImpl: async () => {
      throw lateReleaseErr;
    },
  });
  const stageC = plainStage("C", { starts, releaseCalls });

  const scheduler = createManualScheduler(0);
  const pending = runLifecycle({
    runId: "pin-late-match-release-fail",
    scheduler,
    overallTimeoutMs: 10_000,
    stages: [stageA, stageB, stageC],
  });

  await entered.promise;
  scheduler.advance(100);
  finishObserve.resolve(observedFromScope(approved));

  const result = await pending;
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
  assert.deepEqual(starts, ["A", "B"]);
  assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);
  assert.deepEqual(result.lateArrivals, [
    {
      id: "B",
      status: "late_release_failed",
      error: lateReleaseErr,
      settledAtMs: 100,
    },
  ]);
  assert.deepEqual(
    releaseCalls.filter((call) => call.id === "B"),
    [{ id: "B", resource: "B-resource", info: { lateArrival: true } }],
  );
});

test("normal acquisition and repeated dispose preserve reverse-order idempotent release", async () => {
  const approved = validScope();
  const starts = [];
  const releaseCalls = [];
  const observeOk = async () => observedFromScope(approved);

  const stages = ["A", "B"].map((stageId) =>
    pinnedStage({
      stageId,
      approvedScope: approved,
      starts,
      releaseCalls,
      observeResources: observeOk,
    }),
  );

  const scheduler = createManualScheduler(0);
  const result = await runLifecycle({
    runId: "pin-ready-idempotent-dispose",
    scheduler,
    overallTimeoutMs: 10_000,
    stages,
  });

  assert.equal(result.status, "ready");
  assert.equal(result.firstFailure, null);
  assert.deepEqual(result.cleanup, []);
  assert.deepEqual(result.lateArrivals, []);
  assert.deepEqual(
    [...result.resources.entries()],
    [
      ["A", "A-resource"],
      ["B", "B-resource"],
    ],
  );
  assert.deepEqual(releaseCalls, []);

  const firstDispose = result.dispose();
  const secondDispose = result.dispose();
  assert.equal(secondDispose, firstDispose);
  const firstReport = await firstDispose;
  const secondReport = await result.dispose();
  assert.equal(secondReport, firstReport);
  assert.deepEqual(releaseCalls, [
    { id: "B", resource: "B-resource", info: { lateArrival: false } },
    { id: "A", resource: "A-resource", info: { lateArrival: false } },
  ]);
});

test("serialized firstFailure omits raw releaseError data on normal drift while keeping in-process dual diagnostics", async () => {
  const cases = [
    {
      label: "error-with-path",
      marker: "synthetic-release-marker-normal-error-path",
      makeError: (marker) =>
        Object.assign(new Error("fixture"), { code: "EIO", path: marker }),
    },
    {
      label: "rejected-string",
      marker: "synthetic-release-marker-normal-string",
      makeError: (marker) => marker,
    },
  ];

  for (const { label, marker, makeError } of cases) {
    const approved = validScope();
    const observed = observedFromScope(approved);
    observed.configSha256 = digestBytes(
      "resource-pins-fixture:drifted-config-normal",
    );
    const starts = [];
    const releaseCalls = [];
    const releaseErr = makeError(marker);

    const stageA = plainStage("A", { starts, releaseCalls });
    const stageB = pinnedStage({
      stageId: "B",
      approvedScope: approved,
      starts,
      releaseCalls,
      observeResources: async () => observed,
      releaseImpl: () => Promise.reject(releaseErr),
    });
    const stageC = plainStage("C", { starts, releaseCalls });

    const scheduler = createManualScheduler(0);
    const result = await runLifecycle({
      runId: `pin-normal-drift-redacted-${label}`,
      scheduler,
      overallTimeoutMs: 10_000,
      stages: [stageA, stageB, stageC],
    });

    assert.equal(result.status, "failed");
    assert.equal(result.firstFailure.stageId, "B");
    assert.equal(result.firstFailure.reason, "acquire_rejected");
    assert.deepEqual(starts, ["A", "B"]);
    assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);
    assert.deepEqual(
      releaseCalls.filter((call) => call.id === "B"),
      [{ id: "B", resource: "B-resource", info: { lateArrival: false } }],
    );

    const error = result.firstFailure.error;
    assert.ok(error instanceof ResourcePinDriftError);
    assert.equal(error.stageId, "B");
    assert.equal(error.reason, "configSha256_mismatch");
    assert.equal(error.fields.configSha256.status, "mismatch");
    assert.equal(error.releaseStatus, "release_failed");
    assert.equal(error.releaseError, releaseErr);
    assert.equal(error.message, "resource_pin_drift:B:configSha256_mismatch");
    assert.equal(
      Object.getOwnPropertyDescriptor(error, "releaseError")?.enumerable,
      false,
    );
    assert.equal(Object.keys(error).includes("releaseError"), false);

    const serialized = JSON.stringify(result.firstFailure);
    assert.equal(serialized.includes(marker), false);
    const parsed = JSON.parse(serialized);
    assert.equal(Object.hasOwn(parsed.error, "releaseError"), false);
    assert.equal(parsed.error.stageId, "B");
    assert.equal(parsed.error.reason, "configSha256_mismatch");
    assert.equal(parsed.error.fields.configSha256.status, "mismatch");
    assert.equal(parsed.error.releaseStatus, "release_failed");
  }
});

test("serialized lateArrivals omits raw releaseError data on late drift while keeping in-process dual diagnostics", async () => {
  const cases = [
    {
      label: "error-with-path",
      marker: "synthetic-release-marker-late-error-path",
      makeError: (marker) =>
        Object.assign(new Error("fixture"), { code: "EIO", path: marker }),
    },
    {
      label: "rejected-string",
      marker: "synthetic-release-marker-late-string",
      makeError: (marker) => marker,
    },
  ];

  for (const { label, marker, makeError } of cases) {
    const approved = validScope();
    const drifted = observedFromScope(approved);
    drifted.configSha256 = digestBytes(
      "resource-pins-fixture:drifted-config-late",
    );
    const starts = [];
    const releaseCalls = [];
    const releaseErr = makeError(marker);
    const entered = Promise.withResolvers();
    const finishObserve = Promise.withResolvers();

    const stageA = plainStage("A", { starts, releaseCalls });
    const stageB = pinnedStage({
      stageId: "B",
      timeoutMs: 100,
      approvedScope: approved,
      starts,
      releaseCalls,
      observeResources: async () => {
        entered.resolve();
        return finishObserve.promise;
      },
      releaseImpl: () => Promise.reject(releaseErr),
    });
    const stageC = plainStage("C", { starts, releaseCalls });

    const scheduler = createManualScheduler(0);
    const pending = runLifecycle({
      runId: `pin-late-drift-redacted-${label}`,
      scheduler,
      overallTimeoutMs: 10_000,
      stages: [stageA, stageB, stageC],
    });

    await entered.promise;
    scheduler.advance(100);
    finishObserve.resolve(drifted);

    const result = await pending;
    assert.equal(result.status, "failed");
    assert.equal(result.firstFailure.stageId, "B");
    assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
    assert.deepEqual(starts, ["A", "B"]);
    assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);
    assert.deepEqual(
      releaseCalls.filter((call) => call.id === "B"),
      [{ id: "B", resource: "B-resource", info: { lateArrival: false } }],
    );

    assert.equal(result.lateArrivals.length, 1);
    assert.equal(result.lateArrivals[0].id, "B");
    assert.equal(result.lateArrivals[0].status, "late_failed");

    const lateError = result.lateArrivals[0].error;
    assert.ok(lateError instanceof ResourcePinDriftError);
    assert.equal(lateError.stageId, "B");
    assert.equal(lateError.reason, "configSha256_mismatch");
    assert.equal(lateError.fields.configSha256.status, "mismatch");
    assert.equal(lateError.releaseStatus, "release_failed");
    assert.equal(lateError.releaseError, releaseErr);
    assert.equal(
      lateError.message,
      "resource_pin_drift:B:configSha256_mismatch",
    );
    assert.equal(
      Object.getOwnPropertyDescriptor(lateError, "releaseError")?.enumerable,
      false,
    );
    assert.equal(Object.keys(lateError).includes("releaseError"), false);

    const serialized = JSON.stringify(result.lateArrivals[0]);
    assert.equal(serialized.includes(marker), false);
    const parsed = JSON.parse(serialized);
    assert.equal(Object.hasOwn(parsed.error, "releaseError"), false);
    assert.equal(parsed.error.stageId, "B");
    assert.equal(parsed.error.reason, "configSha256_mismatch");
    assert.equal(parsed.error.fields.configSha256.status, "mismatch");
    assert.equal(parsed.error.releaseStatus, "release_failed");
  }
});

test("serialized firstFailure omits both raw observe cause and releaseError data when observeResources and releaseResource both fail", async () => {
  const approved = validScope();
  const starts = [];
  const releaseCalls = [];
  const observeMarker = "synthetic-observe-marker-error-path";
  const releaseMarker = "synthetic-release-marker-both-error-path";
  const observeErr = Object.assign(new Error("observe fixture"), {
    code: "EIO",
    path: observeMarker,
  });
  const releaseErr = Object.assign(new Error("release fixture"), {
    code: "EIO",
    path: releaseMarker,
  });

  const stageA = plainStage("A", { starts, releaseCalls });
  const stageB = pinnedStage({
    stageId: "B",
    approvedScope: approved,
    starts,
    releaseCalls,
    observeResources: async () => {
      throw observeErr;
    },
    releaseImpl: async () => {
      throw releaseErr;
    },
  });
  const stageC = plainStage("C", { starts, releaseCalls });

  const scheduler = createManualScheduler(0);
  const result = await runLifecycle({
    runId: "pin-observe-and-release-redacted",
    scheduler,
    overallTimeoutMs: 10_000,
    stages: [stageA, stageB, stageC],
  });

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "acquire_rejected");

  const error = result.firstFailure.error;
  assert.ok(error instanceof ResourcePinDriftError);
  assert.equal(error.reason, "no_observation");
  assert.equal(error.fields, null);
  assert.equal(error.cause, observeErr);
  assert.equal(error.releaseStatus, "release_failed");
  assert.equal(error.releaseError, releaseErr);
  assert.equal(
    Object.getOwnPropertyDescriptor(error, "cause")?.enumerable,
    false,
  );
  assert.equal(
    Object.getOwnPropertyDescriptor(error, "releaseError")?.enumerable,
    false,
  );

  const serialized = JSON.stringify(result.firstFailure);
  assert.equal(serialized.includes(observeMarker), false);
  assert.equal(serialized.includes(releaseMarker), false);
  const parsed = JSON.parse(serialized);
  assert.equal(Object.hasOwn(parsed.error, "cause"), false);
  assert.equal(Object.hasOwn(parsed.error, "releaseError"), false);
  assert.equal(parsed.error.reason, "no_observation");
  assert.equal(parsed.error.releaseStatus, "release_failed");
});

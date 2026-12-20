import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  EvidenceError,
  fixtureSha256,
  LIVE,
} from "../evidence/format.mjs";
import { createManualScheduler, runLifecycle } from "./lifecycle.mjs";
import {
  createPinnedResourceStage,
  ResourcePinDriftError,
} from "./resource-pins.mjs";

// Same fixture values as resource-pins.test.mjs. Build the observation
// separately so it never reads or shares objects with the caller's scope.
const id = (label) => digestBytes(`resource-pins-fixture:${label}`);
function readback() {
  return {
    candidateSha: "ab".repeat(20),
    apiImageDigest: `sha256:${id("api")}`,
    workerImageDigest: `sha256:${id("worker")}`,
    pbxPackageDigest: `sha256:${id("pbx")}`,
    pbxModuleManifest: artifactRef(
      digestBytes("synthetic PBX module manifest for resource-pins tests"),
    ),
    schemaVersion: "1",
    migrationSha256: id("migration"),
    fixtureSha256,
    dataSha256: id("data"),
    configSha256: id("config"),
    corpusSha256: id("corpus"),
    promptSha256: id("prompt"),
    toolSchemaSha256: id("tools"),
    runNamespaceHash: id("namespace"),
    provider: "gemini_live",
    model: "gemini-live-2.5-flash-native-audio",
    region: "us-central1",
    protocol: "v1beta1",
    audioProfile: {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: 20,
    },
  };
}

function validScope() {
  return {
    ...readback(),
    candidateIdHash: id("candidate"),
    environment: "isolated_hosted",
    evidenceClass: LIVE,
    profile: LIVE,
    costCeilingUsdMicros: 1_000_000,
    executionAuthorization: artifactRef(id("authorization")),
  };
}

function options(approvedScope, observed, releases) {
  return {
    id: "pinned",
    timeoutMs: 1000,
    approvedScope,
    acquireResource: async () => "pinned-resource",
    releaseResource: async (resource, info) =>
      releases.push({ resource, info }),
    observeResources: async () => observed,
  };
}

function run(stages) {
  return runLifecycle({
    runId: "pin-snapshot",
    scheduler: createManualScheduler(),
    overallTimeoutMs: 10_000,
    stages,
  });
}

test("construction validates both the supplied scope and the retained snapshot", () => {
  // structuredClone normalizes custom prototypes and drops non-enumerable keys.
  const nonPlain = Object.assign(Object.create({}), validScope());
  const hiddenPin = validScope();
  Object.defineProperty(hiddenPin, "configSha256", { enumerable: false });
  for (const scope of [nonPlain, hiddenPin]) {
    assert.throws(
      () => createPinnedResourceStage(options(scope, readback(), [])),
      EvidenceError,
    );
  }
});

test("editing configSha256 after construction cannot authorize a drifted readback", async () => {
  const scope = validScope();
  const observed = { ...readback(), configSha256: id("drifted-config") };
  const releases = [];
  const stage = createPinnedResourceStage(options(scope, observed, releases));
  scope.configSha256 = id("drifted-config");

  await assert.rejects(stage.acquire({}), (error) => {
    assert.ok(error instanceof ResourcePinDriftError);
    assert.equal(error.stageId, "pinned");
    assert.equal(error.reason, "configSha256_mismatch");
    assert.equal(error.fields.configSha256.status, "mismatch");
    return true;
  });
  assert.deepEqual(releases, [
    { resource: "pinned-resource", info: { lateArrival: false } },
  ]);
});

for (const pending of ["acquireResource", "observeResources"]) {
  test(`manifest edits during ${pending} cannot bypass drift cleanup`, async () => {
    const scope = validScope();
    const observed = readback();
    observed.pbxModuleManifest = artifactRef(id("drifted-modules"));
    const releases = [];
    const starts = [];
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const config = options(scope, observed, releases);
    const step = config[pending];
    config[pending] = async (...args) => {
      entered.resolve();
      await resume.promise;
      return step(...args);
    };
    const stage = createPinnedResourceStage(config);
    const other = (id) => ({
      id,
      timeoutMs: 1000,
      acquire: async () => {
        starts.push(id);
        return id;
      },
      release: config.releaseResource,
    });

    const result = run([other("first"), other("second"), stage, other("call")]);
    await entered.promise;
    Object.assign(scope.pbxModuleManifest, artifactRef(id("drifted-modules")));
    resume.resolve();

    const { status, firstFailure, stages, cleanup } = await result;
    assert.equal(status, "failed");
    assert.equal(firstFailure.stageId, "pinned");
    assert.ok(firstFailure.error instanceof ResourcePinDriftError);
    assert.equal(firstFailure.error.reason, "pbxModuleManifest_mismatch");
    assert.deepEqual(starts, ["first", "second"]);
    assert.deepEqual(
      stages.map((stage) => stage.status),
      ["acquired", "acquired", "failed", "skipped"],
    );
    assert.deepEqual(cleanup, [
      { id: "second", status: "released" },
      { id: "first", status: "released" },
    ]);
    assert.deepEqual(releases, [
      { resource: "pinned-resource", info: { lateArrival: false } },
      { resource: "second", info: { lateArrival: false } },
      { resource: "first", info: { lateArrival: false } },
    ]);
  });
}

test("the original reading stays valid and the caller keeps its mutable scope", async () => {
  const scope = validScope();
  const observed = readback();
  const releases = [];
  const stage = createPinnedResourceStage(options(scope, observed, releases));
  assert.deepEqual(scope, validScope());
  scope.configSha256 = id("later-config");
  Object.assign(scope.pbxModuleManifest, artifactRef(id("later-modules")));
  scope.audioProfile.channels = 2;
  delete scope.executionAuthorization.uri;
  const edited = structuredClone(scope);

  const result = await run([stage]);
  assert.equal(result.status, "ready");
  assert.equal(result.resources.get("pinned"), "pinned-resource");
  assert.deepEqual(releases, []);
  await result.dispose();
  await result.dispose();
  assert.deepEqual(releases, [
    { resource: "pinned-resource", info: { lateArrival: false } },
  ]);
  assert.deepEqual(scope, edited);
  assert.deepEqual(observed, readback());
});

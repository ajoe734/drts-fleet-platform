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
  compareResourcePins,
  createPinnedResourceStage,
  dueFieldsByStage,
  FIELD_STATUSES,
  PINNED_FIELDS,
  RESOURCE_PIN_FIELDS,
  ResourcePinDriftError,
} from "./resource-pins.mjs";
import { FIELD_STAGES } from "./resource-readback.mjs";
import { REQUIRED_STAGE_IDS } from "./run-harness.mjs";

// ---------------------------------------------------------------------------
// Fixtures: a minimal valid frozen `run.scope`, matching the real
// `../evidence/format.mjs` `scopeShape` contract the same way
// `../ci/hosted-plan.test.mjs`'s own `proposal().scope` already does -- this
// file never redefines what a valid scope looks like.
// ---------------------------------------------------------------------------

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

// The exact subset of a frozen scope this module treats as "observed at
// resource-acquisition time" -- a fresh, independently-owned clone so a test
// can mutate one field without ever touching `validScope()`'s own object.
function observedFromScope(scope) {
  const observed = { runNamespaceHash: scope.runNamespaceHash };
  for (const name of RESOURCE_PIN_FIELDS) observed[name] = scope[name];
  observed.pbxModuleManifest = { ...scope.pbxModuleManifest };
  observed.audioProfile = { ...scope.audioProfile };
  return observed;
}

const FIELD_KIND = Object.freeze({
  candidateSha: "commitSha",
  apiImageDigest: "imageDigest",
  workerImageDigest: "imageDigest",
  pbxPackageDigest: "imageDigest",
  schemaVersion: "freeform",
  migrationSha256: "hash",
  fixtureSha256: "hash",
  dataSha256: "hash",
  configSha256: "hash",
  corpusSha256: "hash",
  promptSha256: "hash",
  toolSchemaSha256: "hash",
  provider: "slug",
  model: "slug",
  region: "slug",
  protocol: "slug",
});

// A different value that still *looks* like a real reading for the field's
// own format -- proving the comparison rejects it on inequality, not
// because it happens to be malformed.
function otherValidValue(name) {
  switch (FIELD_KIND[name]) {
    case "commitSha":
      return "ef".repeat(20);
    case "imageDigest":
      return `sha256:${digestBytes(`resource-pins-fixture:other:${name}`)}`;
    case "hash":
      return digestBytes(`resource-pins-fixture:other:${name}`);
    case "slug":
      return "alt-value";
    default:
      return "other-schema-version";
  }
}

// A present-but-malformed value: not even a plausible observation, so it
// must land on `missing`, never on a coincidental `match`.
function invalidFormatValue(name) {
  switch (FIELD_KIND[name]) {
    case "commitSha":
    case "hash":
      return "not-a-hex-digest";
    case "imageDigest":
      return "sha256:not-hex";
    case "slug":
      return "";
    default:
      return "";
  }
}

// ---------------------------------------------------------------------------
// RESOURCE_PIN_FIELDS is exactly the brief's enumerated set
// ---------------------------------------------------------------------------

test("RESOURCE_PIN_FIELDS is exactly the brief's enumerated resource-identity fields, no more and no fewer", () => {
  assert.deepEqual(RESOURCE_PIN_FIELDS, [
    "candidateSha",
    "apiImageDigest",
    "workerImageDigest",
    "pbxPackageDigest",
    "schemaVersion",
    "migrationSha256",
    "fixtureSha256",
    "dataSha256",
    "configSha256",
    "corpusSha256",
    "promptSha256",
    "toolSchemaSha256",
    "provider",
    "model",
    "region",
    "protocol",
  ]);
  assert.deepEqual(
    [...FIELD_STATUSES].sort(),
    ["cross_run", "match", "mismatch", "missing", "not_due"].sort(),
  );
  assert.deepEqual(PINNED_FIELDS, [
    "runNamespaceHash",
    ...RESOURCE_PIN_FIELDS,
    "pbxModuleManifest",
    "audioProfile",
  ]);
});

// ---------------------------------------------------------------------------
// compareResourcePins: approvedScope must itself be a valid frozen scope
// ---------------------------------------------------------------------------

test("compareResourcePins never accepts an approvedScope that is not itself a valid frozen scope -- it never builds a second schema", () => {
  assert.throws(() => compareResourcePins({ foo: "bar" }, {}), EvidenceError);
  assert.throws(
    () =>
      compareResourcePins({ ...validScope(), candidateSha: "too-short" }, {}),
    EvidenceError,
  );
});

// ---------------------------------------------------------------------------
// No actual observation at all
// ---------------------------------------------------------------------------

test("an observation that was never actually obtained is reported as no_observation with fields: null, not per-field missing", () => {
  const approved = validScope();
  for (const bad of [undefined, null, "not-an-object", 42, []]) {
    const verdict = compareResourcePins(approved, bad);
    assert.equal(verdict.consistent, false);
    assert.equal(verdict.reason, "no_observation");
    assert.equal(verdict.fields, null);
  }
});

// ---------------------------------------------------------------------------
// Happy path: every field actually observed and matching
// ---------------------------------------------------------------------------

test("an observation that matches every frozen field is fully consistent with no drift reason", () => {
  const approved = validScope();
  const observed = observedFromScope(approved);
  const verdict = compareResourcePins(approved, observed);
  assert.equal(verdict.consistent, true);
  assert.equal(verdict.reason, null);
  const statuses = Object.values(verdict.fields).map((field) => field.status);
  assert.ok(statuses.length > 0);
  assert.ok(statuses.every((status) => status === "match"));
});

// ---------------------------------------------------------------------------
// Per-field univariate counterexamples: changing exactly one resource-
// identity field never moves any other field's status, and never lets a
// missing/malformed value pass as a match.
// ---------------------------------------------------------------------------

test("each resource-identity field rejects independently on mismatch or on a missing/malformed observation, leaving every other field matched", () => {
  const approved = validScope();
  const baseline = observedFromScope(approved);

  for (const name of RESOURCE_PIN_FIELDS) {
    const mismatched = { ...baseline, [name]: otherValidValue(name) };
    const mismatchVerdict = compareResourcePins(approved, mismatched);
    assert.equal(
      mismatchVerdict.consistent,
      false,
      `${name} mismatch must reject`,
    );
    assert.equal(mismatchVerdict.reason, `${name}_mismatch`);
    assert.equal(mismatchVerdict.fields[name].status, "mismatch");
    for (const other of RESOURCE_PIN_FIELDS) {
      if (other === name) continue;
      assert.equal(
        mismatchVerdict.fields[other].status,
        "match",
        `changing ${name} must not disturb ${other}`,
      );
    }

    const missingByAbsence = { ...baseline };
    delete missingByAbsence[name];
    const absenceVerdict = compareResourcePins(approved, missingByAbsence);
    assert.equal(absenceVerdict.fields[name].status, "missing");
    assert.equal(absenceVerdict.reason, `${name}_missing`);

    const missingByFormat = { ...baseline, [name]: invalidFormatValue(name) };
    assert.equal(
      compareResourcePins(approved, missingByFormat).fields[name].status,
      "missing",
      `an unrecognizable observed value for ${name} must never be read as matching or mismatching`,
    );
  }
});

// ---------------------------------------------------------------------------
// runNamespaceHash: the dedicated cross-run signal, distinct from a plain
// mismatch and from a missing observation.
// ---------------------------------------------------------------------------

test("a runNamespaceHash that belongs to a different execution is reported as cross_run, not a generic mismatch", () => {
  const approved = validScope();
  const observed = observedFromScope(approved);
  observed.runNamespaceHash = digestBytes(
    "resource-pins-fixture:a-different-run",
  );
  const verdict = compareResourcePins(approved, observed);
  assert.equal(verdict.consistent, false);
  assert.equal(verdict.reason, "runNamespaceHash_cross_run");
  assert.equal(verdict.fields.runNamespaceHash.status, "cross_run");
});

test("a missing runNamespaceHash observation is missing, never defaulted to the approved run and never read as cross_run", () => {
  const approved = validScope();
  const observed = observedFromScope(approved);
  delete observed.runNamespaceHash;
  const verdict = compareResourcePins(approved, observed);
  assert.equal(verdict.fields.runNamespaceHash.status, "missing");
  assert.equal(verdict.reason, "runNamespaceHash_missing");
});

// ---------------------------------------------------------------------------
// pbxModuleManifest: compared by its own controlled-artifact sha256, reusing
// `format.mjs`'s own `controlledArtifact` validator.
// ---------------------------------------------------------------------------

test("pbxModuleManifest drift is detected by its own sha256, and a malformed controlled-artifact observation is missing, not a false match", () => {
  const approved = validScope();

  const mismatched = observedFromScope(approved);
  mismatched.pbxModuleManifest = artifactRef(
    digestBytes("resource-pins-fixture:a-different-manifest"),
  );
  assert.equal(
    compareResourcePins(approved, mismatched).reason,
    "pbxModuleManifest_mismatch",
  );

  const malformed = observedFromScope(approved);
  malformed.pbxModuleManifest = { sha256: approved.pbxModuleManifest.sha256 };
  assert.equal(
    compareResourcePins(approved, malformed).fields.pbxModuleManifest.status,
    "missing",
  );
});

// ---------------------------------------------------------------------------
// audioProfile: compared structurally via the same manifestSha256 digest
// the rest of this suite already uses, not a second hand-rolled shape check.
// ---------------------------------------------------------------------------

test("audioProfile drift in any one nested field is detected, and a missing audioProfile observation is missing, never filled from the approved value", () => {
  const approved = validScope();

  const mismatched = observedFromScope(approved);
  mismatched.audioProfile = { ...approved.audioProfile, channels: 2 };
  assert.equal(
    compareResourcePins(approved, mismatched).reason,
    "audioProfile_mismatch",
  );

  const missing = observedFromScope(approved);
  delete missing.audioProfile;
  assert.equal(
    compareResourcePins(approved, missing).fields.audioProfile.status,
    "missing",
  );
});

// ---------------------------------------------------------------------------
// Due fields: a field that is not due yet may be absent, and nothing else.
// ---------------------------------------------------------------------------

test("a field that is not due may only be absent, and is then never a match", () => {
  const approved = validScope();
  const baseline = observedFromScope(approved);
  const drifted = {
    ...Object.fromEntries(
      RESOURCE_PIN_FIELDS.map((name) => [name, otherValidValue(name)]),
    ),
    pbxModuleManifest: artifactRef(id("other-modules")),
    audioProfile: { ...approved.audioProfile, channels: 2 },
  };
  for (const name of PINNED_FIELDS.slice(1)) {
    const due = PINNED_FIELDS.filter((other) => other !== name);
    const verdict = (value) => {
      const observed = { ...baseline, [name]: value };
      const { consistent, reason, fields } = compareResourcePins(
        approved,
        observed,
        due,
      );
      assert.equal(consistent, reason === null, name);
      for (const other of due) assert.equal(fields[other].status, "match");
      return [reason, fields[name].status];
    };
    assert.deepEqual(verdict(undefined), [null, "not_due"]);
    assert.deepEqual(verdict(baseline[name]), [null, "match"]);
    assert.deepEqual(verdict(drifted[name]), [`${name}_mismatch`, "mismatch"]);
    // Present but unusable is not the same as not read yet.
    for (const value of [null, "", 7]) {
      assert.deepEqual(verdict(value), [`${name}_missing`, "missing"]);
    }
    assert.equal(
      compareResourcePins(approved, { ...baseline, [name]: undefined }).reason,
      `${name}_missing`,
      "without dueFields every field is due",
    );
  }
  assert.equal(
    compareResourcePins(approved, null, ["runNamespaceHash"]).reason,
    "no_observation",
  );
});

test("dueFields must be pinned fields and always include runNamespaceHash", () => {
  const approved = validScope();
  for (const dueFields of [
    null,
    "runNamespaceHash",
    [],
    ["candidateSha"],
    ["runNamespaceHash", "environment"],
  ]) {
    assert.throws(
      () =>
        createPinnedResourceStage({
          id: "x",
          timeoutMs: 1000,
          approvedScope: approved,
          acquireResource: async () => "resource",
          releaseResource: async () => {},
          observeResources: async () => observedFromScope(approved),
          dueFields,
        }),
      TypeError,
    );
    assert.throws(
      () =>
        compareResourcePins(approved, observedFromScope(approved), dueFields),
      TypeError,
    );
  }
});

test("editing dueFields after construction cannot make a stage compare less", async () => {
  const approved = validScope();
  const dueFields = [...PINNED_FIELDS];
  const observed = observedFromScope(approved);
  delete observed.configSha256;
  const stage = createPinnedResourceStage({
    id: "x",
    timeoutMs: 1000,
    approvedScope: approved,
    acquireResource: async () => "resource",
    releaseResource: async () => {},
    observeResources: async () => observed,
    dueFields,
  });
  dueFields.length = 1;
  await assert.rejects(stage.acquire({}), { reason: "configSha256_missing" });
});

test("a table that leaves out any field, or gives it no known stage, is refused", () => {
  const due = dueFieldsByStage(REQUIRED_STAGE_IDS, FIELD_STAGES);
  assert.deepEqual(Object.keys(due), [...REQUIRED_STAGE_IDS]);
  assert.deepEqual(due.provider, [...PINNED_FIELDS]);
  let earlier = [];
  for (const stage of REQUIRED_STAGE_IDS) {
    assert.deepEqual(
      due[stage].filter((name) => !earlier.includes(name)),
      PINNED_FIELDS.filter((name) => FIELD_STAGES[name] === stage),
    );
    assert.equal(
      earlier.every((name) => due[stage].includes(name)),
      true,
    );
    earlier = due[stage];
  }
  assert.equal(PINNED_FIELDS.length, 19);
  for (const name of PINNED_FIELDS) {
    const table = { ...FIELD_STAGES };
    delete table[name];
    for (const bad of [table, { ...table, [name]: "later" }]) {
      assert.throws(
        () => dueFieldsByStage(REQUIRED_STAGE_IDS, bad),
        TypeError,
        name,
      );
    }
  }
  assert.throws(
    () =>
      dueFieldsByStage(REQUIRED_STAGE_IDS, {
        ...FIELD_STAGES,
        environment: "api_db",
      }),
    TypeError,
  );
});

// ---------------------------------------------------------------------------
// createPinnedResourceStage: construction-time input validation
// ---------------------------------------------------------------------------

test("createPinnedResourceStage rejects malformed construction input before ever acquiring anything", () => {
  const approved = validScope();
  const noop = {
    acquireResource: async () => "resource",
    releaseResource: async () => {},
    observeResources: async () => observedFromScope(approved),
  };
  assert.throws(
    () =>
      createPinnedResourceStage({
        id: "",
        timeoutMs: 1000,
        approvedScope: approved,
        ...noop,
      }),
    TypeError,
  );
  assert.throws(
    () =>
      createPinnedResourceStage({
        id: "x",
        timeoutMs: 1000,
        approvedScope: approved,
        ...noop,
        acquireResource: undefined,
      }),
    TypeError,
  );
  assert.throws(
    () =>
      createPinnedResourceStage({
        id: "x",
        timeoutMs: 1000,
        approvedScope: { not: "a scope" },
        ...noop,
      }),
    EvidenceError,
  );
});

// ---------------------------------------------------------------------------
// Offline, via the real runLifecycle: the normal path acquires and disposes
// once; a drift stops the run, starts nothing after it, and still lets
// runLifecycle's own reverse-order cleanup reclaim every earlier resource.
// ---------------------------------------------------------------------------

function pinnedStage({
  id,
  approvedScope,
  acquireResource,
  releaseCalls,
  observeResources,
}) {
  return createPinnedResourceStage({
    id,
    timeoutMs: 1000,
    approvedScope,
    acquireResource,
    releaseResource: async (resource, info) => {
      releaseCalls.push({ id, resource, info });
    },
    observeResources,
  });
}

test("a matching observation at every stage reaches runLifecycle's ready state, and dispose releases each resource exactly once, in reverse order", async () => {
  const approved = validScope();
  const releaseCalls = [];
  const observeOk = async () => observedFromScope(approved);

  const stages = ["A", "B"].map((id) =>
    pinnedStage({
      id,
      approvedScope: approved,
      acquireResource: async () => `${id}-resource`,
      releaseCalls,
      observeResources: observeOk,
    }),
  );

  const scheduler = createManualScheduler(0);
  const result = await runLifecycle({
    runId: "pin-ready",
    scheduler,
    overallTimeoutMs: 10_000,
    stages,
  });

  assert.equal(result.status, "ready");
  assert.deepEqual(
    [...result.resources.entries()],
    [
      ["A", "A-resource"],
      ["B", "B-resource"],
    ],
  );
  assert.deepEqual(releaseCalls, []);

  await result.dispose();
  assert.deepEqual(
    releaseCalls.map(({ id, resource, info }) => ({
      id,
      resource,
      lateArrival: info.lateArrival,
    })),
    [
      { id: "B", resource: "B-resource", lateArrival: false },
      { id: "A", resource: "A-resource", lateArrival: false },
    ],
  );

  await result.dispose();
  assert.equal(
    releaseCalls.length,
    2,
    "a second dispose() must not release anything twice",
  );
});

test("a drifted stage releases its own just-acquired resource and fails closed: the next stage never starts, and runLifecycle still cleans up every earlier stage in reverse order", async () => {
  const approved = validScope();
  const releaseCalls = [];
  let cStarted = false;

  const stageA = pinnedStage({
    id: "A",
    approvedScope: approved,
    acquireResource: async () => "A-resource",
    releaseCalls,
    observeResources: async () => observedFromScope(approved),
  });

  const driftedObserved = observedFromScope(approved);
  driftedObserved.apiImageDigest = `sha256:${digestBytes("resource-pins-fixture:drifted-api-image")}`;
  const stageB = pinnedStage({
    id: "B",
    approvedScope: approved,
    acquireResource: async () => "B-resource",
    releaseCalls,
    observeResources: async () => driftedObserved,
  });

  const stageC = {
    id: "C",
    timeoutMs: 1000,
    acquire: async () => {
      cStarted = true;
    },
    release: async () => {},
  };

  const scheduler = createManualScheduler(0);
  const result = await runLifecycle({
    runId: "pin-drift",
    scheduler,
    overallTimeoutMs: 10_000,
    stages: [stageA, stageB, stageC],
  });

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "B");
  assert.ok(result.firstFailure.error instanceof ResourcePinDriftError);
  assert.equal(result.firstFailure.error.reason, "apiImageDigest_mismatch");
  assert.equal(
    cStarted,
    false,
    "stage C must execute zero times after B's drift",
  );
  assert.deepEqual(
    result.stages.map((stage) => stage.status),
    ["acquired", "failed", "skipped"],
  );

  // B releases its own resource exactly once, before runLifecycle's own
  // reverse-order cleanup pass ever runs (B was never pushed onto the
  // acquired stack, since its own acquire() rejected).
  assert.deepEqual(
    releaseCalls.filter((call) => call.id === "B"),
    [{ id: "B", resource: "B-resource", info: { lateArrival: false } }],
  );
  // A is released exactly once too, by runLifecycle's own cleanup.
  assert.deepEqual(
    result.cleanup.map((entry) => entry.id),
    ["A"],
  );
  assert.deepEqual(
    releaseCalls.filter((call) => call.id === "A"),
    [{ id: "A", resource: "A-resource", info: { lateArrival: false } }],
  );
});

test("observeResources itself failing is treated as no actual observation, never a false pass, and still releases the just-acquired resource", async () => {
  const approved = validScope();
  const releaseCalls = [];

  const stage = pinnedStage({
    id: "A",
    approvedScope: approved,
    acquireResource: async () => "A-resource",
    releaseCalls,
    observeResources: async () => {
      throw new Error("transport unreachable");
    },
  });

  const scheduler = createManualScheduler(0);
  const result = await runLifecycle({
    runId: "pin-no-observation",
    scheduler,
    overallTimeoutMs: 10_000,
    stages: [stage],
  });

  assert.equal(result.status, "failed");
  assert.ok(result.firstFailure.error instanceof ResourcePinDriftError);
  assert.equal(result.firstFailure.error.reason, "no_observation");
  assert.equal(result.firstFailure.error.fields, null);
  assert.deepEqual(releaseCalls, [
    { id: "A", resource: "A-resource", info: { lateArrival: false } },
  ]);
});

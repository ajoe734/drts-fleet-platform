// VOICE-E2E-COMPOSE-001-DEV-3, -DEV-4 and -DEV-6 under VOICE-E2E-COMPOSE-001
// (execution plan §§2 and 3.2). The original card owns the single `run.mjs`
// entry point and hosted acceptance. Before starting a call, check that every
// cross-module resource `run.mjs` actually acquired for this run (API/Worker
// image, PBX package/module manifest, DB schema/migration, fixture, data,
// config, corpus, prompt, tool-schema, provider/model/region/protocol, audio
// profile) is the exact one the controller already froze into the approved
// `run.scope` (`../evidence/format.mjs`'s `scopeShape`) -- and, on drift,
// stop before the call and clean up what was already acquired.
//
// This module never starts Asterisk, a provider session, PostgreSQL, Docker
// or a browser, never resolves a real digest or image itself, never defines
// a second scope/resource registry, and never changes `smoke-plan.mjs`,
// `lifecycle.mjs`, `evidence/format.mjs`, `evidence/validate.mjs`, the
// original card or its candidate. See resource-pins.md for the acquire/observe/
// compare contract, when each field is due (VOICE-E2E-COMPOSE-001-DEV-25) and
// how `run.mjs` is expected to wire this in.

import {
  commitSha,
  controlledArtifact,
  EvidenceError,
  hash,
  manifestSha256,
  scopeShape,
  slug,
} from "../evidence/format.mjs";

// The frozen `run.scope` fields this module treats as "a resource `run.mjs`
// must actually acquire" -- every category the brief enumerates except
// `pbxModuleManifest` and `audioProfile` (both nested; compared separately
// below) and `runNamespaceHash` (the cross-run signal, also separate). This
// module never adds a field `scopeShape` does not already require.
export const RESOURCE_PIN_FIELDS = Object.freeze([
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

export const FIELD_STATUSES = Object.freeze([
  "match",
  "mismatch",
  "missing",
  "cross_run",
  "not_due",
]);

const NO_OBSERVATION = "no_observation";

const HASH_FIELDS = new Set([
  "migrationSha256",
  "fixtureSha256",
  "dataSha256",
  "configSha256",
  "corpusSha256",
  "promptSha256",
  "toolSchemaSha256",
]);
const SLUG_FIELDS = new Set(["provider", "model", "region", "protocol"]);
// `format.mjs` keeps its own `imageDigest` pattern private to `scopeShape`.
// `tools/voice-d2-live-provider/cli.mjs` already duplicates this exact
// literal for the same reason (no exported validator to reuse); mirroring
// that precedent here is a one-line format guard, not a rebuilt schema.
const IMAGE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const IMAGE_DIGEST_FIELDS = new Set([
  "apiImageDigest",
  "workerImageDigest",
  "pbxPackageDigest",
]);

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Runs an existing `format.mjs` field validator and turns its thrown
// `EvidenceError` into a plain boolean, so this module can report a typed
// field status instead of letting an exception replace the whole result.
function validates(validator, value, path) {
  try {
    validator(value, path);
    return true;
  } catch (error) {
    if (error instanceof EvidenceError) return false;
    throw error;
  }
}

function fieldResult(status) {
  return Object.freeze({ status });
}

const MATCH = fieldResult("match");
const MISSING = fieldResult("missing");
const MISMATCH = fieldResult("mismatch");
const NOT_DUE = fieldResult("not_due");

// Whether `value` is even a plausible actual observation for `name` --
// reusing `format.mjs`'s own validators wherever one is exported, so this
// module never re-derives a format it does not own. `schemaVersion` has no
// exported validator (`format.mjs` keeps its semverish check private); a
// real non-empty string observation is required there instead.
function looksObserved(name, value) {
  if (name === "candidateSha") return validates(commitSha, value, name);
  if (HASH_FIELDS.has(name)) return validates(hash, value, name);
  if (SLUG_FIELDS.has(name)) return validates(slug, value, name);
  if (IMAGE_DIGEST_FIELDS.has(name)) {
    return typeof value === "string" && IMAGE_DIGEST_PATTERN.test(value);
  }
  return isNonEmptyString(value);
}

// A missing/malformed observed value is always `missing`, never silently
// compared against the frozen value -- there is no coercion that could make
// an absent reading equal a frozen string by accident.
function compareScalar(name, approvedValue, observedValue) {
  if (!looksObserved(name, observedValue)) return MISSING;
  return observedValue === approvedValue ? MATCH : MISMATCH;
}

function compareNamespace(approvedValue, observedValue) {
  if (!validates(hash, observedValue, "runNamespaceHash")) return MISSING;
  return observedValue === approvedValue ? MATCH : fieldResult("cross_run");
}

function comparePbxModuleManifest(approvedValue, observedValue) {
  if (!validates(controlledArtifact, observedValue, "pbxModuleManifest")) {
    return MISSING;
  }
  return observedValue.sha256 === approvedValue.sha256 ? MATCH : MISMATCH;
}

// Structural comparison via the same `manifestSha256` the rest of this suite
// uses for every other canonical digest, instead of a second hand-rolled
// shape check for `codec`/`sampleRateHz`/`channels`/`packetizationMs`.
function compareAudioProfile(approvedValue, observedValue) {
  if (!plainObject(observedValue)) return MISSING;
  let observedDigest;
  try {
    observedDigest = manifestSha256(observedValue);
  } catch (error) {
    if (error instanceof EvidenceError) return MISSING;
    throw error;
  }
  return observedDigest === manifestSha256(approvedValue) ? MATCH : MISMATCH;
}

// Every pinned field, in the order in which the first problem is looked for.
const COMPARISONS = {
  runNamespaceHash: compareNamespace,
  ...Object.fromEntries(
    RESOURCE_PIN_FIELDS.map((name) => [
      name,
      (approved, observed) => compareScalar(name, approved, observed),
    ]),
  ),
  pbxModuleManifest: comparePbxModuleManifest,
  audioProfile: compareAudioProfile,
};

/** All 19 fields that `compareResourcePins` compares. */
export const PINNED_FIELDS = Object.freeze(Object.keys(COMPARISONS));

/**
 * The fields due at each stage: those that `fieldStages` assigns to it or to an
 * earlier one, so the last stage has all of them. `stageIds` is the acquisition
 * order. Throws unless the table gives every pinned field, and nothing else,
 * one of those stages.
 */
export function dueFieldsByStage(stageIds, fieldStages) {
  if (
    Object.keys(fieldStages).length !== PINNED_FIELDS.length ||
    !PINNED_FIELDS.every((name) => stageIds.includes(fieldStages[name]))
  ) {
    throw new TypeError(
      "every pinned field needs the stage at which it is due",
    );
  }
  return Object.fromEntries(
    stageIds.map((stageId, index) => [
      stageId,
      PINNED_FIELDS.filter(
        (name) => stageIds.indexOf(fieldStages[name]) <= index,
      ),
    ]),
  );
}

// Without `runNamespaceHash` nothing shows which run a resource belongs to.
function requireDueFields(dueFields) {
  if (
    !Array.isArray(dueFields) ||
    !dueFields.includes("runNamespaceHash") ||
    !dueFields.every((name) => PINNED_FIELDS.includes(name))
  ) {
    throw new TypeError(
      "dueFields must list pinned fields, including runNamespaceHash",
    );
  }
}

/**
 * Compares a frozen, already-validated `approvedScope` (the real
 * `run.scope` this module never redefines -- `../evidence/format.mjs`'s
 * `scopeShape`) against `observedResources`: the exact values the original
 * card's own resource acquisition independently read back at acquire time,
 * never a copy of `approvedScope` itself. Pure and synchronous; never
 * mutates either argument and never contacts a network, provider, PBX or
 * database.
 *
 * `observedResources` that is not a plain object at all (acquisition never
 * produced a reading) is reported as the top-level reason `no_observation`,
 * with `fields: null` -- distinct from any individual field being `missing`.
 * Every other rejection is scoped to exactly the one field that caused it:
 * `missing` (the observed value was absent or did not even look like a real
 * reading for that field), `mismatch` (present but different from the
 * frozen value -- this is both "wrong version" and "hash mismatch", since
 * both are just an unequal frozen-vs-observed pair), or `cross_run` (only
 * for `runNamespaceHash`: the observed resource was read back from a
 * different execution's namespace). `result.reason` is fixed at the first
 * rejected field in a stable field order and is never replaced by a later
 * field's own status. There is no path in this function that fills a
 * missing or invalid observed field from `approvedScope`.
 *
 * `dueFields` lists the fields that must be readable by now, all 19 unless
 * given. Any other field may be absent, which is reported as `not_due`: neither
 * a rejection nor a match. Once it has a value it is compared like the rest.
 */
export function compareResourcePins(
  approvedScope,
  observedResources,
  dueFields = PINNED_FIELDS,
) {
  scopeShape(approvedScope, "approvedScope");
  requireDueFields(dueFields);

  if (!plainObject(observedResources)) {
    return { consistent: false, reason: NO_OBSERVATION, fields: null };
  }

  const fields = {};
  let reason = null;
  for (const [name, compare] of Object.entries(COMPARISONS)) {
    const observed = observedResources[name];
    if (observed === undefined && !dueFields.includes(name)) {
      fields[name] = NOT_DUE;
      continue;
    }
    fields[name] = compare(approvedScope[name], observed);
    const { status } = fields[name];
    if (status !== "match") reason ??= `${name}_${status}`;
  }

  return {
    consistent: reason === null,
    reason,
    fields: Object.freeze(fields),
  };
}

export class ResourcePinDriftError extends Error {
  constructor(stageId, verdict, options = {}) {
    super(
      `resource_pin_drift:${stageId}:${verdict.reason}`,
      Object.hasOwn(verdict, "cause") ? { cause: verdict.cause } : undefined,
    );
    this.name = "ResourcePinDriftError";
    this.stageId = stageId;
    this.reason = verdict.reason;
    this.fields = verdict.fields;
    const opts =
      options !== null && typeof options === "object" ? options : null;
    const hasOwnReleaseError =
      opts !== null && Object.hasOwn(opts, "releaseError");
    const hasReleaseError =
      hasOwnReleaseError &&
      opts.releaseError !== null &&
      opts.releaseError !== undefined;
    this.releaseStatus =
      opts?.releaseStatus ?? (hasReleaseError ? "release_failed" : null);
    const releaseError =
      this.releaseStatus === "release_failed" && hasOwnReleaseError
        ? opts.releaseError
        : null;
    // Match `Error`'s own non-enumerable `cause` descriptor so JSON/enumerable
    // failure reports never serialize raw release error properties or thrown
    // values, while in-process callers can still inspect `error.releaseError`.
    Object.defineProperty(this, "releaseError", {
      value: releaseError,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
}

/**
 * Wraps one cross-module resource's own acquire/release pair -- the exact
 * shape `../compose/lifecycle.mjs`'s `runLifecycle` already requires for a
 * stage (`{ id, acquire, release, timeoutMs }`) -- with the pin check above,
 * run immediately after the real acquisition and before the resource is
 * ever handed back to the caller.
 *
 * `acquireResource`/`releaseResource` remain the original card's own stage
 * functions (e.g. `api-db/postgres-run.ts`'s `withVoiceAudioDatabase`-style
 * acquire/release, the Asterisk ARI channel/bridge/ExternalMedia lifecycle,
 * the provider session); this module never defines what a database or PBX
 * channel is. `observeResources(resource, ctx)` is the original card's own
 * independent readback of what was actually acquired -- never a copy of
 * `approvedScope`. Each stage compares against its own deep snapshot of
 * the full scope at construction, even across both asynchronous steps.
 * `dueFields` is as in `compareResourcePins` and is copied at construction too.
 * It comes from whoever orders the stages, never from the resource's own code.
 *
 * On drift (including `observeResources` itself throwing, i.e. "no actual
 * observation was obtained"), the just-acquired resource is released once
 * (never retried), right here, and this stage's `acquire` rejects with a
 * `ResourcePinDriftError`. If `releaseResource` itself throws or rejects,
 * the primary drift verdict (`stageId`, `reason`, `fields`, plus `cause` when
 * `observeResources` threw) is never overwritten; the release outcome is
 * recorded separately on the same error (`releaseStatus: "release_failed"` and
 * non-enumerable `releaseError`, matching `Error`'s `cause` so serializing
 * `firstFailure`/`lateArrivals` to JSON preserves `releaseStatus` and the drift
 * verdict without leaking raw release error fields or thrown values).
 * `runLifecycle` then reports this stage `failed`, never starts any later
 * stage, and cleans up every earlier stage's already-acquired resource in
 * reverse order -- exactly what an ordinary `acquire` rejection already does.
 * This function never catches or retries that rejection itself; it only adds
 * the pin comparison in front of it.
 */
export function createPinnedResourceStage({
  id,
  timeoutMs,
  approvedScope,
  acquireResource,
  releaseResource,
  observeResources,
  dueFields = PINNED_FIELDS,
}) {
  if (typeof id !== "string" || id.length === 0) {
    throw new TypeError(
      "createPinnedResourceStage requires a non-empty string id",
    );
  }
  if (
    typeof acquireResource !== "function" ||
    typeof releaseResource !== "function" ||
    typeof observeResources !== "function"
  ) {
    throw new TypeError(
      "createPinnedResourceStage requires acquireResource/releaseResource/observeResources functions",
    );
  }
  // Validate before cloning can normalize a non-plain object, then check
  // the exact snapshot retained by acquire. The caller keeps its own scope.
  scopeShape(approvedScope, "approvedScope");
  const scopeSnapshot = structuredClone(approvedScope);
  scopeShape(scopeSnapshot, "approvedScope");
  requireDueFields(dueFields);
  const dueSnapshot = [...dueFields];

  return {
    id,
    timeoutMs,
    async acquire(ctx) {
      const resource = await acquireResource(ctx);
      let verdict;
      try {
        const observed = await observeResources(resource, ctx);
        verdict = compareResourcePins(scopeSnapshot, observed, dueSnapshot);
      } catch (cause) {
        verdict = {
          consistent: false,
          reason: NO_OBSERVATION,
          fields: null,
          cause,
        };
      }
      if (!verdict.consistent) {
        let releaseStatus = "released";
        let releaseError = null;
        try {
          await releaseResource(resource, { lateArrival: false });
        } catch (error) {
          releaseStatus = "release_failed";
          releaseError = error;
        }
        throw new ResourcePinDriftError(id, verdict, {
          releaseStatus,
          releaseError,
        });
      }
      return resource;
    },
    release: releaseResource,
  };
}

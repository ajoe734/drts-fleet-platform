// Pure data judgment for VOICE-E2E-ASTERISK-001's readiness and channel/bridge/
// ExternalMedia cleanup evidence. This module never starts, configures or loads
// Asterisk, PJSIP, ARI or any runner; it only judges an already-captured
// execution record. See README.md for the input contract, the reuse boundary
// with sip-ua-spike/verify_capture.py and tests/e2e/voice-audio/evidence/
// format.mjs, and how the original card wires a real hosted run into it.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  ASTERISK_PILOT_CUSTOM_MODULES,
  ASTERISK_PINNED_VERSION,
  ASTERISK_REQUIRED_MODULES,
} from "../../../../infra/gcp/voice-pbx/lib/constants.ts";
import {
  bool,
  check,
  commitSha,
  EvidenceError,
  hash,
  list,
  nat,
  observedShape,
  oneOf,
  positive,
  shape,
} from "../evidence/format.mjs";

const lock = JSON.parse(
  readFileSync(
    new URL(
      "../../../../operations/verification/voice-pbx-release-build/inputs.lock.json",
      import.meta.url,
    ),
  ),
);

const REQUIRED_TIMING_MODULE = "res_timing_timerfd.so";
// Compiled into the pinned Asterisk 22.12.0 binary, so no package file names
// them, but `module show` lists them next to the loaded files. A module loaded
// from a file always keeps its ".so" suffix (main/loader.c, load_dynamic_module).
const BUILTIN_MODULES = Object.freeze([
  "acl",
  "ccss",
  "cdr",
  "cel",
  "dnsmgr",
  "dsp",
  "enum",
  "extconfig",
  "features",
  "http",
  "indications",
  "logger",
  "manager",
  "plc",
  "sounds",
  "udptl",
]);
const REQUIRED_MODULES = Object.freeze(
  [
    ...ASTERISK_REQUIRED_MODULES,
    ...ASTERISK_PILOT_CUSTOM_MODULES,
    ...BUILTIN_MODULES,
    REQUIRED_TIMING_MODULE,
  ].sort(),
);

// The only fixed values this module cross-checks. Except for the built-in module
// names above, every one of them is read, not re-derived, from a source some
// other already-merged module owns:
// infra/gcp/voice-pbx/lib/constants.ts (config.mjs's own PBX module catalog)
// and the #3866 build's inputs.lock.json. Archive bytes, manifest SHA-256 and
// the res_timing_timerfd.so ELF digest stay exclusively verify_capture.py's
// job; this module never reads or recomputes them.
export const PINS = Object.freeze({
  asteriskVersion: ASTERISK_PINNED_VERSION,
  pjprojectVersion: lock.pjproject.version,
  srtpVersion: lock.libsrtp.version,
  sourceCommit: lock.sourceCommit,
  requiredTimingModule: REQUIRED_TIMING_MODULE,
  requiredModules: REQUIRED_MODULES,
});

export const PHASES = Object.freeze([
  "build",
  "preStart",
  "inCall",
  "postHangup",
]);

function nonEmptyString(value, path) {
  check(
    typeof value === "string" && value.length > 0 && value.length <= 256,
    path,
    "invalid_string",
  );
}

function plainObject(value, path) {
  check(
    typeof value === "object" && value !== null && !Array.isArray(value),
    path,
    "expected_object",
  );
}

function sameModuleSet(actual, expected) {
  if (!Array.isArray(actual)) return false;
  const seen = new Set(actual);
  return (
    seen.size === actual.length &&
    seen.size === expected.length &&
    expected.every((name) => seen.has(name))
  );
}

// A bounded wait that never silently treats a timeout as success. On a
// normal observation it requires the measured instant; on a timeout it
// forbids that field entirely and instead requires a recorded last-observed
// value, so "we waited and saw nothing conclusive" can never be read back
// indistinguishably from "we observed completion."
function checkBoundedWait(value, path, observedField) {
  check(value.waitedMs <= value.timeoutMs, path, "waited_exceeds_timeout");
  if (value.timedOut) {
    check(
      !Object.hasOwn(value, observedField),
      path,
      "timed_out_cannot_report_observed",
    );
    check(
      Object.hasOwn(value, "lastObserved"),
      path,
      "timed_out_requires_last_observed",
    );
  } else {
    check(Object.hasOwn(value, observedField), path, "requires_observed_value");
    check(
      !Object.hasOwn(value, "lastObserved"),
      path,
      "unexpected_last_observed",
    );
    check(
      value[observedField] <= value.waitedMs,
      path,
      "observed_after_wait_window",
    );
  }
}

const timingTestFields = shape(
  {
    timeoutMs: positive,
    waitedMs: nat,
    timedOut: bool,
    module: nonEmptyString,
  },
  {
    completedAtMs: nat,
    lastObserved: nonEmptyString,
    result: oneOf("success"),
  },
);

function timingTest(value, path) {
  timingTestFields(value, path);
  checkBoundedWait(value, path, "completedAtMs");
  if (value.timedOut) {
    check(
      !Object.hasOwn(value, "result"),
      path,
      "timed_out_cannot_report_result",
    );
  } else {
    check(Object.hasOwn(value, "result"), path, "requires_result");
  }
}

const cleanupWaitFields = shape(
  { timeoutMs: positive, waitedMs: nat, timedOut: bool },
  { settledAtMs: nat, lastObserved: nonEmptyString },
);

function cleanupWait(value, path) {
  cleanupWaitFields(value, path);
  checkBoundedWait(value, path, "settledAtMs");
}

const resourceIds = shape({
  channelIdHash: hash,
  bridgeIdHash: hash,
  externalMediaIdHash: hash,
});

const buildShape = shape({
  runNamespaceHash: hash,
  sourceCommit: commitSha,
  asteriskVersion: nonEmptyString,
  pjprojectVersion: nonEmptyString,
  srtpVersion: nonEmptyString,
  requiredTimingModule: nonEmptyString,
  // Attests that sip-ua-spike/verify_capture.py's inspect_package already
  // verified the #3866 archive/manifest/ELF digests out of band and exited 0;
  // this module reads that attestation, it never re-parses the archive.
  preflightExitCode: oneOf(0),
});

const preStartShape = shape({
  runNamespaceHash: hash,
  coreVersion: nonEmptyString,
  moduleShow: list(nonEmptyString, 1, 256),
  timingTest,
  pjsip: shape({
    transport: nonEmptyString,
    transportBound: oneOf(true),
    endpoint: nonEmptyString,
    endpointLoaded: oneOf(true),
  }),
  dialplan: shape({
    context: nonEmptyString,
    extension: nonEmptyString,
    loaded: oneOf(true),
  }),
});

const STARTED_MILESTONES = Object.freeze([
  "channelStartedMs",
  "bridgeJoinedMs",
  "externalMediaStartedMs",
]);

// What ARI can report while the channel is still up: evidence/format.mjs's
// `ari` without `channelEndedMs` and the closed `timeline`, which do not exist
// yet. Carrying either one is an unknown field here.
const inCallAri = shape({
  callIdHash: hash,
  channelIdHash: hash,
  bridgeIdHash: hash,
  externalMediaIdHash: hash,
  source: oneOf("asterisk_ari"),
  channelStartedMs: nat,
  bridgeJoinedMs: nat,
  externalMediaStartedMs: nat,
});

function phaseError(error) {
  if (error instanceof EvidenceError) {
    return { status: "fail", reasons: [`${error.path}: ${error.code}`] };
  }
  throw error;
}

export function checkBuild(build, path, runNamespaceHash) {
  if (build === undefined) {
    return {
      status: "missing_evidence",
      reasons: ["build evidence was not recorded for this execution"],
    };
  }
  try {
    buildShape(build, path);
  } catch (error) {
    return phaseError(error);
  }
  const reasons = [];
  if (build.runNamespaceHash !== runNamespaceHash) {
    reasons.push(
      "build evidence belongs to a different execution (runNamespaceHash mismatch)",
    );
  }
  if (build.sourceCommit !== PINS.sourceCommit) {
    reasons.push(
      "build sourceCommit does not match the pinned #3866 inputs.lock.json sourceCommit",
    );
  }
  if (build.asteriskVersion !== PINS.asteriskVersion) {
    reasons.push(
      "build asteriskVersion does not match the pinned Asterisk version",
    );
  }
  if (build.pjprojectVersion !== PINS.pjprojectVersion) {
    reasons.push(
      "build pjprojectVersion does not match the pinned pjproject version",
    );
  }
  if (build.srtpVersion !== PINS.srtpVersion) {
    reasons.push("build srtpVersion does not match the pinned libsrtp version");
  }
  if (build.requiredTimingModule !== PINS.requiredTimingModule) {
    reasons.push(
      "build requiredTimingModule does not match the pinned timing module",
    );
  }
  return reasons.length
    ? { status: "fail", reasons }
    : { status: "pass", reasons: [] };
}

export function checkPreStart(preStart, path, runNamespaceHash) {
  if (preStart === undefined) {
    return {
      status: "missing_evidence",
      reasons: [
        "pre-start readiness evidence was not recorded for this execution",
      ],
    };
  }
  try {
    preStartShape(preStart, path);
  } catch (error) {
    return phaseError(error);
  }
  const reasons = [];
  if (preStart.runNamespaceHash !== runNamespaceHash) {
    reasons.push(
      "pre-start evidence belongs to a different execution (runNamespaceHash mismatch)",
    );
  }
  if (preStart.coreVersion !== PINS.asteriskVersion) {
    reasons.push(
      "core show version does not match the pinned Asterisk version",
    );
  }
  if (!sameModuleSet(preStart.moduleShow, PINS.requiredModules)) {
    reasons.push(
      "loaded module set does not match the pinned required module set",
    );
  }
  if (preStart.timingTest.module !== PINS.requiredTimingModule) {
    reasons.push("timing test did not use the pinned timing module");
  }
  if (preStart.timingTest.timedOut) {
    reasons.push("timing test did not complete within the bounded wait");
  }
  return reasons.length
    ? { status: "fail", reasons }
    : { status: "pass", reasons: [] };
}

function judgeInCall(inCall, path, runNamespaceHash, checkAri, milestones) {
  if (inCall === undefined) {
    return {
      status: "missing_evidence",
      reasons: [
        "in-call ARI/Stasis/Bridge/ExternalMedia evidence was not recorded for this execution",
      ],
    };
  }
  try {
    plainObject(inCall, path);
    check(
      Object.hasOwn(inCall, "runNamespaceHash") && Object.hasOwn(inCall, "ari"),
      path,
      "empty_in_call_evidence",
    );
    hash(inCall.runNamespaceHash, `${path}.runNamespaceHash`);
    checkAri(inCall.ari);
  } catch (error) {
    return phaseError(error);
  }
  const reasons = [];
  if (inCall.runNamespaceHash !== runNamespaceHash) {
    reasons.push(
      "in-call evidence belongs to a different execution (runNamespaceHash mismatch)",
    );
  }
  const { ari } = inCall;
  const { channelIdHash, bridgeIdHash, externalMediaIdHash } = ari;
  if (channelIdHash === externalMediaIdHash) {
    reasons.push("caller and ExternalMedia must have distinct channel IDs");
  }
  if (
    !milestones.every(
      (field, index) => index === 0 || ari[milestones[index - 1]] <= ari[field],
    )
  ) {
    reasons.push(
      "Stasis, Bridge and ExternalMedia milestones are not monotonically ordered",
    );
  }
  if (reasons.length) return { status: "fail", reasons };
  return {
    status: "pass",
    reasons: [],
    resourceIds: { channelIdHash, bridgeIdHash, externalMediaIdHash },
  };
}

// The complete record, once the channel has been released.
export function checkInCall(inCall, path, runNamespaceHash) {
  return judgeInCall(
    inCall,
    path,
    runNamespaceHash,
    (ari) => observedShape({ ari }, path),
    [...STARTED_MILESTONES, "channelEndedMs"],
  );
}

// The partial record a probe can take during the call.
export function checkInCallObservation(observation, path, runNamespaceHash) {
  return judgeInCall(
    observation,
    path,
    runNamespaceHash,
    (ari) => inCallAri(ari, `${path}.ari`),
    STARTED_MILESTONES,
  );
}

export function checkPostHangup(
  postHangup,
  path,
  runNamespaceHash,
  inCallResourceIds,
) {
  if (postHangup === undefined) {
    return {
      status: "missing_evidence",
      reasons: [
        "post-hangup cleanup evidence was not recorded for this execution",
      ],
    };
  }
  try {
    plainObject(postHangup, path);
    check(
      Object.hasOwn(postHangup, "runNamespaceHash") &&
        Object.hasOwn(postHangup, "wait") &&
        Object.hasOwn(postHangup, "releasedResourceIds") &&
        Object.hasOwn(postHangup, "cleanup"),
      path,
      "empty_post_hangup_evidence",
    );
    hash(postHangup.runNamespaceHash, `${path}.runNamespaceHash`);
    cleanupWait(postHangup.wait, `${path}.wait`);
    resourceIds(postHangup.releasedResourceIds, `${path}.releasedResourceIds`);
    observedShape({ cleanup: postHangup.cleanup }, path);
  } catch (error) {
    return phaseError(error);
  }
  const reasons = [];
  if (postHangup.runNamespaceHash !== runNamespaceHash) {
    reasons.push(
      "post-hangup evidence belongs to a different execution (runNamespaceHash mismatch)",
    );
  }
  if (postHangup.wait.timedOut) {
    reasons.push("cleanup did not settle within the bounded wait after hangup");
  }
  const { cleanup, releasedResourceIds } = postHangup;
  if (
    cleanup.openChannels !== 0 ||
    cleanup.openBridges !== 0 ||
    cleanup.openExternalMedia !== 0
  ) {
    reasons.push(
      "unreleased channel, bridge or external media resources remain after hangup",
    );
  }
  if (!inCallResourceIds) {
    reasons.push(
      "cleanup evidence cannot be bound to an observed in-call channel, bridge and external media resource set",
    );
  } else if (
    releasedResourceIds.channelIdHash !== inCallResourceIds.channelIdHash ||
    releasedResourceIds.bridgeIdHash !== inCallResourceIds.bridgeIdHash ||
    releasedResourceIds.externalMediaIdHash !==
      inCallResourceIds.externalMediaIdHash
  ) {
    reasons.push(
      "cleanup evidence released a different run's channel, bridge or external media resources",
    );
  }
  return reasons.length
    ? { status: "fail", reasons }
    : { status: "pass", reasons: [] };
}

function overallStatus(statuses) {
  if (statuses.includes("fail")) return "fail";
  if (statuses.every((status) => status === "missing_evidence"))
    return "not_run";
  if (statuses.includes("missing_evidence")) return "blocked";
  return "pass";
}

// The single entry point for a captured record. Judges a readiness/cleanup
// verdict for one bound execution; never mutates, starts or re-verifies
// anything out of band.
export function judgeReadiness(execution) {
  const path = "execution";
  plainObject(execution, path);
  commitSha(execution.candidateSha, `${path}.candidateSha`);
  hash(execution.runNamespaceHash, `${path}.runNamespaceHash`);
  oneOf("completed", "interrupted")(
    execution.callOutcome,
    `${path}.callOutcome`,
  );

  return judgePhases(
    execution,
    checkInCall(execution.inCall, `${path}.inCall`, execution.runNamespaceHash),
  );
}

// Combines an in-call verdict with the other three phases. lifecycle.mjs
// supplies its own because it joins a live call's in-call observation and
// channel end itself. The caller has already validated the envelope.
export function judgePhases(execution, inCall) {
  const path = "execution";
  const { runNamespaceHash } = execution;
  const build = checkBuild(execution.build, `${path}.build`, runNamespaceHash);
  const preStart = checkPreStart(
    execution.preStart,
    `${path}.preStart`,
    runNamespaceHash,
  );
  const postHangup = checkPostHangup(
    execution.postHangup,
    `${path}.postHangup`,
    runNamespaceHash,
    inCall.resourceIds,
  );

  const phases = { build, preStart, inCall, postHangup };
  const status = overallStatus(
    Object.values(phases).map((phase) => phase.status),
  );

  return {
    candidateSha: execution.candidateSha,
    runNamespaceHash,
    callOutcome: execution.callOutcome,
    status,
    phases: Object.fromEntries(
      Object.entries(phases).map(([name, phase]) => [
        name,
        { status: phase.status, reasons: phase.reasons },
      ]),
    ),
  };
}

async function main() {
  const [recordPath, flag, candidateSha] = process.argv.slice(2);
  if (
    recordPath === undefined ||
    flag !== "--candidate-sha" ||
    candidateSha === undefined
  ) {
    process.stderr.write(
      "usage: node readiness.mjs <execution-record.json> --candidate-sha <40-hex-sha>\n",
    );
    process.exitCode = 1;
    return;
  }
  try {
    commitSha(candidateSha, "--candidate-sha");
    const execution = JSON.parse(readFileSync(recordPath, "utf8"));
    check(
      execution !== null &&
        typeof execution === "object" &&
        execution.candidateSha === candidateSha,
      "--candidate-sha",
      "candidate_sha_mismatch",
    );
    const verdict = judgeReadiness(execution);
    process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
    process.exitCode = verdict.status === "pass" ? 0 : 1;
  } catch (error) {
    if (error instanceof EvidenceError) {
      process.stderr.write(
        `Evidence verification failed: ${error.path}: ${error.code}\n`,
      );
    } else {
      process.stderr.write(
        `Evidence verification failed (${error.constructor.name})\n`,
      );
    }
    process.exitCode = 1;
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  await main();
}

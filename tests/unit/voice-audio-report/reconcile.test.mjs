import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureSha256,
  LIVE,
  manifestBytes,
  manifestSha256,
  MEDIA_ONLY,
  providerInputDeliveryProjection,
  VERSION,
} from "../../e2e/voice-audio/evidence/format.mjs";
import { loadCaseMap } from "../../e2e/voice-audio/case-map/case-map.mjs";
import {
  deriveHarnessOutcome,
  FORMAL_STATUSES,
  HARNESS_OUTCOMES,
  reconcileMilestoneEvidence,
} from "./reconcile.mjs";

// Synthetic, de-identified fixtures only. No service, call, outbound dial or
// production data access happens anywhere in this file.

const artifactBytes = new Map();
function artifact(bytes) {
  const ref = artifactRef(digestBytes(bytes));
  artifactBytes.set(ref.uri, bytes);
  return ref;
}
const trace = (name) => artifact(Buffer.from(name));
const hash = (name) => digestBytes(Buffer.from(name));

const CANDIDATE_A = "a".repeat(40);
const CANDIDATE_B = "b".repeat(40);
const PROFILE_MEDIA = "media-only-deterministic-fixture";
const PROFILE_LIVE = "d2-sip-audio-live-provider-fixture";

// The REPORT milestone's own denominator is the real 86-case manifest via
// `loadCaseMap()`. This synthetic caseMap uses the same contract shape
// (case_id, group, full_acceptance_owner, required_evidence_levels,
// unverified_approvals) on a small, fast subset of real case IDs so the
// evidence-shape checks below still run against the actual cases-86.json
// fixture that `validateBundle` is pinned to.
function caseMapEntry(caseId, group) {
  return {
    case_id: caseId,
    group,
    full_acceptance_owner: "VCS-JOURNEYQA-001",
    required_evidence_levels: [
      "D1_contract_unit",
      "D1_real_db",
      "D2_formal_composition_live_provider",
      "D3_live_telephony_pstn",
    ],
    unverified_approvals: {
      d1: [],
      d2: ["isolated_hosted_runner"],
      d3: ["carrier_pstn", "independent_evaluators"],
      d4: [],
    },
  };
}

const CASE_MAP = {
  cases: [
    caseMapEntry("VA-L03", "VA-L"),
    caseMapEntry("VA-B04", "VA-B"),
    caseMapEntry("VA-S03", "VA-S"),
  ],
};

function buildScope({ candidateSha, profile, evidenceClass }) {
  const provider =
    evidenceClass === DETERMINISTIC ? "deterministic" : "openai_realtime";
  return {
    candidateSha,
    candidateIdHash: hash(`${candidateSha}-${profile}-candidate`),
    apiImageDigest: `sha256:${hash(`${candidateSha}-${profile}-api`)}`,
    workerImageDigest: `sha256:${hash(`${candidateSha}-${profile}-worker-image`)}`,
    pbxPackageDigest: `sha256:${hash(`${candidateSha}-${profile}-pbx`)}`,
    pbxModuleManifest: trace(`${candidateSha}-${profile}-modules`),
    schemaVersion: "1",
    migrationSha256: hash(`${candidateSha}-${profile}-migration`),
    fixtureSha256,
    dataSha256: hash(`${candidateSha}-${profile}-data`),
    configSha256: hash(`${candidateSha}-${profile}-config`),
    corpusSha256: hash(`${candidateSha}-${profile}-corpus`),
    promptSha256: hash(`${candidateSha}-${profile}-prompt`),
    toolSchemaSha256: hash(`${candidateSha}-${profile}-tools`),
    environment: "isolated_hosted",
    runNamespaceHash: hash(`${candidateSha}-${profile}-namespace`),
    evidenceClass,
    provider,
    model: "fixture-model",
    region: "fixture-region",
    protocol: "fixture-protocol",
    profile,
    audioProfile: {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: 20,
    },
    costCeilingUsdMicros: evidenceClass === LIVE ? 200 : 0,
    executionAuthorization: trace(`${candidateSha}-${profile}-authorization`),
    budgetReservation: trace(`${candidateSha}-${profile}-reservation`),
    pricingSha256: hash(`${candidateSha}-${profile}-pricing`),
  };
}

function buildBundle({ scope, caseId, runKey, record }) {
  const plan = {
    version: VERSION,
    cases: [
      {
        caseId,
        audioSource: "synthetic_tts",
        tools: [],
        geo: false,
        dispatch: "none",
        handoff: "none",
        minIndependentRaters: scope.evidenceClass === LIVE ? 1 : 0,
      },
    ],
  };
  const pins = {
    scopeSha256: manifestSha256(scope),
    planSha256: manifestSha256(plan),
  };
  const fullRecord = {
    ...record,
    caseId,
    runIdHash: hash(`${runKey}-run`),
    scopeSha256: pins.scopeSha256,
  };
  const caseSha256 = manifestSha256(fullRecord);
  const run = {
    version: VERSION,
    runIdHash: fullRecord.runIdHash,
    scope,
    planSha256: pins.planSha256,
    cases: [
      {
        caseId,
        caseSha256,
        ...(fullRecord.status === "pass"
          ? {
              review: {
                reviewerIdHash: hash(`${runKey}-reviewer`),
                reviewedCaseSha256: caseSha256,
                candidateSha: scope.candidateSha,
                verdict: "approved",
                receipt: trace(`${runKey}-review-receipt`),
              },
            }
          : {}),
      },
    ],
  };
  return { bundle: { run, plan, cases: [fullRecord] }, pins };
}

// A "fail" record needs no business evidence at all: validateCase only runs
// validateTransport/validateBusiness/etc. for `status === "pass"`.
function failRecord({ runKey, stage, withCorrelation = false }) {
  const checkpointTrace = trace(`${runKey}-checkpoint`);
  return {
    version: VERSION,
    status: "fail",
    execution: {
      startedAt: "2026-12-14T00:00:00.000Z",
      endedAt: "2026-12-14T00:00:05.000Z",
      collectorIdHash: hash(`${runKey}-collector`),
      hostedExecution: trace(`${runKey}-execution`),
      correlation: withCorrelation
        ? {
            attemptIdHash: hash(`${runKey}-attempt`),
            callIdHash: hash(`${runKey}-call`),
            channelIdHash: hash(`${runKey}-channel`),
            workerSessionIdHash: hash(`${runKey}-worker`),
          }
        : { attemptIdHash: hash(`${runKey}-attempt`) },
      observed: {},
      checkpoints: [{ stage, atMs: 0, result: "fail", trace: checkpointTrace }],
    },
    failure: {
      firstFailedStage: stage,
      lastSuccessfulStage: null,
      trace: checkpointTrace,
    },
  };
}

function blockedRecord({ stage = "SIP_SIGNALING", reason = "missing_runner" }) {
  return {
    version: VERSION,
    status: "blocked",
    blocker: {
      stage,
      reason,
      unblockEvidence: trace(`${stage}-${reason}-unblock`),
    },
  };
}

// Builds a valid `pass` evidence record on the deterministic media path,
// which skips the live booking/dispatch/assessment obligations entirely but
// still exercises the full SIP/RTP/worker/provider transport contract.
function passRecord({ runKey }) {
  const callIdHash = hash(`${runKey}-call`);
  const channelIdHash = hash(`${runKey}-channel`);
  const bridgeIdHash = hash(`${runKey}-bridge`);
  const sessionIdHash = hash(`${runKey}-worker`);
  const providerSessionIdHash = hash(`${runKey}-provider`);
  const responseIdHash = hash(`${runKey}-response`);

  function wav(durationMs, sampleAt) {
    const samples = durationMs * 8;
    const bytes = Buffer.alloc(44 + samples * 2);
    bytes.write("RIFF", 0);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write("WAVEfmt ", 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(8_000, 24);
    bytes.writeUInt32LE(16_000, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write("data", 36);
    bytes.writeUInt32LE(samples * 2, 40);
    for (let index = 0; index < samples; index += 1) {
      bytes.writeInt16LE(sampleAt(index), 44 + index * 2);
    }
    return bytes;
  }
  const assistantSample = (index) =>
    index >= 160 && index < 320 ? 0 : index % 20 < 10 ? 988 : -988;
  const callerSample = (index) => {
    if (index >= 160 && index < 320) return 0;
    const volume = index < 400 * 8 ? 1_980 : 2_940;
    return index % 24 < 12 ? volume : -volume;
  };
  const track = (direction) => ({
    channelIdHash,
    source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
    wav:
      direction === "caller"
        ? artifact(wav(500, callerSample))
        : artifact(wav(400, assistantSample)),
    durationMs: direction === "caller" ? 500 : 400,
    silencePpm: direction === "caller" ? 40_000 : 50_000,
    clippedSamples: 0,
    packets: direction === "caller" ? 24 : 19,
    payloadBytes: direction === "caller" ? 3_840 : 3_040,
    payloadType: 0,
    ssrcHash: hash(`${runKey}-${direction}-ssrc`),
    firstSequence: 65_535,
    lastSequence: direction === "caller" ? 23 : 18,
    firstTimestamp: 4_294_967_136,
    lastTimestamp: direction === "caller" ? 3_680 : 2_880,
    lostPackets: 1,
    jitterUs: 200,
    trace: trace(`${runKey}-${direction}-packets`),
  });
  const providerEvent = (kind, atMs, details = {}) => ({
    sessionIdHash: providerSessionIdHash,
    kind,
    atMs,
    ...details,
  });
  const caller = track("caller");
  const assistant = track("assistant");
  const correlation = {
    attemptIdHash: hash(`${runKey}-attempt`),
    callIdHash,
    channelIdHash,
    workerSessionIdHash: sessionIdHash,
  };
  const observed = {
    sip: {
      callIdHash,
      source: "sip_ua",
      inviteMs: 0,
      answeredMs: 10,
      answerStatus: 200,
      endedMs: 900,
      hangupCause: 16,
      trace: trace(`${runKey}-sip`),
    },
    ari: {
      callIdHash,
      channelIdHash,
      bridgeIdHash,
      externalMediaIdHash: hash(`${runKey}-external`),
      source: "asterisk_ari",
      channelStartedMs: 5,
      bridgeJoinedMs: 12,
      externalMediaStartedMs: 11,
      channelEndedMs: 910,
      timeline: trace(`${runKey}-ari`),
    },
    worker: {
      callIdHash,
      channelIdHash,
      bridgeIdHash,
      sessionIdHash,
      source: "worker_main",
      readyMs: 20,
      trace: trace(`${runKey}-worker`),
    },
    media: {
      callIdHash,
      inputs: [
        {
          source: "synthetic_tts",
          wav: trace(`${runKey}-input`),
          transcoded: trace(`${runKey}-pcmu`),
          provenance: trace(`${runKey}-provenance`),
          encoding: "PCMU_8000_MONO_20MS",
          transcodeProfileSha256: hash(`${runKey}-transcode`),
        },
      ],
      caller,
      assistant,
      callerCaptureStartedMs: 20,
      assistantCaptureStartedMs: 102,
      assistantOutput: {
        providerSessionIdHash,
        responseIdHash,
        firstCapturedMs: 102,
        captureEndedMs: 162,
        pcmSha256: digestBytes(
          artifactBytes.get(assistant.wav.uri).subarray(44, 44 + 60 * 16),
        ),
        echoAssessment: "checked_non_echo",
        trace: trace(`${runKey}-output-alignment`),
      },
      firstAssistantAudioMs: 92,
      turnLatenciesMs: [61],
    },
    provider: {
      workerSessionIdHash: sessionIdHash,
      mode: "deterministic_media",
      provider: "deterministic",
      model: "fixture-model",
      region: "fixture-region",
      protocol: "fixture-protocol",
      fallback: false,
      events: [
        providerEvent("session_created", 21),
        providerEvent("input_delivered", 40, {
          inputDeliveryIdHash: hash(`${runKey}-ingress-delivery`),
          callerInput: {
            firstCapturedMs: 20,
            captureEndedMs: 40,
            workerIngressStartedMs: 40,
            pcmSha256: digestBytes(
              artifactBytes.get(caller.wav.uri).subarray(44, 44 + 20 * 16),
            ),
          },
        }),
        providerEvent("input_committed", 41, {
          inputDeliveryIdHash: hash(`${runKey}-ingress-delivery`),
        }),
        providerEvent("response_started", 82, { responseIdHash }),
        providerEvent("audio_delta", 92, { responseIdHash }),
        providerEvent("response_completed", 175, { responseIdHash }),
      ],
      timeline: trace(`${runKey}-provider`),
    },
    privacy: {
      piiRedacted: true,
      recording: "off",
      retentionPolicy: trace(`${runKey}-retention`),
      trace: trace(`${runKey}-redaction`),
    },
    cleanup: {
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
      trace: trace(`${runKey}-cleanup`),
    },
    usage: {
      providerSessions: 1,
      inputAudioMs: 60,
      outputAudioMs: 60,
      inputTokens: 10,
      outputTokens: 8,
      billedUsdMicros: 0,
      trace: trace(`${runKey}-usage`),
    },
  };
  observed.provider.events[1].inputDeliveryEvidence = artifact(
    manifestBytes(
      providerInputDeliveryProjection(observed, observed.provider.events[1]),
    ),
  );
  observed.provider.events.push(providerEvent("session_closed", 901));
  return {
    version: VERSION,
    status: "pass",
    evidenceLabel: MEDIA_ONLY,
    execution: {
      startedAt: "2026-12-14T00:10:00.000Z",
      endedAt: "2026-12-14T00:10:01.000Z",
      collectorIdHash: hash(`${runKey}-collector`),
      hostedExecution: trace(`${runKey}-execution`),
      correlation,
      observed,
      checkpoints: [
        {
          stage: "SIP_SIGNALING",
          atMs: 10,
          result: "pass",
          trace: trace(`${runKey}-sip-check`),
        },
      ],
    },
  };
}

function attempt({
  candidateSha,
  profile,
  evidenceClass,
  caseId,
  runKey,
  attemptedAt,
  record,
  remediation,
}) {
  const scope = buildScope({ candidateSha, profile, evidenceClass });
  const { bundle, pins } = buildBundle({ scope, caseId, runKey, record });
  return { candidateSha, profile, attemptedAt, bundle, pins, remediation };
}

test("deriveHarnessOutcome maps canonical status/stage onto the harness vocabulary", () => {
  assert.equal(deriveHarnessOutcome({ status: "pass" }), "success");
  assert.equal(deriveHarnessOutcome({ status: "not_run" }), "not_executed");
  assert.equal(deriveHarnessOutcome({ status: "blocked" }), "blocked");
  assert.equal(
    deriveHarnessOutcome({
      status: "fail",
      failure: { firstFailedStage: "SIP_SIGNALING" },
    }),
    "no_answer",
  );
  assert.equal(
    deriveHarnessOutcome({
      status: "fail",
      failure: { firstFailedStage: "RTP_INGRESS" },
    }),
    "no_audio",
  );
  assert.equal(
    deriveHarnessOutcome({
      status: "fail",
      failure: { firstFailedStage: "OUTPUT_AUDIO" },
    }),
    "no_audio",
  );
  assert.equal(
    deriveHarnessOutcome({
      status: "fail",
      failure: { firstFailedStage: "PROVIDER_AUDIO" },
    }),
    "timeout",
  );
  assert.equal(
    deriveHarnessOutcome({
      status: "fail",
      failure: { firstFailedStage: "WORKER_SESSION" },
    }),
    "timeout",
  );
  assert.equal(
    deriveHarnessOutcome({
      status: "fail",
      failure: { firstFailedStage: "TOOL_EXECUTION" },
    }),
    "failed",
  );
  for (const outcome of [
    "success",
    "no_answer",
    "no_audio",
    "timeout",
    "failed",
    "blocked",
    "not_executed",
  ]) {
    assert.ok(HARNESS_OUTCOMES.includes(outcome));
  }
});

test("retains a first timeout and a later success for the same candidate/profile/scope without erasing or overwriting history", () => {
  const first = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-attempt-1",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({ runKey: "va-l03-attempt-1", stage: "PROVIDER_AUDIO" }),
  });
  const second = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-attempt-2",
    attemptedAt: "2026-12-14T00:05:00.000Z",
    record: passRecord({ runKey: "va-l03-attempt-2" }),
  });

  const result = reconcileMilestoneEvidence(CASE_MAP, [first, second]);

  assert.equal(result.denominator, 3);
  assert.deepEqual(result.rejected, []);

  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(reconciled.attempts.length, 2, "both attempts must be retained");
  assert.equal(reconciled.attempts[0].underlyingStatus, "fail");
  assert.equal(reconciled.attempts[0].formalStatus, "failed");
  assert.equal(reconciled.attempts[0].harnessOutcome, "timeout");
  assert.equal(reconciled.attempts[1].underlyingStatus, "pass");
  assert.equal(reconciled.attempts[1].formalStatus, "passed");
  assert.equal(reconciled.attempts[1].harnessOutcome, "success");
  // The second pass must not overwrite or delete the first failure's record.
  assert.equal(reconciled.attempts[0].formalStatus, "failed");
  // A single candidate/profile/scope ran both attempts, so the case-level
  // formal status unambiguously mirrors that one scope's latest result.
  assert.equal(reconciled.byScope.length, 1);
  assert.equal(reconciled.formalStatus, "passed");

  const scope = reconciled.byScope[0];
  assert.equal(scope.latestFormalStatus, "passed");
  assert.equal(scope.needsRetest, false);
  // D3 telephony is still outstanding, and the pass itself was on the
  // deterministic media-only path (never a real live provider call): neither
  // on its own may be reported as the case's full acceptance.
  assert.equal(scope.fullyAccepted, false);
  assert.ok(scope.gaps.includes("media_only_pass_is_not_live_acceptance"));
  assert.ok(scope.gaps.includes("pending_d2_approval"));
  assert.ok(scope.gaps.includes("pending_d3_approval"));
  assert.deepEqual(reconciled.pendingApprovals.d3, [
    "carrier_pstn",
    "independent_evaluators",
  ]);

  // The denominator-wide count reflects this one scope's latest status; it
  // must not double count the same case as both a failed and a passed.
  assert.equal(result.counts.passed, 1);
  assert.equal(result.counts.failed, 0);
});

test("keeps each candidate SHA's own passed/failed status separate instead of letting a later or earlier SHA's result bleed across versions", () => {
  const passedOnA = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-sha-a-pass",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: passRecord({ runKey: "va-l03-sha-a-pass" }),
  });
  const failedOnB = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-sha-b-fail",
    attemptedAt: "2026-12-14T01:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-sha-b-fail",
      stage: "TOOL_EXECUTION",
    }),
  });

  // SHA A passed, then the later SHA B failed. B's fail must not overwrite
  // or hide A's own passed scope.
  const forward = reconcileMilestoneEvidence(CASE_MAP, [passedOnA, failedOnB]);
  const forwardCase = forward.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(forwardCase.byScope.length, 2);
  assert.equal(
    forwardCase.formalStatus,
    "per_scope",
    "a case attempted under two distinct candidate SHAs must not collapse to one status",
  );
  const forwardByCandidate = Object.fromEntries(
    forwardCase.byScope.map((scope) => [scope.candidateSha, scope]),
  );
  assert.equal(forwardByCandidate[CANDIDATE_A].latestFormalStatus, "passed");
  assert.equal(forwardByCandidate[CANDIDATE_B].latestFormalStatus, "failed");

  // Same two attempts, reversed arrival order: SHA B's earlier fail must not
  // let the later SHA A lend it a passed status, and SHA A's pass must not
  // be reported as if it resolved SHA B's own fail.
  const reversed = reconcileMilestoneEvidence(CASE_MAP, [failedOnB, passedOnA]);
  const reversedCase = reversed.cases.find(
    (entry) => entry.caseId === "VA-L03",
  );
  const reversedByCandidate = Object.fromEntries(
    reversedCase.byScope.map((scope) => [scope.candidateSha, scope]),
  );
  assert.equal(reversedByCandidate[CANDIDATE_A].latestFormalStatus, "passed");
  assert.equal(reversedByCandidate[CANDIDATE_B].latestFormalStatus, "failed");
  assert.equal(reversedCase.formalStatus, "per_scope");

  // The denominator-wide counts must not silently resolve the ambiguity
  // either, in any arrival order.
  assert.equal(forward.counts.per_scope, 1);
  assert.equal(forward.counts.passed, 0);
  assert.equal(forward.counts.failed, 0);
  assert.equal(reversed.counts.per_scope, 1);
  assert.equal(reversed.counts.passed, 0);
  assert.equal(reversed.counts.failed, 0);
});

test("preserves the full denominator for cases that have never been attempted", () => {
  const first = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-only",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({ runKey: "va-l03-only", stage: "SIP_SIGNALING" }),
  });
  const result = reconcileMilestoneEvidence(CASE_MAP, [first]);
  assert.equal(result.denominator, 3);
  const untouched = result.cases.find((entry) => entry.caseId === "VA-B04");
  assert.deepEqual(untouched.attempts, []);
  assert.deepEqual(untouched.byScope, []);
  assert.equal(untouched.formalStatus, "not_run");
  assert.equal(result.counts.not_run, 2);
});

test("flags missing owner, fix task, retest scope, correlation and pending remediation verification for an unremediated failure", () => {
  const first = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-unremediated",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({ runKey: "va-l03-unremediated", stage: "RTP_INGRESS" }),
  });
  const result = reconcileMilestoneEvidence(CASE_MAP, [first]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(reconciled.attempts[0].harnessOutcome, "no_audio");
  assert.deepEqual(
    [...reconciled.attempts[0].gaps].sort(),
    [
      "missing_deidentified_correlation",
      "missing_fix_task",
      "missing_owner",
      "missing_retest_scope",
      "pending_remediation_verification",
    ].sort(),
  );
  assert.equal(reconciled.byScope.length, 1);
  assert.deepEqual(
    [...reconciled.byScope[0].gaps].sort(),
    reconciled.attempts[0].gaps.slice().sort(),
  );
});

test("a remediation claim alone never clears a failure's gaps; only a later actually-passing attempt for the same case does", () => {
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-remediated",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-remediated",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    remediation: {
      "VA-L03": {
        owner: "VCS-JOURNEYQA-001",
        fixTaskId: "VOICE-E2E-FAULT-001",
        retestScope: ["VA-L03"],
      },
    },
  });

  // The claim is complete-shaped (real owner identity, a real task id, a
  // retest scope that actually names this case), but it is still only a
  // claim: no retest has actually happened yet, so the fail's gaps must say
  // so instead of reporting a clean [] just because the metadata is present.
  const withoutRetest = reconcileMilestoneEvidence(CASE_MAP, [failing]);
  const pending = withoutRetest.cases.find(
    (entry) => entry.caseId === "VA-L03",
  );
  assert.deepEqual(pending.attempts[0].gaps, [
    "pending_remediation_verification",
  ]);

  const retestedAndPassed = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-remediated-retest",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-l03-remediated-retest" }),
  });
  const withRetest = reconcileMilestoneEvidence(CASE_MAP, [
    failing,
    retestedAndPassed,
  ]);
  const resolved = withRetest.cases.find((entry) => entry.caseId === "VA-L03");
  // Once the fix task's own candidate SHA actually retested and passed, the
  // original failure's gap clears; the failure itself is still retained.
  assert.deepEqual(resolved.attempts[0].gaps, []);
  assert.equal(resolved.attempts[0].formalStatus, "failed");
  assert.equal(resolved.attempts.length, 2);
});

test("rejects a remediation claim that names an owner outside the canonical VCS-<TEAM>-001 identity or a retest scope that omits the failing case", () => {
  const wrongOwner = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-wrong-owner",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-wrong-owner",
      stage: "TOOL_EXECUTION",
    }),
    remediation: {
      "VA-L03": {
        owner: "not-a-vcs-owner",
        fixTaskId: "VOICE-E2E-FAULT-001",
        retestScope: ["VA-L03"],
      },
    },
  });
  const wrongScope = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-B04",
    runKey: "va-b04-wrong-scope",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-b04-wrong-scope",
      stage: "TOOL_EXECUTION",
    }),
    remediation: {
      "VA-B04": {
        owner: "VCS-JOURNEYQA-001",
        fixTaskId: "VOICE-E2E-FAULT-002",
        // Retest scope names a different case than the one that failed.
        retestScope: ["VA-L03"],
      },
    },
  });
  const result = reconcileMilestoneEvidence(CASE_MAP, [wrongOwner, wrongScope]);
  const l03 = result.cases.find((entry) => entry.caseId === "VA-L03");
  const b04 = result.cases.find((entry) => entry.caseId === "VA-B04");
  assert.ok(l03.attempts[0].gaps.includes("missing_owner"));
  assert.ok(b04.attempts[0].gaps.includes("missing_retest_scope"));
});

test("blocked results without remediation still report missing accountability", () => {
  const blocked = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-S03",
    runKey: "va-s03-blocked",
    attemptedAt: "2026-12-14T01:00:00.000Z",
    record: blockedRecord({}),
  });
  const result = reconcileMilestoneEvidence(CASE_MAP, [blocked]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-S03");
  assert.equal(reconciled.attempts.length, 1);
  assert.equal(reconciled.attempts[0].underlyingStatus, "blocked");
  assert.equal(reconciled.attempts[0].formalStatus, "blocked");
  assert.equal(reconciled.attempts[0].harnessOutcome, "blocked");
  assert.equal(reconciled.attempts[0].blockerReason, "missing_runner");
  assert.ok(reconciled.attempts[0].gaps.includes("missing_owner"));
  assert.ok(reconciled.attempts[0].gaps.includes("missing_fix_task"));
  assert.ok(reconciled.attempts[0].gaps.includes("missing_retest_scope"));
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
  );
  assert.equal(reconciled.byScope.length, 1);
  assert.equal(reconciled.byScope[0].needsRetest, true);
  assert.equal(reconciled.formalStatus, "blocked");
});

test("lists different candidates and profiles separately instead of merging them", () => {
  const liveAttempt = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-live-fail",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: failRecord({ runKey: "va-l03-live-fail", stage: "AUTHORIZATION" }),
  });
  const mediaAttempt = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-media-fail",
    attemptedAt: "2026-12-14T02:01:00.000Z",
    record: failRecord({ runKey: "va-l03-media-fail", stage: "AUTHORIZATION" }),
  });
  const result = reconcileMilestoneEvidence(CASE_MAP, [
    liveAttempt,
    mediaAttempt,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(reconciled.attempts.length, 2);
  const byCandidate = Object.fromEntries(
    reconciled.attempts.map((entry) => [entry.candidateSha, entry]),
  );
  assert.equal(byCandidate[CANDIDATE_A].profile, PROFILE_LIVE);
  assert.equal(byCandidate[CANDIDATE_B].profile, PROFILE_MEDIA);
  assert.notEqual(
    byCandidate[CANDIDATE_A].scopeSha256,
    byCandidate[CANDIDATE_B].scopeSha256,
  );
  assert.equal(reconciled.byScope.length, 2);
  assert.equal(reconciled.formalStatus, "per_scope");
});

test("rejects a case id outside the declared milestone denominator instead of silently absorbing it", () => {
  const outside = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A01",
    runKey: "va-a01-outside",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({ runKey: "va-a01-outside", stage: "TOOL_SELECTION" }),
  });
  const result = reconcileMilestoneEvidence(CASE_MAP, [outside]);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, "case_outside_milestone_denominator");
  assert.ok(!result.cases.some((entry) => entry.caseId === "VA-A01"));
});

test("rejects a resubmitted run and a misbound candidate instead of inflating counts", () => {
  const original = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-B04",
    runKey: "va-b04-dup",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({ runKey: "va-b04-dup", stage: "DISPATCH" }),
  });
  const resubmitted = {
    ...original,
    attemptedAt: "2026-12-14T00:10:00.000Z",
  };
  const misbound = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-B04",
    runKey: "va-b04-misbound",
    attemptedAt: "2026-12-14T00:20:00.000Z",
    record: failRecord({ runKey: "va-b04-misbound", stage: "DISPATCH" }),
  });
  misbound.candidateSha = CANDIDATE_B;

  const result = reconcileMilestoneEvidence(CASE_MAP, [
    original,
    resubmitted,
    misbound,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-B04");
  assert.equal(
    reconciled.attempts.length,
    1,
    "the resubmitted run must not be counted again",
  );
  assert.equal(result.rejected.length, 2);
  assert.deepEqual(
    result.rejected.map((entry) => entry.code).sort(),
    ["candidate_misbound", "duplicate_run"].sort(),
  );
});

test("rejects an out-of-order or duplicate attempt timestamp for the same case/candidate/profile", () => {
  const first = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-B04",
    runKey: "va-b04-ooo-1",
    attemptedAt: "2026-12-14T03:00:00.000Z",
    record: failRecord({ runKey: "va-b04-ooo-1", stage: "GEO_RESOLUTION" }),
  });
  const second = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-B04",
    runKey: "va-b04-ooo-2",
    attemptedAt: "2026-12-14T02:59:00.000Z",
    record: failRecord({ runKey: "va-b04-ooo-2", stage: "GEO_RESOLUTION" }),
  });
  const result = reconcileMilestoneEvidence(CASE_MAP, [first, second]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-B04");
  assert.equal(reconciled.attempts.length, 1);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, "duplicate_or_out_of_order_attempt");
});

test("rejects evidence that fails the validateBundle contract instead of trusting schema-shaped JSON", () => {
  const good = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-tamper-base",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({ runKey: "va-l03-tamper-base", stage: "COST_BUDGET" }),
  });
  // Mutate the sealed record after its digest was computed, without
  // resealing. validateBundle must still catch this through validateCase's
  // digest check even though the JSON is otherwise schema-shaped.
  const tampered = structuredClone(good);
  tampered.bundle.cases[0].failure.firstFailedStage = "DATA_PRIVACY";

  const result = reconcileMilestoneEvidence(CASE_MAP, [tampered]);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, "case_digest_mismatch");
  assert.ok(
    !result.cases.some(
      (entry) => entry.caseId === "VA-L03" && entry.attempts.length > 0,
    ),
  );
});

test("rejects malformed top-level inputs instead of running with a wrong contract", () => {
  assert.throws(() => reconcileMilestoneEvidence(null, []), {
    code: "invalid_case_map",
  });
  assert.throws(() => reconcileMilestoneEvidence(CASE_MAP, "not-an-array"), {
    code: "invalid_attempts_list",
  });
  assert.throws(
    () =>
      reconcileMilestoneEvidence(
        {
          cases: [
            caseMapEntry("VA-L03", "VA-L"),
            caseMapEntry("VA-L03", "VA-L"),
          ],
        },
        [],
      ),
    { code: "duplicate_case_id" },
  );
});

test("reconciles against the real 86-case milestone denominator from loadCaseMap(), preserving the documented 77 D2 / 9 non-D2 split", () => {
  const caseMap = loadCaseMap();
  const result = reconcileMilestoneEvidence(caseMap, []);

  // The denominator is the real 86-case manifest, not a synthetic subset; an
  // implementation that only ever exercised a hand-built 3-case fixture
  // could silently narrow this without any test here catching it.
  assert.equal(result.denominator, 86);
  assert.equal(caseMap.cases.length, 86);

  const d2Required = result.cases.filter((entry) => entry.requiresD2Report);
  const notApplicable = result.cases.filter(
    (entry) => entry.formalStatus === "not_applicable",
  );
  // docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md §4:
  // 77 + 6 + 1 + 2 = 86. The 9 non-D2 cases are out of scope for this D2
  // audio-simulation report and must read `not_applicable`, never `not_run`
  // (which would wrongly imply this harness still owes them an attempt).
  assert.equal(d2Required.length, 77);
  assert.equal(notApplicable.length, 9);
  for (const entry of notApplicable) {
    assert.equal(entry.requiresD2Report, false);
    assert.equal(entry.byScope.length, 0);
    assert.deepEqual(entry.attempts, []);
  }
  const d1OnlyIds = notApplicable
    .filter((entry) =>
      entry.requiredEvidenceLevels.every(
        (level) => level === "D1_contract_unit" || level === "D1_real_db",
      ),
    )
    .map((entry) => entry.caseId)
    .sort();
  assert.deepEqual(d1OnlyIds, [
    "VA-A03",
    "VA-A06",
    "VA-R02",
    "VA-R04",
    "VA-R07",
    "VA-R08",
  ]);
  const d3OnlyIds = notApplicable
    .filter((entry) =>
      entry.requiredEvidenceLevels.includes("D3_live_telephony_pstn"),
    )
    .map((entry) => entry.caseId);
  assert.deepEqual(d3OnlyIds, ["VA-M05"]);
  const d4OnlyIds = notApplicable
    .filter((entry) =>
      entry.requiredEvidenceLevels.includes("D4_pilot_cutover"),
    )
    .map((entry) => entry.caseId)
    .sort();
  assert.deepEqual(d4OnlyIds, ["VA-A07", "VA-A08"]);

  // With zero attempts submitted, every in-scope D2 case is `not_run` (owed
  // an attempt) and every out-of-scope case is `not_applicable`; neither
  // bucket is silently collapsed into the other or into a false pass.
  assert.equal(result.counts.not_run, 77);
  assert.equal(result.counts.not_applicable, 9);
  assert.equal(result.counts.passed, 0);
  assert.equal(result.counts.failed, 0);
  assert.equal(result.counts.blocked, 0);
  assert.equal(result.counts.per_scope, 0);
  assert.deepEqual(
    [...FORMAL_STATUSES].sort(),
    ["blocked", "failed", "not_applicable", "not_run", "passed"].sort(),
  );
});

test("a media-only deterministic pass is never reported as full D2 acceptance, even once every unverified approval is already cleared", () => {
  const clearedApprovalsCaseMap = {
    cases: [
      {
        case_id: "VA-L03",
        group: "VA-L",
        full_acceptance_owner: "VCS-JOURNEYQA-001",
        required_evidence_levels: [
          "D1_contract_unit",
          "D2_formal_composition_live_provider",
        ],
        unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
      },
    ],
  };
  const mediaPass = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-cleared-approvals-media-pass",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: passRecord({ runKey: "va-l03-cleared-approvals-media-pass" }),
  });
  // Claiming artifact verification must not matter either: it is the
  // deterministic/media-only evidence class itself that can never stand in
  // for a real live-provider D2 call, regardless of what else is claimed.
  mediaPass.artifactsVerified = true;

  const result = reconcileMilestoneEvidence(clearedApprovalsCaseMap, [
    mediaPass,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  const scope = reconciled.byScope[0];
  assert.equal(scope.latestFormalStatus, "passed");
  assert.equal(
    scope.fullyAccepted,
    false,
    "a media-only pass must never be laundered into full D2 acceptance",
  );
  assert.deepEqual(scope.gaps, ["media_only_pass_is_not_live_acceptance"]);
});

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
import {
  deriveHarnessOutcome,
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

test("retains a first timeout and a later success for the same case without erasing or overwriting history", () => {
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
  assert.equal(reconciled.attempts[0].formalStatus, "fail");
  assert.equal(reconciled.attempts[0].harnessOutcome, "timeout");
  assert.equal(reconciled.attempts[1].formalStatus, "pass");
  assert.equal(reconciled.attempts[1].harnessOutcome, "success");
  // The second pass must not overwrite or delete the first failure's record.
  assert.equal(reconciled.attempts[0].formalStatus, "fail");

  assert.equal(reconciled.everPassed, true);
  assert.equal(reconciled.latestFormalStatus, "pass");
  assert.equal(reconciled.needsRetest, false);
  // D3 telephony is still outstanding even though D2 passed: a D2 pass must
  // not be reported as the case's full acceptance.
  assert.equal(reconciled.fullyAccepted, false);
  assert.deepEqual(reconciled.pendingApprovals.d3, [
    "carrier_pstn",
    "independent_evaluators",
  ]);

  // The denominator-wide count reflects the latest status only; it must not
  // double count the same case as both a fail and a pass.
  assert.equal(result.counts.pass, 1);
  assert.equal(result.counts.fail, 0);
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
  assert.equal(untouched.latestFormalStatus, "not_run");
  assert.equal(untouched.latestHarnessOutcome, "not_executed");
  assert.equal(untouched.needsRetest, true);
  assert.equal(result.counts.not_run, 2);
});

test("flags missing owner, fix task, retest scope and correlation for an unremediated failure", () => {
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
    ].sort(),
  );
  assert.deepEqual(
    [...reconciled.gaps].sort(),
    reconciled.attempts[0].gaps.slice().sort(),
  );
});

test("clears correlation and remediation gaps when both are actually supplied", () => {
  const first = attempt({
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
  const result = reconcileMilestoneEvidence(CASE_MAP, [first]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.deepEqual(reconciled.attempts[0].gaps, []);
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
  assert.equal(reconciled.attempts[0].formalStatus, "blocked");
  assert.equal(reconciled.attempts[0].harnessOutcome, "blocked");
  assert.equal(reconciled.attempts[0].blockerReason, "missing_runner");
  assert.ok(reconciled.attempts[0].gaps.includes("missing_owner"));
  assert.ok(reconciled.attempts[0].gaps.includes("missing_fix_task"));
  assert.ok(reconciled.attempts[0].gaps.includes("missing_retest_scope"));
  assert.equal(reconciled.needsRetest, true);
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

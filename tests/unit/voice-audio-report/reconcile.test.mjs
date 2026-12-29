import assert from "node:assert/strict";
import { test } from "node:test";
import { transcodeWavToPcmu } from "../../fixtures/voice-audio-e2e/wav.mjs";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureFor,
  fixtureSha256,
  LIVE,
  manifestBytes,
  manifestSha256,
  providerInputDeliveryProjection,
  STAGES,
  VERSION,
} from "../../e2e/voice-audio/evidence/format.mjs";
import { validateBundle } from "../../e2e/voice-audio/evidence/validate.mjs";
import { loadCaseMap } from "../../e2e/voice-audio/case-map/case-map.mjs";
import {
  deriveFormalStatus,
  deriveHarnessOutcome,
  FORMAL_STATUSES,
  HARNESS_OUTCOMES,
  reconcileMilestoneEvidence,
  reconcileMilestoneEvidenceForTesting,
  verifyAttemptArtifacts,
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

// A real `loadCaseMap()` caseMap always carries a self-describing `coverage`
// (total_cases/group_counts/evidence_level_counts) computed from its own
// `cases`. `reconcileMilestoneEvidence` cross-checks this coverage against
// the actual `cases` array it is given, specifically so a caller can never
// narrow the milestone's true denominator (e.g. slicing `cases` without
// updating `coverage`) without the function catching it. These helpers build
// a correctly-shaped, self-consistent synthetic caseMap the same way a real
// caller would, instead of hand-writing coverage numbers that could drift
// from the `cases` array they describe.
function caseMapCoverage(cases) {
  const group_counts = {};
  const evidence_level_counts = {};
  for (const entry of cases) {
    group_counts[entry.group] = (group_counts[entry.group] ?? 0) + 1;
    for (const level of entry.required_evidence_levels) {
      evidence_level_counts[level] = (evidence_level_counts[level] ?? 0) + 1;
    }
  }
  return { total_cases: cases.length, group_counts, evidence_level_counts };
}
function caseMap(cases) {
  return { cases, coverage: caseMapCoverage(cases) };
}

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

const CASE_MAP = caseMap([
  caseMapEntry("VA-L03", "VA-L"),
  caseMapEntry("VA-B04", "VA-B"),
  caseMapEntry("VA-S03", "VA-S"),
]);

// `scopeSeed` lets a test pin two *different* `scopeSha256` values under the
// exact same `candidateSha`/`profile`/`evidenceClass` -- simulating two
// distinct data/config pinned scopes (e.g. two separate retest runs), which
// otherwise this helper always collapses to the one deterministic scope. It
// only salts the data/config hash inputs, never any field another fixture
// (e.g. `livePassRecord`'s `db.namespaceHash`) cross-checks against, so the
// rest of the bundle contract stays unaffected.
function buildScope({ candidateSha, profile, evidenceClass, scopeSeed = "" }) {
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
    dataSha256: hash(`${candidateSha}-${profile}-data${scopeSeed}`),
    configSha256: hash(`${candidateSha}-${profile}-config${scopeSeed}`),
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

function observedUsage(runKey, billedUsdMicros) {
  return {
    providerSessions: 1,
    inputAudioMs: 60,
    outputAudioMs: 60,
    inputTokens: 10,
    outputTokens: 8,
    billedUsdMicros,
    trace: trace(`${runKey}-usage`),
  };
}

// Builds a valid `pass` evidence record on the deterministic media path,
// which skips the live booking/dispatch/assessment obligations entirely but
// still exercises the full SIP/RTP/worker/provider transport contract. Per
// docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md §7, this
// evidence class never counts as a real D2 provider pass; it only ever
// proves the media/component path, so every test below that reconciles it
// against a case that owes this report a D2 run expects `not_run`, not
// `passed`.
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
  const sourceWav = wav(467, callerSample);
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
          wav: artifact(sourceWav),
          transcoded: artifact(transcodeWavToPcmu(sourceWav).bytes),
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
    usage: observedUsage(runKey, 0),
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
    evidenceLabel: DETERMINISTIC,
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

// A genuine formal LIVE pass: the real transport/correlation evidence from
// `passRecord`, plus the additional obligations `validateBundle` only
// requires once `scope.evidenceClass === LIVE` (empty-but-present API/DB/
// confirmation evidence, and case assertions/independent-reviewer sign-off
// covering this exact case's own real fixture keys). `evidenceLabel: LIVE`
// is never just a label swap on an otherwise media-only bundle; a reviewer
// re-deriving `reconcile.mjs`'s behavior from this fixture should see every
// field `deriveFormalStatus`/`withRetestVerification` actually depend on.
function livePassRecord({ runKey, caseId, candidateSha, profile }) {
  const base = passRecord({ runKey });
  const fixture = fixtureFor(caseId);
  const assertionKeyList = [
    ...fixture.critical_evidence_keys,
    ...fixture.negative_cases.map((_, index) => `negative_${index + 1}`),
  ];
  const assistantWavSha256 = base.execution.observed.media.assistant.wav.sha256;
  const workerSessionIdHash = base.execution.observed.worker.sessionIdHash;
  return {
    ...base,
    evidenceLabel: LIVE,
    execution: {
      ...base.execution,
      observed: {
        ...base.execution.observed,
        provider: {
          ...base.execution.observed.provider,
          mode: "native_live",
          provider: "openai_realtime",
        },
        tools: [],
        confirmations: [],
        db: {
          namespaceHash: hash(`${candidateSha}-${profile}-namespace`),
          workerSessionIdHash,
          source: "formal_postgres_postgis",
          migrationSha256: hash(`${candidateSha}-${profile}-migration`),
          receipts: [],
          unexpectedWrites: 0,
          readback: trace(`${runKey}-db-readback`),
        },
      },
    },
    assertions: assertionKeyList.map((key) => ({
      key,
      result: "pass",
      trace: trace(`${runKey}-assertion-${key}`),
    })),
    semanticReviews: [
      {
        raterIdHash: hash(`${runKey}-rater`),
        method: "independent_human",
        verdict: "pass",
        assistantWavSha256,
        assessment: trace(`${runKey}-assessment`),
      },
    ],
  };
}

const FAULT_TASK = "VOICE-E2E-FAULT-001";

function faultClaim(...retestScope) {
  return {
    layer: "harness",
    owner: FAULT_TASK,
    fixTaskId: FAULT_TASK,
    retestScope,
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
  claim,
  retestOf,
  scopeSeed,
}) {
  const scope = buildScope({ candidateSha, profile, evidenceClass, scopeSeed });
  const { bundle, pins } = buildBundle({ scope, caseId, runKey, record });
  return {
    candidateSha,
    profile,
    attemptedAt,
    bundle,
    pins,
    remediation: claim
      ? { [caseId]: { caseSha256: bundle.run.cases[0].caseSha256, ...claim } }
      : undefined,
    retestOf,
  };
}

// Hand-assembles an `artifactVerification`-shaped object purely from this
// attempt's own public bundle JSON -- every field (including `runSha256`/
// `scopeSha256`/`planSha256`) matches exactly what a genuine call would
// have produced, the same way a caller that never resolved or hashed a
// single artifact byte could replicate them. `reconcile.mjs` tracks
// genuineness by *object identity* against its own `verifyAttemptArtifacts`
// (see that function's doc comment), never by matching this shape, so a
// value built by this helper is always rejected however internally
// consistent its numbers are. It exists only to exercise that negative
// path; it is never a stand-in for a real `verifyBundleArtifacts` run.
function forgedArtifactVerificationFor(attemptValue, overrides = {}) {
  const summary = validateBundle(attemptValue.bundle, attemptValue.pins);
  return {
    runSha256: summary.runSha256,
    scopeSha256: summary.scopeSha256,
    planSha256: summary.planSha256,
    livePasses: summary.structuralLivePasses,
    budgetVerified: summary.budgetVerified,
    verifiedArtifactCount: 0,
    ...overrides,
  };
}

// The only way to obtain an `artifactVerification` value `reconcile.mjs`
// actually accepts: genuinely call its own exported `verifyAttemptArtifacts`,
// which calls `evidence/store.mjs`'s real `verifyBundleArtifacts` and
// performs the real byte-level hash/PCM/echo checks -- resolved entirely
// from this file's own in-memory synthetic `artifactBytes` map (no
// filesystem, network or service access).
async function genuineArtifactVerificationFor(attemptValue) {
  return verifyAttemptArtifacts(
    attemptValue.bundle,
    attemptValue.pins,
    async (uri) => artifactBytes.get(uri),
  );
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

test("deriveFormalStatus only credits a real live-provider pass as formally passed; a media-only pass on a case that owes a D2 report stays not_run", () => {
  const livePass = { status: "pass", evidenceLabel: LIVE };
  const mediaPass = { status: "pass", evidenceLabel: DETERMINISTIC };
  assert.equal(deriveFormalStatus(livePass, true), "passed");
  assert.equal(deriveFormalStatus(mediaPass, true), "not_run");
  // A case outside the D2 obligation has nothing to gate the pass on here;
  // its true `not_applicable` status is decided at the case level instead,
  // not by this per-attempt mapping.
  assert.equal(deriveFormalStatus(mediaPass, false), "passed");
  assert.equal(deriveFormalStatus(livePass, false), "passed");
  assert.equal(deriveFormalStatus({ status: "fail" }, true), "failed");
  assert.equal(deriveFormalStatus({ status: "blocked" }, true), "blocked");
  assert.equal(deriveFormalStatus({ status: "not_run" }, true), "not_run");
  assert.deepEqual(
    [...FORMAL_STATUSES].sort(),
    ["blocked", "failed", "not_applicable", "not_run", "passed"].sort(),
  );
});

test("retains a first timeout and a later media-only run for the same candidate/profile/scope without erasing history, and never credits the media-only run as a formal D2 pass", () => {
  const first = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-attempt-1",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-attempt-1",
      stage: "PROVIDER_AUDIO",
      withCorrelation: true,
    }),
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

  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
    first,
    second,
  ]);

  assert.equal(result.denominator, 3);
  assert.deepEqual(result.rejected, []);

  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(reconciled.attempts.length, 2, "both attempts must be retained");
  assert.equal(reconciled.attempts[0].underlyingStatus, "fail");
  assert.equal(reconciled.attempts[0].formalStatus, "failed");
  assert.equal(reconciled.attempts[0].harnessOutcome, "timeout");
  assert.equal(reconciled.attempts[0].firstFailedStage, "PROVIDER_AUDIO");
  assert.equal(reconciled.attempts[0].lastSuccessfulStage, null);
  assert.equal(
    reconciled.attempts[0].correlation?.callIdHash,
    first.bundle.cases[0].execution.correlation.callIdHash,
  );
  for (const [index, input] of [first, second].entries()) {
    const entry = reconciled.attempts[index];
    assert.equal(entry.runIdHash, input.bundle.run.runIdHash);
    assert.deepEqual(
      entry.correlation,
      input.bundle.cases[0].execution.correlation,
    );
    assert.ok(!entry.gaps.includes("missing_deidentified_correlation"));
  }
  assert.equal(reconciled.attempts[1].underlyingStatus, "pass");
  assert.equal(reconciled.attempts[1].harnessOutcome, "success");
  // The second attempt technically succeeded on the media-only path, but a
  // case that owes this report a D2 run can never formally pass on
  // media-only evidence: it still reads not_run, distinct from the
  // underlying harness outcome which correctly stays "success".
  assert.equal(reconciled.attempts[1].formalStatus, "not_run");
  // The second attempt must not overwrite or delete the first failure's
  // own record.
  assert.equal(reconciled.attempts[0].formalStatus, "failed");
  // A single candidate/profile/scope ran both attempts, so the case-level
  // formal status unambiguously mirrors that one scope's latest result.
  assert.equal(reconciled.byScope.length, 1);
  assert.equal(reconciled.formalStatus, "not_run");

  const scope = reconciled.byScope[0];
  assert.equal(scope.latestFormalStatus, "not_run");
  assert.equal(scope.needsRetest, true);
  // D3 telephony is still outstanding, and the pass itself was on the
  // deterministic media-only path (never a real live provider call): neither
  // on its own may be reported as the case's full acceptance.
  assert.equal(scope.fullyAccepted, false);
  assert.ok(scope.gaps.includes("media_only_pass_is_not_live_acceptance"));
  assert.ok(scope.gaps.includes("missing_verified_artifacts"));
  assert.ok(scope.gaps.includes("pending_d2_approval"));
  assert.ok(scope.gaps.includes("pending_d3_approval"));
  assert.deepEqual(reconciled.pendingApprovals.d3, [
    "carrier_pstn",
    "independent_evaluators",
  ]);

  // The denominator-wide count reflects this one scope's latest status; a
  // media-only run must never inflate the formal passed count.
  assert.equal(result.counts.passed, 0);
  assert.equal(result.counts.failed, 0);
  assert.equal(result.counts.not_run, 3);

  // The per-scope report carries its own full 3-case denominator: the two
  // untouched cases read not_run under this exact scope too.
  assert.equal(result.scopeReports.length, 1);
  assert.equal(result.scopeReports[0].denominator, 3);
  assert.equal(result.scopeReports[0].counts.not_run, 3);
});

function appendCase({ bundle, pins }, caseId, record, runKey) {
  const { bundle: other } = buildBundle({
    scope: bundle.run.scope,
    caseId,
    record,
    runKey,
  });
  bundle.plan.cases.push(other.plan.cases[0]);
  bundle.run.cases.push(other.run.cases[0]);
  bundle.cases.push(other.cases[0]);
  pins.planSha256 = manifestSha256(bundle.plan);
  bundle.run.planSha256 = pins.planSha256;
}

function costAttempt({
  runKey,
  amounts,
  caseIds = ["VA-L03", "VA-B04"],
  candidateSha = CANDIDATE_A,
  profile = PROFILE_LIVE,
  scopeSeed,
  attemptedAt = "2026-12-14T00:00:00.000Z",
  stage = "PROVIDER_AUDIO",
}) {
  const records = amounts.map((amount, index) => {
    const caseId = caseIds[index];
    const key = `${runKey}-${caseId}`;
    const record = failRecord({ runKey: key, stage });
    if (amount !== null) {
      record.execution.observed.usage = observedUsage(key, amount);
    }
    return { caseId, record };
  });
  const input = attempt({
    ...records[0],
    runKey,
    candidateSha,
    profile,
    evidenceClass: LIVE,
    scopeSeed,
    attemptedAt,
  });
  for (const { caseId, record } of records.slice(1)) {
    appendCase(input, caseId, record, runKey);
  }
  return input;
}

test("an immediate failure in any evidence stage has no previous success", () => {
  assert.equal(STAGES.length, 17);
  const inputs = STAGES.map((stage, index) =>
    costAttempt({
      stage,
      runKey: `immediate-${stage}`,
      amounts: [index],
      attemptedAt: `2026-12-14T00:00:${String(index).padStart(2, "0")}.000Z`,
    }),
  );
  const report = reconcileMilestoneEvidence(loadCaseMap(), inputs);
  assert.deepEqual(report.rejected, []);
  const result = report.cases.find((item) => item.caseId === "VA-L03");
  assert.equal(result.attempts.length, STAGES.length);
  for (const [index, entry] of result.attempts.entries()) {
    const record = inputs[index].bundle.cases[0];
    assert.equal(entry.firstFailedStage, STAGES[index]);
    assert.equal(entry.firstFailedTraceSha256, record.failure.trace.sha256);
    assert.equal(entry.lastSuccessfulStage, null);
    assert.equal(entry.lastSuccessfulTraceSha256, null);
    assert.equal(entry.formalStatus, "failed");
    assert.equal(entry.harnessOutcome, deriveHarnessOutcome(record));
    assert.equal(entry.artifactsVerified, false);
    assert.ok(entry.gaps.includes("pending_remediation_verification"));
  }
  assert.equal(result.byScope[0].needsRetest, true);
  const [scope] = report.scopeReports;
  assert.equal(scope.denominator, 86);
  assert.deepEqual(
    scope.runCosts.map((cost) => cost.billedUsdMicros),
    STAGES.map((_, i) => i),
  );
});

test("a blocker stays distinct from an execution's failure checkpoints", () => {
  const input = costAttempt({ runKey: "blocked", amounts: [11, 22] });
  const { bundle } = input;
  const [failed, stopped] = bundle.cases;
  delete stopped.failure;
  stopped.execution.checkpoints[0].result = "pass";
  for (const [index, record] of bundle.cases.entries()) {
    Object.assign(record, blockedRecord({ stage: "DATA_PRIVACY" }));
    bundle.run.cases[index].caseSha256 = manifestSha256(record);
  }
  const report = reconcileMilestoneEvidence(loadCaseMap(), [input]);
  assert.deepEqual(report.rejected, []);
  for (const record of [failed, stopped]) {
    const [entry] = report.cases.find(
      (item) => item.caseId === record.caseId,
    ).attempts;
    assert.equal(entry.harnessOutcome, "blocked");
    assert.equal(entry.blockerStage, "DATA_PRIVACY");
    assert.equal(
      entry.firstFailedStage,
      record === failed ? "PROVIDER_AUDIO" : null,
    );
    assert.equal(
      entry.firstFailedTraceSha256,
      record === failed ? failed.failure.trace.sha256 : null,
    );
    assert.equal(entry.lastSuccessfulStage, null);
    assert.equal(entry.lastSuccessfulTraceSha256, null);
  }
});

test("a mismatched failure trace in the second case rejects the entire run before charging it", () => {
  const corrected = costAttempt({ runKey: "trace-retry", amounts: [11, 22] });
  const invalid = structuredClone(corrected);
  const record = invalid.bundle.cases[1];
  record.failure.trace = invalid.bundle.cases[0].failure.trace;
  // Re-pin the record so the original attribution check sees the mismatch.
  invalid.bundle.run.cases[1].caseSha256 = manifestSha256(record);
  const map = loadCaseMap();
  const { rejected, ...report } = reconcileMilestoneEvidence(map, [
    invalid,
    corrected,
  ]);
  assert.deepEqual(rejected, [
    {
      index: 0,
      candidateSha: null,
      profile: null,
      path: "cases[1]",
      code: "failure_attribution_mismatch",
    },
  ]);
  assert.deepEqual(
    { ...report, rejected: [] },
    reconcileMilestoneEvidence(map, [corrected]),
  );
  assert.deepEqual(
    report.scopeReports[0].runCosts.map((cost) => cost.billedUsdMicros),
    [33],
  );
  for (const { caseId, failure } of corrected.bundle.cases) {
    const [entry] = report.cases.find(
      (item) => item.caseId === caseId,
    ).attempts;
    assert.equal(entry.firstFailedTraceSha256, failure.trace.sha256);
    assert.equal(entry.lastSuccessfulTraceSha256, null);
  }
});

test("the formal report lists a shared run cost once for two cases", () => {
  const input = costAttempt({ runKey: "shared-cost", amounts: [70, 30] });
  const report = reconcileMilestoneEvidence(loadCaseMap(), [input]);
  assert.deepEqual(report.rejected, []);
  assert.equal(report.denominator, 86);
  const { runIdHash } = input.bundle.run;
  for (const { caseId } of input.bundle.cases) {
    const [entry] = report.cases.find((c) => c.caseId === caseId).attempts;
    assert.equal(entry.runIdHash, runIdHash);
    assert.equal(entry.bundleSummary.budgetVerified, true);
  }
  assert.deepEqual(report.scopeReports[0].runCosts, [
    {
      runIdHash,
      attemptedAt: input.attemptedAt,
      billedUsdMicros: 100,
      costCeilingUsdMicros: 200,
      casesWithUnverifiedUsage: 0,
      budgetExceeded: false,
      budgetVerified: true,
    },
  ]);
});

test("run costs distinguish a verified zero, missing usage, a subtotal and the exact ceiling", () => {
  const zero = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "zero",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: passRecord({ runKey: "zero" }),
  });
  const missing = costAttempt({ runKey: "missing", amounts: [null, null] });
  const partial = costAttempt({
    runKey: "partial",
    amounts: [31, null],
    attemptedAt: "2026-12-14T00:01:00.000Z",
  });
  const live = {
    runKey: "limit",
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    caseId: "VA-L03",
  };
  const record = livePassRecord(live);
  record.execution.observed.usage.billedUsdMicros = 200;
  const limit = attempt({
    ...live,
    record,
    evidenceClass: LIVE,
    attemptedAt: "2026-12-14T00:02:00.000Z",
  });
  const result = reconcileMilestoneEvidence(loadCaseMap(), [
    zero,
    missing,
    partial,
    limit,
  ]);
  assert.deepEqual(result.rejected, []);
  assert.equal(result.scopeReports.length, 2);
  for (const [
    input,
    billedUsdMicros,
    costCeilingUsdMicros,
    casesWithUnverifiedUsage,
    budgetVerified,
  ] of [
    [zero, 0, 0, 0, true],
    [missing, 0, 200, 2, false],
    [partial, 31, 200, 1, false],
    [limit, 200, 200, 0, true],
  ]) {
    const scope = result.scopeReports.find(
      (s) => s.scopeSha256 === input.pins.scopeSha256,
    );
    const { runIdHash } = input.bundle.run;
    assert.deepEqual(
      scope.runCosts.find((c) => c.runIdHash === runIdHash),
      {
        runIdHash,
        attemptedAt: input.attemptedAt,
        billedUsdMicros,
        costCeilingUsdMicros,
        casesWithUnverifiedUsage,
        budgetExceeded: false,
        budgetVerified,
      },
    );
  }
});

test("over-budget runs retain COST_BUDGET failure or blocker evidence", () => {
  const failed = costAttempt({
    runKey: "over",
    amounts: [201],
    stage: "COST_BUDGET",
  });
  const blocked = costAttempt({
    runKey: "stopped",
    amounts: [210],
    attemptedAt: "2026-12-14T00:01:00.000Z",
  });
  appendCase(
    blocked,
    "VA-B04",
    blockedRecord({
      stage: "COST_BUDGET",
      reason: "budget_exhausted",
    }),
    "stopped",
  );
  const report = reconcileMilestoneEvidence(loadCaseMap(), [failed, blocked]);
  assert.deepEqual(report.rejected, []);
  const [scope] = report.scopeReports;
  assert.deepEqual(
    scope.runCosts,
    [failed, blocked].map((input, i) => ({
      runIdHash: input.bundle.run.runIdHash,
      attemptedAt: input.attemptedAt,
      billedUsdMicros: [201, 210][i],
      costCeilingUsdMicros: 200,
      casesWithUnverifiedUsage: 0,
      budgetExceeded: true,
      budgetVerified: false,
    })),
  );
  const [failure] = report.cases.find((c) => c.caseId === "VA-L03").attempts;
  const [blocker] = report.cases.find((c) => c.caseId === "VA-B04").attempts;
  assert.equal(failure.formalStatus, "failed");
  assert.equal(failure.firstFailedStage, "COST_BUDGET");
  assert.equal(blocker.formalStatus, "blocked");
  assert.equal(blocker.blockerStage, "COST_BUDGET");
  assert.equal(blocker.blockerReason, "budget_exhausted");
});

test("run costs stay chronological within each exact candidate, profile and pinned scope", () => {
  const later = costAttempt({
    runKey: "later",
    amounts: [20],
    attemptedAt: "2026-12-14T00:01:00.000Z",
  });
  const earlier = costAttempt({
    runKey: "earlier",
    amounts: [10],
    caseIds: ["VA-B04"],
  });
  const candidate = costAttempt({
    runKey: "candidate",
    amounts: [30],
    candidateSha: CANDIDATE_B,
  });
  const profile = costAttempt({
    runKey: "profile",
    amounts: [40],
    profile: "other-live-profile",
  });
  const pinned = costAttempt({
    runKey: "pinned",
    amounts: [50],
    scopeSeed: "other",
  });
  const report = reconcileMilestoneEvidence(loadCaseMap(), [
    later,
    candidate,
    profile,
    pinned,
    earlier,
  ]);
  assert.deepEqual(report.rejected, []);
  assert.equal(report.scopeReports.length, 4);
  for (const [runs, amounts] of [
    [
      [earlier, later],
      [10, 20],
    ],
    [[candidate], [30]],
    [[profile], [40]],
    [[pinned], [50]],
  ]) {
    const [input] = runs;
    const scope = report.scopeReports.find(
      (s) => s.scopeSha256 === input.pins.scopeSha256,
    );
    assert.equal(scope.denominator, 86);
    assert.equal(scope.candidateSha, input.candidateSha);
    assert.equal(scope.profile, input.profile);
    assert.deepEqual(
      scope.runCosts.map((cost) => cost.runIdHash),
      runs.map((run) => run.bundle.run.runIdHash),
    );
    assert.deepEqual(
      scope.runCosts.map((cost) => cost.billedUsdMicros),
      amounts,
    );
  }
});

test("rejected runs leave costs and case histories unchanged even after a late case rejection", () => {
  const first = costAttempt({
    runKey: "first",
    amounts: [13],
    caseIds: ["VA-B04"],
  });
  const duplicate = costAttempt({
    runKey: "first",
    amounts: [99],
    candidateSha: CANDIDATE_B,
  });
  const over = costAttempt({ runKey: "over", amounts: [201] });
  // L03 would be accepted, but B04 already has a run at this time.
  const conflict = costAttempt({ runKey: "retry", amounts: [91, 12] });
  const corrected = costAttempt({ runKey: "retry", amounts: [8] });
  corrected.costReview = { billedUsdMicros: 999, receipt: "private-receipt" };
  const map = loadCaseMap();
  const { rejected, ...actual } = reconcileMilestoneEvidence(map, [
    first,
    duplicate,
    over,
    conflict,
    corrected,
  ]);
  assert.deepEqual(
    rejected.map(({ index, code }) => [index, code]),
    [
      [1, "duplicate_run"],
      [2, "cost_ceiling_exceeded"],
      [3, "duplicate_or_out_of_order_attempt"],
    ],
  );
  const expected = reconcileMilestoneEvidence(map, [first, corrected]);
  assert.deepEqual({ ...actual, rejected: [] }, expected);
  assert.deepEqual(
    actual.scopeReports[0].runCosts.map((cost) => cost.billedUsdMicros),
    [13, 8],
  );
  assert.doesNotMatch(
    JSON.stringify(actual),
    /private-receipt|voice-evidence:\/\//,
  );
});

test("the formal report preserves source semantic reviews independently of artifact verification", async () => {
  const run = {
    caseId: "VA-L03",
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    runKey: "reviewed-live",
  };
  const record = livePassRecord(run);
  const input = attempt({
    ...run,
    evidenceClass: LIVE,
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record,
  });
  const wav = record.execution.observed.media.assistant.wav.sha256;
  for (const verified of [false, true]) {
    if (verified) {
      input.artifactVerification = await genuineArtifactVerificationFor(input);
    }
    const report = reconcileMilestoneEvidence(loadCaseMap(), [input]);
    assert.deepEqual(report.rejected, []);
    const result = report.cases.find((item) => item.caseId === run.caseId);
    const [entry] = result.attempts;
    assert.deepEqual(entry.semanticReview, {
      minIndependentRaters: 1,
      raterCount: 1,
      observedAssistantWavSha256: wav,
      reviews: [
        {
          raterIdHash: hash("reviewed-live-rater"),
          method: "independent_human",
          verdict: "pass",
          assistantWavSha256: wav,
          matchesObservedAudio: true,
        },
      ],
    });
    assert.equal(entry.artifactsVerified, verified);
    assert.equal(entry.formalStatus, "passed");
    const [scope] = result.byScope;
    assert.deepEqual(scope.attempts, result.attempts);
    assert.equal(scope.gaps.includes("missing_verified_artifacts"), !verified);
    assert.equal(scope.fullyAccepted, false);
    assert.doesNotMatch(
      JSON.stringify(report),
      /voice-evidence:\/\/|assessment/,
    );
  }
});

test("a live plan allowing zero raters never turns run approval into a human verdict", () => {
  const run = {
    caseId: "VA-A01",
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    runKey: "optional-review",
  };
  const record = livePassRecord(run);
  delete record.semanticReviews;
  const input = attempt({
    ...run,
    evidenceClass: LIVE,
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record,
  });
  const { bundle, pins } = input;
  bundle.plan.cases[0].minIndependentRaters = 0;
  // A second case in the same run does require and supply a human review.
  const rated = { ...run, caseId: "VA-L03", runKey: "rated-peer" };
  const peer = buildBundle({
    scope: bundle.run.scope,
    caseId: rated.caseId,
    runKey: run.runKey,
    record: livePassRecord(rated),
  }).bundle;
  bundle.plan.cases.push(peer.plan.cases[0]);
  bundle.run.cases.push(peer.run.cases[0]);
  bundle.cases.push(peer.cases[0]);
  pins.planSha256 = manifestSha256(bundle.plan);
  bundle.run.planSha256 = pins.planSha256;
  const report = reconcileMilestoneEvidence(loadCaseMap(), [input]);
  assert.deepEqual(report.rejected, []);
  const [other] = report.cases.find((c) => c.caseId === rated.caseId).attempts;
  assert.equal(other.semanticReview.minIndependentRaters, 1);
  assert.equal(other.semanticReview.raterCount, 1);
  const [entry] = report.cases.find((c) => c.caseId === run.caseId).attempts;
  assert.equal(entry.underlyingStatus, "pass");
  assert.deepEqual(entry.semanticReview, {
    minIndependentRaters: 0,
    raterCount: 0,
    observedAssistantWavSha256:
      record.execution.observed.media.assistant.wav.sha256,
    reviews: [],
  });
});

test("live pass review violations keep validateBundle rejection codes and leave no history", () => {
  const unbound = "missing_or_unbound_human_review";
  const violations = [
    [
      "duplicate",
      "duplicate_identity",
      (record, review) => {
        record.semanticReviews.push({ ...review });
      },
    ],
    [
      "collector",
      unbound,
      (record, review) => {
        review.raterIdHash = record.execution.collectorIdHash;
      },
    ],
    [
      "caller-audio",
      unbound,
      (record, review) => {
        review.assistantWavSha256 =
          record.execution.observed.media.caller.wav.sha256;
      },
    ],
    [
      "failed",
      unbound,
      (record) => {
        record.semanticReviews[0].verdict = "fail";
      },
    ],
    [
      "missing",
      unbound,
      (record) => {
        delete record.semanticReviews;
      },
    ],
    [
      "private",
      "unknown_field",
      (record) => {
        record.semanticReviews[0].comment = "private assessment";
      },
    ],
  ];
  const inputs = violations.map(([runKey, code, mutate]) => {
    const run = {
      caseId: "VA-L03",
      candidateSha: CANDIDATE_A,
      profile: PROFILE_LIVE,
      runKey,
    };
    const record = livePassRecord(run);
    mutate(record, record.semanticReviews[0]);
    // Seal the changed record so the actual review rule is exercised.
    const input = attempt({
      ...run,
      evidenceClass: LIVE,
      attemptedAt: "2026-12-14T00:00:00.000Z",
      record,
    });
    assert.throws(
      () => validateBundle(input.bundle, input.pins),
      { code },
      runKey,
    );
    return input;
  });
  const report = reconcileMilestoneEvidence(loadCaseMap(), inputs);
  assert.deepEqual(
    report.rejected.map((r) => r.code),
    violations.map(([, code]) => code),
  );
  assert.ok(report.cases.every((c) => c.attempts.length === 0));
  assert.doesNotMatch(
    JSON.stringify(report),
    /private assessment|voice-evidence:\/\//,
  );
});

test("failed attempts keep their own verdicts and audio across retries, reordered scopes and versions", () => {
  function failure(minute, { noMedia, noReviews, reverse, ...options } = {}) {
    const run = {
      caseId: "VA-L03",
      candidateSha: CANDIDATE_A,
      profile: PROFILE_LIVE,
      runKey: `semantic-${minute}`,
      ...options,
    };
    const record = failRecord({
      runKey: run.runKey,
      stage: "DIALOGUE_SEMANTICS",
    });
    const { execution, semanticReviews } = livePassRecord(run);
    const { media } = execution.observed;
    const [first] = semanticReviews;
    const second = {
      ...first,
      raterIdHash: hash(`${run.runKey}-second`),
      verdict: "fail",
      assistantWavSha256: media.caller.wav.sha256,
      assessment: trace(`${run.runKey}-second-assessment`),
    };
    if (!noMedia) record.execution.observed.media = media;
    if (!noReviews) {
      record.semanticReviews = reverse ? [second, first] : [first, second];
    }
    return attempt({
      ...run,
      evidenceClass: LIVE,
      attemptedAt: `2026-12-14T00:0${minute}:00.000Z`,
      record,
    });
  }
  const first = failure(1);
  const otherScope = failure(2, { scopeSeed: "different", noMedia: true });
  const retry = failure(3, { noReviews: true });
  const otherProfile = failure(4, {
    profile: "another-live-profile",
    reverse: true,
  });
  const otherVersion = failure(5, { candidateSha: CANDIDATE_B });
  const inputs = [first, otherScope, retry, otherProfile, otherVersion];
  const cases = loadCaseMap();
  const report = reconcileMilestoneEvidence(cases, [
    otherVersion,
    otherProfile,
    first,
    retry,
    otherScope,
  ]);
  assert.deepEqual(report.rejected, []);
  const result = report.cases.find((c) => c.caseId === "VA-L03");
  assert.deepEqual(report, reconcileMilestoneEvidence(cases, inputs));
  assert.equal(result.byScope.length, 4);
  assert.deepEqual(result.byScope[0].attempts, [
    result.attempts[0],
    result.attempts[2],
  ]);
  for (const [index, input] of inputs.entries()) {
    const record = input.bundle.cases[0];
    const entry = result.attempts[index];
    assert.equal(entry.runIdHash, record.runIdHash);
    assert.equal(entry.formalStatus, "failed");
    assert.equal(entry.artifactsVerified, false);
    const review = entry.semanticReview;
    assert.equal(review.raterCount, input === retry ? 0 : 2);
    const identity = ({ raterIdHash, verdict, assistantWavSha256 }) => [
      raterIdHash,
      verdict,
      assistantWavSha256,
    ];
    assert.deepEqual(
      review.reviews.map(identity),
      (record.semanticReviews ?? []).map(identity),
    );
    const scope = result.byScope.find(
      (s) => s.scopeSha256 === input.pins.scopeSha256,
    );
    assert.equal(scope.fullyAccepted, false);
    assert.deepEqual(
      scope.attempts.find((a) => a.runIdHash === record.runIdHash),
      entry,
    );
  }
  const bindings = result.attempts.map((a) =>
    a.semanticReview.reviews.map((r) => r.matchesObservedAudio),
  );
  assert.deepEqual(bindings, [
    [true, false],
    [null, null],
    [],
    [false, true],
    [true, false],
  ]);
});

test("same-stage retries keep only the first failure and the success immediately before it", async () => {
  const stage = "PROVIDER_AUDIO";
  const inputs = ["first", "retry"].map((runKey, index) => {
    const record = failRecord({ runKey, stage });
    const results = ["pass", "pass", "fail", "fail", "pass"];
    record.execution.checkpoints = results.map((result, atMs) => ({
      stage,
      result,
      atMs,
      trace: trace(`private-call-${runKey}-${atMs}`),
    }));
    record.failure.lastSuccessfulStage = stage;
    record.failure.trace = record.execution.checkpoints[2].trace;
    return attempt({
      candidateSha: CANDIDATE_A,
      profile: PROFILE_LIVE,
      evidenceClass: LIVE,
      caseId: "VA-L03",
      runKey,
      attemptedAt: `2026-12-14T00:0${index}:00.000Z`,
      record,
    });
  });
  appendCase(
    inputs[1],
    "VA-B04",
    failRecord({ runKey: "immediate", stage }),
    "retry",
  );
  inputs[1].artifactVerification = await genuineArtifactVerificationFor(
    inputs[1],
  );
  const report = reconcileMilestoneEvidence(loadCaseMap(), inputs);
  assert.deepEqual(report.rejected, []);
  const result = report.cases.find((item) => item.caseId === "VA-L03");
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(result.byScope[0].attempts, result.attempts);
  const [other] = report.cases.find(
    (item) => item.caseId === "VA-B04",
  ).attempts;
  assert.equal(other.firstFailedTraceSha256, hash("immediate-checkpoint"));
  assert.equal(other.lastSuccessfulStage, null);
  assert.equal(other.lastSuccessfulTraceSha256, null);
  assert.deepEqual(
    result.attempts.map((entry) => [
      entry.firstFailedTraceSha256,
      entry.lastSuccessfulTraceSha256,
    ]),
    inputs.map(({ bundle }) => {
      const { checkpoints } = bundle.cases[0].execution;
      return [checkpoints[2].trace.sha256, checkpoints[1].trace.sha256];
    }),
  );
  for (const [index, entry] of result.attempts.entries()) {
    const { checkpoints } = inputs[index].bundle.cases[0].execution;
    assert.equal(entry.firstFailedStage, stage);
    assert.equal(entry.lastSuccessfulStage, stage);
    assert.equal(entry.artifactsVerified, index === 1);
    const serialized = JSON.stringify(entry);
    for (const position of [0, 3, 4]) {
      assert.ok(!serialized.includes(checkpoints[position].trace.sha256));
    }
  }
  assert.doesNotMatch(
    JSON.stringify(report),
    /voice-evidence:\/\/|private-call|checkpoints/,
  );
});

test("the formal report binds retries and failure stages to their own run, candidate and pinned scope", () => {
  function retry(minute, candidateSha, scopeSeed, stage, missingKey) {
    const runKey = `retry-${minute}`;
    const record = failRecord({ runKey, stage, withCorrelation: true });
    record.execution.checkpoints[0].atMs = 10;
    record.execution.checkpoints.unshift({
      stage: "SIP_SIGNALING",
      atMs: 0,
      result: "pass",
      trace: trace(`${runKey}-sip`),
    });
    record.failure.lastSuccessfulStage = "SIP_SIGNALING";
    if (missingKey) delete record.execution.correlation[missingKey];
    return attempt({
      candidateSha,
      profile: PROFILE_MEDIA,
      evidenceClass: DETERMINISTIC,
      caseId: "VA-L03",
      runKey,
      scopeSeed,
      attemptedAt: `2026-12-14T00:0${minute}:00.000Z`,
      record,
    });
  }
  const first = retry(1, CANDIDATE_A, "x", "WORKER_SESSION");
  const partial = retry(2, CANDIDATE_A, "x", "RTP_INGRESS", "channelIdHash");
  const otherScope = retry(3, CANDIDATE_A, "y", "TOOL_SELECTION");
  const third = retry(4, CANDIDATE_A, "x", "PROVIDER_AUDIO");
  const otherCandidate = retry(5, CANDIDATE_B, "x", "OUTPUT_AUDIO");
  const otherProfile = attempt({
    candidateSha: CANDIDATE_A,
    profile: "other-media-profile",
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "retry-6",
    scopeSeed: "x",
    attemptedAt: "2026-12-14T00:06:00.000Z",
    record: failRecord({
      runKey: "retry-6",
      stage: "OUTPUT_AUDIO",
      withCorrelation: true,
    }),
  });
  const report = reconcileMilestoneEvidence(loadCaseMap(), [
    otherProfile,
    otherCandidate,
    first,
    partial,
    third,
    otherScope,
  ]);
  assert.deepEqual(report.rejected, []);
  const result = report.cases.find((item) => item.caseId === "VA-L03");
  assert.equal(result.formalStatus, "per_scope");
  assert.equal(result.byScope.length, 4);
  const chronological = [
    first,
    partial,
    otherScope,
    third,
    otherCandidate,
    otherProfile,
  ];
  assert.equal(result.attempts.length, chronological.length);
  for (const [index, input] of chronological.entries()) {
    const entry = result.attempts[index];
    const record = input.bundle.cases[0];
    assert.equal(entry.candidateSha, input.candidateSha);
    assert.equal(entry.profile, input.profile);
    assert.equal(entry.scopeSha256, input.pins.scopeSha256);
    assert.equal(entry.runIdHash, record.runIdHash);
    assert.deepEqual(entry.correlation, record.execution.correlation);
    assert.equal(entry.firstFailedStage, record.failure.firstFailedStage);
    assert.equal(entry.lastSuccessfulStage, record.failure.lastSuccessfulStage);
    assert.equal(entry.firstFailedTraceSha256, record.failure.trace.sha256);
    assert.equal(
      entry.lastSuccessfulTraceSha256,
      input === otherProfile
        ? null
        : record.execution.checkpoints[0].trace.sha256,
    );
    assert.equal(
      entry.gaps.includes("missing_deidentified_correlation"),
      input === partial,
    );
    const scope = result.byScope.find(
      (item) => item.scopeSha256 === entry.scopeSha256,
    );
    assert.deepEqual(
      scope.attempts.find((item) => item.runIdHash === entry.runIdHash),
      entry,
    );
  }
  assert.deepEqual(
    result.byScope[0].attempts.map((entry) => entry.runIdHash),
    [first, partial, third].map((input) => input.bundle.run.runIdHash),
  );
});

test("a shared run never lends correlation to other cases or unexecuted records", () => {
  const runKey = "shared-run";
  const options = {
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    attemptedAt: "2026-12-14T00:00:00.000Z",
    runKey,
  };
  const input = attempt({
    ...options,
    caseId: "VA-L03",
    record: failRecord({
      runKey,
      stage: "PROVIDER_AUDIO",
      withCorrelation: true,
    }),
  });
  const { bundle } = input;
  for (const [caseId, record] of [
    ["VA-B04", failRecord({ runKey: "partial", stage: "SIP_SIGNALING" })],
    ["VA-S03", blockedRecord({})],
    ["VA-A01", { version: VERSION, status: "not_run" }],
  ]) {
    appendCase(input, caseId, record, runKey);
  }
  input.correlation = { callIdHash: "untrusted-call" };
  input.transcript = "private transcript";
  const report = reconcileMilestoneEvidence(loadCaseMap(), [input]);
  assert.deepEqual(report.rejected, []);
  assert.doesNotMatch(
    JSON.stringify(report),
    /untrusted-call|private transcript|voice-evidence:\/\//,
  );
  const byId = new Map(
    report.cases.map((item) => [item.caseId, item.attempts]),
  );
  for (const { caseId, status } of bundle.cases) {
    const [entry] = byId.get(caseId);
    assert.equal(entry.underlyingStatus, status);
    assert.deepEqual(entry.semanticReview, {
      minIndependentRaters: 0,
      raterCount: 0,
      observedAssistantWavSha256: null,
      reviews: [],
    });
  }
  assert.deepEqual(
    byId.get("VA-L03")[0].correlation,
    bundle.cases[0].execution.correlation,
  );
  const [partial] = byId.get("VA-B04");
  assert.deepEqual(partial.correlation, {
    attemptIdHash: hash("partial-attempt"),
  });
  assert.ok(partial.gaps.includes("missing_deidentified_correlation"));
  for (const id of ["VA-S03", "VA-A01"]) {
    const [entry] = byId.get(id);
    assert.equal(entry.firstFailedStage, null);
    assert.equal(entry.firstFailedTraceSha256, null);
    assert.equal(entry.lastSuccessfulStage, null);
    assert.equal(entry.lastSuccessfulTraceSha256, null);
    assert.equal(entry.runIdHash, bundle.run.runIdHash);
    assert.equal(entry.correlation, null);
    assert.ok(!entry.gaps.includes("missing_deidentified_correlation"));
  }
  assert.equal(
    report.cases.filter((item) => item.attempts.length === 0).length,
    82,
  );
});

test("rejected inputs cannot echo raw identifiers or call content into the report", () => {
  const runKey = "rejected-call";
  const record = failRecord({
    runKey,
    stage: "DATA_PRIVACY",
    withCorrelation: true,
  });
  record.execution.correlation.callIdHash = "raw-call-content";
  const badHash = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey,
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record,
  });
  const report = reconcileMilestoneEvidence(loadCaseMap(), [
    badHash,
    { ...badHash, candidateSha: "raw-candidate", profile: "raw transcript" },
  ]);
  assert.deepEqual(
    report.rejected.map((entry) => entry.code),
    ["invalid_format", "invalid_format"],
  );
  assert.ok(report.cases.every((item) => item.attempts.length === 0));
  assert.equal(report.rejected[1].candidateSha, null);
  assert.equal(report.rejected[1].profile, null);
  assert.doesNotMatch(
    JSON.stringify(report),
    /raw-call-content|raw-candidate|raw transcript/,
  );
});

test("keeps each candidate SHA's own status separate instead of letting a later or earlier SHA's result bleed across versions", () => {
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

  // SHA A ran (media-only, so not_run), then the later SHA B failed. B's
  // fail must not overwrite or hide A's own scope.
  const forward = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
    passedOnA,
    failedOnB,
  ]);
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
  assert.equal(forwardByCandidate[CANDIDATE_A].latestFormalStatus, "not_run");
  assert.equal(forwardByCandidate[CANDIDATE_B].latestFormalStatus, "failed");

  // Same two attempts, reversed arrival order: SHA B's earlier fail must not
  // let the later SHA A lend it any status, and SHA A's run must not be
  // reported as if it resolved SHA B's own fail.
  const reversed = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
    failedOnB,
    passedOnA,
  ]);
  const reversedCase = reversed.cases.find(
    (entry) => entry.caseId === "VA-L03",
  );
  const reversedByCandidate = Object.fromEntries(
    reversedCase.byScope.map((scope) => [scope.candidateSha, scope]),
  );
  assert.equal(reversedByCandidate[CANDIDATE_A].latestFormalStatus, "not_run");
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

  // Each SHA's own scope report carries its own independent full
  // denominator; neither borrows the other's result for VA-L03.
  assert.equal(forward.scopeReports.length, 2);
  const forwardReportByCandidate = Object.fromEntries(
    forward.scopeReports.map((report) => [report.candidateSha, report]),
  );
  assert.equal(forwardReportByCandidate[CANDIDATE_A].denominator, 3);
  assert.equal(forwardReportByCandidate[CANDIDATE_B].denominator, 3);
  assert.equal(
    forwardReportByCandidate[CANDIDATE_A].cases.find(
      (entry) => entry.caseId === "VA-L03",
    ).formalStatus,
    "not_run",
  );
  assert.equal(
    forwardReportByCandidate[CANDIDATE_B].cases.find(
      (entry) => entry.caseId === "VA-L03",
    ).formalStatus,
    "failed",
  );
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
  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [first]);
  assert.equal(result.denominator, 3);
  const untouched = result.cases.find((entry) => entry.caseId === "VA-B04");
  assert.deepEqual(untouched.attempts, []);
  assert.deepEqual(untouched.byScope, []);
  assert.equal(untouched.formalStatus, "not_run");
  assert.equal(result.counts.not_run, 2);
  assert.equal(result.scopeReports.length, 1);
  assert.equal(result.scopeReports[0].denominator, 3);
  assert.equal(result.scopeReports[0].counts.not_run, 2);
  assert.equal(result.scopeReports[0].counts.failed, 1);
});

test("formal report distinguishes four repair owners for the same case and first failure", () => {
  const cases = loadCaseMap();
  const caseId = "VA-B01";
  const runKey = "same-booking-failure";
  const input = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId,
    runKey,
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey,
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
  });
  // Keep even the run and trace identical. Only the explicit diagnosis varies.
  const claims = [
    ["product", "VCS-BOOK-001"],
    ["harness", "VOICE-E2E-SCENARIO-001"],
    ["corpus", "VOICE-E2E-CORPUS-001"],
    ["environment", "VOICE-E2E-CI-001"],
  ].map(([layer, owner]) => ({
    layer,
    owner,
    fixTaskId: owner,
    caseSha256: input.bundle.run.cases[0].caseSha256,
    retestScope: [caseId],
  }));
  const observed = claims.map((claim) => {
    const report = reconcileMilestoneEvidence(cases, [
      { ...input, remediation: { [caseId]: claim } },
    ]);
    assert.deepEqual(report.rejected, []);
    assert.equal(report.denominator, 86);
    const booking = report.cases.find((item) => item.caseId === caseId);
    assert.equal(booking.owner, "VCS-JOURNEYQA-001");
    const [entry] = booking.attempts;
    assert.equal(entry.firstFailedStage, "TOOL_EXECUTION");
    assert.deepEqual(booking.byScope[0].attempts[0], entry);
    assert.deepEqual(entry.retestEvidence, []);
    assert.ok(entry.gaps.includes("pending_remediation_verification"));
    return entry.remediation;
  });
  assert.deepEqual(observed, claims);
});

async function faultRetestPair() {
  const caseId = "VA-L03";
  const runKey = "fault-original";
  const failure = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId,
    runKey,
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey,
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim(caseId),
  });
  const run = {
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    caseId,
    runKey: "fault-retest",
  };
  const record = livePassRecord(run);
  record.execution.observed.usage.billedUsdMicros = 37;
  const pass = attempt({
    ...run,
    evidenceClass: LIVE,
    attemptedAt: "2026-12-14T01:00:00.000Z",
    record,
    retestOf: { fixTaskId: FAULT_TASK },
  });
  pass.artifactVerification = await genuineArtifactVerificationFor(pass);
  return { caseId, failure, pass };
}

for (const [index, field] of ["remediation", "retestOf"].entries()) {
  test(`formal report treats inherited ${field} as absent`, async () => {
    const { caseId, failure, pass } = await faultRetestPair();
    const inputs = [failure, pass];
    const cases = loadCaseMap();
    const attempts = (report) =>
      report.cases.find((item) => item.caseId === caseId).attempts;
    const explicit = reconcileMilestoneEvidence(cases, inputs);
    assert.deepEqual(explicit.rejected, []);
    assert.equal(attempts(explicit)[0].retestEvidence.length, 1);
    assert.deepEqual(attempts(explicit)[0].gaps, []);

    const { [field]: value, ...omitted } = inputs[index];
    const inherited = Object.assign(Object.create({ [field]: value }), omitted);
    assert.equal(Object.hasOwn(inherited, field), false);
    const report = reconcileMilestoneEvidence(
      cases,
      inputs.with(index, inherited),
    );
    assert.deepEqual(report.rejected, []);
    const [original, later] = attempts(report);
    assert.deepEqual(original.retestEvidence, []);
    assert.ok(original.gaps.includes("pending_remediation_verification"));
    if (field === "remediation") {
      assert.equal(original.hasValidRemediation, false);
      assert.equal(original.remediation, null);
      assert.ok(original.gaps.includes("unverified_remediation_routing"));
      assert.equal(later.retestOfFixTaskId, FAULT_TASK);
    } else {
      assert.equal(original.hasValidRemediation, true);
      assert.equal(later.retestOfFixTaskId, null);
    }
    assert.equal(original.formalStatus, "failed");
    assert.equal(later.formalStatus, "passed");
    assert.equal(later.artifactsVerified, true);
    assert.deepEqual(
      [original.correlation, later.correlation],
      inputs.map((input) => input.bundle.cases[0].execution.correlation),
    );
    assert.deepEqual(
      report.scopeReports.flatMap((scope) => scope.runCosts),
      explicit.scopeReports.flatMap((scope) => scope.runCosts),
    );
    assert.deepEqual(
      report,
      reconcileMilestoneEvidence(cases, inputs.with(index, omitted)),
    );
  });
}

function originalFailureForScope({ caseId, failure, pass }, retestScope) {
  failure.remediation[caseId].retestScope = retestScope;
  const report = reconcileMilestoneEvidence(loadCaseMap(), [failure, pass]);
  assert.deepEqual(report.rejected, []);
  const [original, later] = report.cases.find(
    (item) => item.caseId === caseId,
  ).attempts;
  assert.equal(original.formalStatus, "failed");
  assert.equal(later.formalStatus, "passed");
  assert.equal(later.artifactsVerified, true);
  assert.deepEqual(
    [original.correlation, later.correlation],
    [failure, pass].map((input) => input.bundle.cases[0].execution.correlation),
  );
  assert.deepEqual(
    report.scopeReports.flatMap((scope) =>
      scope.runCosts.map((cost) => cost.billedUsdMicros),
    ),
    [0, 37],
  );
  return original;
}

test("formal report treats inherited retestScope indices as missing", async () => {
  const pair = await faultRetestPair();
  const single = originalFailureForScope(pair, [pair.caseId]);
  assert.equal(single.retestEvidence.length, 1);
  assert.deepEqual(single.gaps, []);

  const hole = originalFailureForScope(pair, new Array(1));
  const inherited = Object.setPrototypeOf(new Array(1), [pair.caseId]);
  const original = originalFailureForScope(pair, inherited);
  assert.deepEqual(original.retestEvidence, []);
  assert.equal(original.hasValidRemediation, false);
  assert.equal(original.remediation, null);
  assert.ok(original.gaps.includes("missing_retest_scope"));
  assert.ok(original.gaps.includes("unverified_remediation_routing"));
  assert.ok(original.gaps.includes("pending_remediation_verification"));
  assert.deepEqual(original, hole);
});

test("formal report keeps every retestScope case even when the iterator omits one", async () => {
  const pair = await faultRetestPair();
  const required = [pair.caseId, "VA-B01"];
  const partial = originalFailureForScope(pair, required);
  const scope = [...required];
  scope[Symbol.iterator] = function* () {
    yield this[0];
  };
  const original = originalFailureForScope(pair, scope);
  assert.deepEqual(original.retestEvidence, []);
  assert.equal(original.hasValidRemediation, true);
  assert.deepEqual(original.remediation.retestScope, required);
  assert.deepEqual(original.gaps, ["pending_remediation_verification"]);
  assert.deepEqual(original, partial);
});

test("formal report never clears a misrouted fix even when its tagged live retest passes", async () => {
  const { caseId, failure, pass } = await faultRetestPair();
  const cases = loadCaseMap();
  const caseSha256 = failure.bundle.run.cases[0].caseSha256;
  const legacy = {
    owner: "VCS-JOURNEYQA-001",
    fixTaskId: FAULT_TASK,
    retestScope: [caseId],
  };
  for (const claim of [
    legacy,
    { ...legacy, layer: "corpus", caseSha256 },
    { ...legacy, layer: "harness", owner: "VOICE-E2E-RTP-001", caseSha256 },
    { ...legacy, layer: "private", owner: "private", caseSha256 },
    faultClaim(caseId), // No case digest.
  ]) {
    const report = reconcileMilestoneEvidence(cases, [
      { ...failure, remediation: { [caseId]: claim } },
      pass,
    ]);
    assert.deepEqual(report.rejected, []);
    assert.doesNotMatch(JSON.stringify(report), /private/);
    const [original, later] = report.cases.find(
      (item) => item.caseId === caseId,
    ).attempts;
    assert.equal(later.artifactsVerified, true);
    assert.equal(later.formalStatus, "passed");
    assert.deepEqual(original.retestEvidence, []);
    assert.equal(original.hasValidRemediation, false);
    assert.equal(original.remediation, null);
    assert.ok(original.gaps.includes("unverified_remediation_routing"));
    assert.ok(original.gaps.includes("pending_remediation_verification"));
  }
});

test("a same-version pass cannot hide an earlier unresolved repair in either scope summary", async () => {
  const caseId = "VA-L03";
  const profile = PROFILE_LIVE;
  const product = "VCS-CHANGE-001";
  const corpus = "VOICE-E2E-CORPUS-001";
  function fail(hour, layer, owner) {
    const runKey = `fail-${hour}`;
    return attempt({
      caseId,
      profile,
      candidateSha: CANDIDATE_A,
      runKey,
      evidenceClass: LIVE,
      attemptedAt: `2026-12-14T0${hour}:00:00.000Z`,
      record: failRecord({
        runKey,
        stage: "TOOL_EXECUTION",
        withCorrelation: true,
      }),
      claim: { layer, owner, fixTaskId: owner, retestScope: [caseId] },
    });
  }
  async function pass(hour, candidateSha, fixTaskId) {
    const run = { caseId, profile, candidateSha, runKey: `pass-${hour}` };
    const input = attempt({
      ...run,
      evidenceClass: LIVE,
      attemptedAt: `2026-12-14T0${hour}:00:00.000Z`,
      record: livePassRecord(run),
      retestOf: { fixTaskId },
    });
    input.artifactVerification = await genuineArtifactVerificationFor(input);
    return input;
  }
  const booking = fail(1, "product", product);
  const audio = fail(2, "corpus", corpus);
  const history = [
    booking,
    audio,
    await pass(3, CANDIDATE_A, product),
    await pass(4, CANDIDATE_B, corpus),
  ];
  const cases = loadCaseMap();
  function originalScope() {
    const report = reconcileMilestoneEvidence(cases, history);
    assert.deepEqual(report.rejected, []);
    const [scope] = report.cases.find((c) => c.caseId === caseId).byScope;
    const summary = report.scopeReports
      .find((s) => s.candidateSha === CANDIDATE_A)
      .cases.find((c) => c.caseId === caseId);
    assert.deepEqual(summary.gaps, scope.gaps);
    assert.equal(summary.needsRetest, scope.needsRetest);
    return scope;
  }
  const pending = originalScope();
  assert.equal(pending.latestFormalStatus, "passed");
  assert.deepEqual(pending.attempts[0].retestEvidence, []);
  assert.equal(pending.attempts[1].retestEvidence[0].fixTaskId, corpus);
  assert.ok(pending.gaps.includes("pending_remediation_verification"));
  assert.equal(pending.needsRetest, true);
  history.push(await pass(5, CANDIDATE_B, product));
  assert.equal(originalScope().needsRetest, false);

  // Reusing another run's case digest invalidates only that diagnosis.
  booking.remediation[caseId].caseSha256 = audio.bundle.run.cases[0].caseSha256;
  const borrowed = originalScope();
  assert.equal(borrowed.needsRetest, true);
  assert.ok(borrowed.gaps.includes("unverified_remediation_routing"));
  assert.deepEqual(borrowed.attempts[0].retestEvidence, []);
  assert.deepEqual(borrowed.attempts[1].gaps, []);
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
  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [first]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(reconciled.attempts[0].harnessOutcome, "no_audio");
  assert.deepEqual(
    [...reconciled.attempts[0].gaps].sort(),
    [
      "missing_deidentified_correlation",
      "missing_fix_task",
      "missing_owner",
      "missing_retest_scope",
      "unverified_remediation_routing",
      "pending_remediation_verification",
    ].sort(),
  );
  assert.equal(reconciled.byScope.length, 1);
  assert.deepEqual(
    [...reconciled.byScope[0].gaps].sort(),
    reconciled.attempts[0].gaps.slice().sort(),
  );
});

test("an unremediated failure's pending remediation verification is never cleared by a later same-profile, artifact-verified pass", async () => {
  // The exact minimal reproduction from the prior review round: a failure
  // that never named any owner/fix-task/retest-scope at all (so its own
  // gaps already include `missing_owner`/`missing_fix_task`) is followed by
  // a same-profile LIVE pass with a genuinely verified `artifactVerification`.
  // There is no remediation claim here for that later pass to be a *retest
  // of*; `pending_remediation_verification` must stay regardless.
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-no-remediation-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-no-remediation-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
  });
  const laterLivePass = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-no-remediation-later-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-no-remediation-later-pass",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
  });
  laterLivePass.artifactVerification =
    await genuineArtifactVerificationFor(laterLivePass);

  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
    failing,
    laterLivePass,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.deepEqual(result.rejected, []);
  assert.equal(reconciled.attempts[1].formalStatus, "passed");
  assert.equal(reconciled.attempts[1].artifactsVerified, true);
  assert.ok(
    reconciled.attempts[0].gaps.includes("missing_owner"),
    "the original failure's own missing-remediation gaps must still be reported",
  );
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
    "a same-profile, artifact-verified later pass must not be credited as a retest of a failure that never claimed remediation",
  );
});

test("a remediation claim alone never clears a failure's gaps, and neither does a later media-only run even though it technically succeeded", () => {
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
    claim: faultClaim("VA-L03"),
  });

  // The claim is complete-shaped (real owner identity, a real task id, a
  // retest scope that actually names this case), but it is still only a
  // claim: no retest has actually happened yet, so the fail's gaps must say
  // so instead of reporting a clean [] just because the metadata is present.
  const withoutRetest = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
    failing,
  ]);
  const pending = withoutRetest.cases.find(
    (entry) => entry.caseId === "VA-L03",
  );
  assert.deepEqual(pending.attempts[0].gaps, [
    "pending_remediation_verification",
  ]);

  // A later retest that only reaches the media-only path is not enough
  // either: it technically succeeded, but it can never satisfy this case's
  // D2 obligation, so it must not be mistaken for verified remediation.
  const retestedMediaOnly = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-remediated-media-retest",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-l03-remediated-media-retest" }),
  });
  const stillPending = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
    failing,
    retestedMediaOnly,
  ]);
  const notResolved = stillPending.cases.find(
    (entry) => entry.caseId === "VA-L03",
  );
  assert.equal(notResolved.attempts.length, 2);
  assert.equal(notResolved.attempts[1].formalStatus, "not_run");
  assert.ok(
    notResolved.attempts[0].gaps.includes("pending_remediation_verification"),
  );
});

test("a remediation claim is cleared once a later attempt for a case outside the D2 obligation actually reaches the formal passed status", () => {
  // VA-A03 is one of the real 86-case manifest's six D1-only cases: it never
  // carries the D2 obligation, so a media-only pass genuinely reaches the
  // formal `passed` status for it (deriveFormalStatus only gates D2-required
  // cases). This is what lets `withRetestVerification` actually clear a
  // gap, as opposed to the D2-required case above where no amount of
  // media-only retesting ever can.
  const d1OnlyCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-remediated",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-remediated",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03"),
  });
  const retestedAndPassed = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-remediated-retest",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-remediated-retest" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const result = reconcileMilestoneEvidenceForTesting(d1OnlyCaseMap, [
    failing,
    retestedAndPassed,
  ]);
  const resolved = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.equal(resolved.requiresD2Report, false);
  assert.equal(resolved.attempts.length, 2);
  assert.equal(resolved.attempts[1].formalStatus, "passed");
  // Once the fix task's own candidate SHA actually retested and passed, the
  // original failure's gap clears; the failure itself is still retained.
  assert.deepEqual(resolved.attempts[0].gaps, []);
  assert.equal(resolved.attempts[0].formalStatus, "failed");
  // This case is outside the D2 obligation, so its case-level formal status
  // is still reported not_applicable to this report regardless.
  assert.equal(resolved.formalStatus, "not_applicable");
});

test("rejects malformed product owners and retest scopes that omit the failing case", () => {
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
      withCorrelation: true,
    }),
    claim: {
      layer: "product",
      owner: "not-a-vcs-owner",
      fixTaskId: "VCS-CHANGE-001",
      retestScope: ["VA-L03"],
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
      withCorrelation: true,
    }),
    // Retest scope names a different case than the one that failed.
    claim: faultClaim("VA-L03"),
  });
  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
    wrongOwner,
    wrongScope,
  ]);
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
  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [blocked]);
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

test("lists different candidates and profiles separately instead of merging them, with each scope carrying its own full denominator", () => {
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
  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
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

  assert.equal(result.scopeReports.length, 2);
  for (const report of result.scopeReports) {
    assert.equal(report.denominator, 3);
    const byId = Object.fromEntries(
      report.cases.map((entry) => [entry.caseId, entry]),
    );
    assert.equal(byId["VA-L03"].formalStatus, "failed");
    assert.equal(byId["VA-B04"].formalStatus, "not_run");
    assert.equal(byId["VA-S03"].formalStatus, "not_run");
    assert.equal(report.counts.failed, 1);
    assert.equal(report.counts.not_run, 2);
  }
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
  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [outside]);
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

  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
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
  assert.equal(result.rejected[0].candidateSha, original.candidateSha);
  assert.equal(result.rejected[0].profile, original.profile);
  assert.equal(result.rejected[1].candidateSha, null);
  assert.equal(result.rejected[1].profile, null);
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
  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
    first,
    second,
  ]);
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

  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [tampered]);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, "case_digest_mismatch");
  assert.ok(
    !result.cases.some(
      (entry) => entry.caseId === "VA-L03" && entry.attempts.length > 0,
    ),
  );
});

test("rejects an artifact-verification claim whose hashes do not belong to this exact attempt's bundle", async () => {
  const first = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-artifact-mismatch-a",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: passRecord({ runKey: "va-l03-artifact-mismatch-a" }),
  });
  const second = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-artifact-mismatch-b",
    attemptedAt: "2026-12-14T00:05:00.000Z",
    record: passRecord({ runKey: "va-l03-artifact-mismatch-b" }),
  });
  // Borrow a *different* attempt's genuine artifact-verification result;
  // it genuinely passed WeakSet-tracked verification, but for `first`'s
  // bundle, not `second`'s, so this must still be rejected rather than
  // accepted at face value.
  second.artifactVerification = await genuineArtifactVerificationFor(first);

  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [second]);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, "invalid_artifact_verification");
});

test("surfaces pending D1 and D4 approvals, not just D2/D3, once a technical pass is on record", () => {
  const map = caseMap([
    {
      case_id: "VA-B04",
      group: "VA-B",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: [
        "D1_real_db",
        "D2_formal_composition_live_provider",
        "D4_pilot_cutover",
      ],
      unverified_approvals: {
        d1: ["isolated_hosted_runner"],
        d2: [],
        d3: [],
        d4: ["pilot_cutover", "live_provider_budget"],
      },
    },
  ]);
  const mediaPass = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-B04",
    runKey: "va-b04-d1-d4-pending",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: passRecord({ runKey: "va-b04-d1-d4-pending" }),
  });
  const result = reconcileMilestoneEvidenceForTesting(map, [mediaPass]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-B04");
  const scope = reconciled.byScope[0];
  assert.ok(scope.gaps.includes("pending_d1_approval"));
  assert.ok(scope.gaps.includes("pending_d4_approval"));
  assert.equal(scope.fullyAccepted, false);
});

test("rejects malformed top-level inputs instead of running with a wrong contract", () => {
  assert.throws(() => reconcileMilestoneEvidence(null, []), {
    code: "invalid_case_map",
  });
  assert.throws(() => reconcileMilestoneEvidence(CASE_MAP, "not-an-array"), {
    code: "invalid_attempts_list",
  });
  assert.throws(
    () => reconcileMilestoneEvidence({ cases: CASE_MAP.cases }, []),
    { code: "case_map_coverage_mismatch" },
  );
  const duplicateCases = [
    caseMapEntry("VA-L03", "VA-L"),
    caseMapEntry("VA-L03", "VA-L"),
  ];
  assert.throws(
    () => reconcileMilestoneEvidenceForTesting(caseMap(duplicateCases), []),
    {
      code: "duplicate_case_id",
    },
  );
});

test("rejects a case map whose cases were narrowed without updating its own declared coverage", () => {
  const canonical = loadCaseMap();
  // The exact failure mode this guards against: spreading the real map but
  // only slicing `cases`, leaving the stale `coverage.total_cases: 86` in
  // place.
  const tampered = { ...canonical, cases: canonical.cases.slice(0, 1) };
  assert.throws(() => reconcileMilestoneEvidence(tampered, []), {
    code: "case_map_coverage_mismatch",
  });
});

test("rejects a case map that recomputes a self-consistent but narrowed coverage while still claiming the canonical fixture hash", () => {
  const canonical = loadCaseMap();
  const narrowedCases = canonical.cases.slice(0, 1);
  const tampered = {
    ...canonical,
    cases: narrowedCases,
    coverage: caseMapCoverage(narrowedCases),
  };
  assert.throws(() => reconcileMilestoneEvidence(tampered, []), {
    code: "case_map_fixture_mismatch",
  });
});

test("rejects a case map that drops the canonical fixture entirely while synchronizing coverage to a narrowed cases array", () => {
  // The exact minimal reproduction from the prior review round: take the
  // real 86-case map, slice `cases` down to one, synchronize `coverage` so
  // the aggregate self-consistency check alone cannot catch it, and strip
  // `fixture` entirely rather than retaining (and mismatching) it. Dropping
  // `fixture` must never be a way to dodge the canonical cross-check; the
  // formal `reconcileMilestoneEvidence` entry point always requires it.
  const canonical = loadCaseMap();
  const narrowedCases = canonical.cases.slice(0, 1);
  const tampered = {
    cases: narrowedCases,
    coverage: caseMapCoverage(narrowedCases),
    fixture: undefined,
  };
  assert.throws(() => reconcileMilestoneEvidence(tampered, []), {
    code: "missing_case_map_fixture",
  });
  // The same narrowed-but-internally-consistent map is still accepted by
  // the separate, test-only entry point -- which is exactly why no formal
  // report call site may ever use it.
  const result = reconcileMilestoneEvidenceForTesting(tampered, []);
  assert.equal(result.denominator, 1);
});

test("rejects a synthetic case map whose declared coverage total does not match its own cases", () => {
  const mismatched = {
    ...CASE_MAP,
    coverage: { ...CASE_MAP.coverage, total_cases: 99 },
  };
  assert.throws(() => reconcileMilestoneEvidence(mismatched, []), {
    code: "case_map_coverage_mismatch",
  });
});

test("reconciles against the real 86-case milestone denominator from loadCaseMap(), preserving the documented 77 D2 / 9 non-D2 split", () => {
  const caseMapReal = loadCaseMap();
  const result = reconcileMilestoneEvidence(caseMapReal, []);

  // The denominator is the real 86-case manifest, not a synthetic subset; an
  // implementation that only ever exercised a hand-built 3-case fixture
  // could silently narrow this without any test here catching it.
  assert.equal(result.denominator, 86);
  assert.equal(caseMapReal.cases.length, 86);
  assert.deepEqual(
    result.cases.map(({ caseId, owner }) => [caseId, owner]),
    caseMapReal.cases.map(({ case_id, full_acceptance_owner }) => [
      case_id,
      full_acceptance_owner,
    ]),
  );
  assert.deepEqual(result.scopeReports, []);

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

test("a scope report against the real 86-case denominator keeps the attempted case not_run on a media-only run and every other case not_run or not_applicable", () => {
  const caseMapReal = loadCaseMap();
  const singleAttempt = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-real-map-media-pass",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: passRecord({ runKey: "va-l03-real-map-media-pass" }),
  });
  const result = reconcileMilestoneEvidence(caseMapReal, [singleAttempt]);
  assert.equal(result.scopeReports.length, 1);
  const report = result.scopeReports[0];
  assert.equal(report.denominator, 86);
  assert.equal(report.counts.not_applicable, 9);
  assert.equal(report.counts.not_run, 77);
  assert.equal(report.counts.passed, 0);
  const l03 = report.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(l03.formalStatus, "not_run");
});

test("a media-only deterministic pass is never reported as full D2 acceptance, even once every unverified approval is already cleared and a genuine artifact-verification result is supplied", async () => {
  const clearedApprovalsCaseMap = caseMap([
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
  ]);
  const mediaPass = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-cleared-approvals-media-pass",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: passRecord({ runKey: "va-l03-cleared-approvals-media-pass" }),
  });
  // Even a genuine artifact-verification result must not matter: it is the
  // deterministic/media-only evidence class itself that can never stand in
  // for a real live-provider D2 call, regardless of what else is verified.
  mediaPass.artifactVerification =
    await genuineArtifactVerificationFor(mediaPass);

  const result = reconcileMilestoneEvidenceForTesting(clearedApprovalsCaseMap, [
    mediaPass,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  const scope = reconciled.byScope[0];
  assert.equal(
    scope.latestFormalStatus,
    "not_run",
    "a media-only pass must never be laundered into the formal passed status",
  );
  assert.equal(
    scope.fullyAccepted,
    false,
    "a media-only pass must never be laundered into full D2 acceptance",
  );
  assert.deepEqual(scope.gaps, ["media_only_pass_is_not_live_acceptance"]);
  assert.equal(result.counts.passed, 0);
  assert.equal(result.counts.not_run, 1);
});

test("rejects a case map that claims the canonical 86-case fixture but rewrites one case's own obligation while compensating the aggregate coverage counters", () => {
  // The minimal reproduction from the prior review round: drop VA-L01's D2
  // obligation from its own `required_evidence_levels` while decrementing
  // the aggregate `coverage.evidence_level_counts` for that level by the
  // same one, so the aggregate cross-check against the actual `cases` array
  // still balances. Only a per-case cross-check against the real
  // `loadCaseMap()` output can catch this; the aggregate check alone cannot.
  const canonical = loadCaseMap();
  const tampered = structuredClone(canonical);
  const target = tampered.cases.find((entry) => entry.case_id === "VA-L01");
  target.required_evidence_levels = target.required_evidence_levels.filter(
    (level) => level !== "D2_formal_composition_live_provider",
  );
  tampered.coverage.evidence_level_counts.D2_formal_composition_live_provider -= 1;
  assert.throws(
    () => reconcileMilestoneEvidence(tampered, []),
    /case_map_fixture_mismatch/,
  );
});

test("rejects a canonical-fixture-claiming case map that rewrites one case's owner or clears one case's pending approvals, even with a balanced aggregate coverage", () => {
  const canonicalOwner = loadCaseMap();
  const tamperedOwner = structuredClone(canonicalOwner);
  tamperedOwner.cases.find(
    (entry) => entry.case_id === "VA-L01",
  ).full_acceptance_owner = "VCS-OTHERTEAM-001";
  assert.throws(
    () => reconcileMilestoneEvidence(tamperedOwner, []),
    /case_map_fixture_mismatch/,
  );

  const canonicalApprovals = loadCaseMap();
  const tamperedApprovals = structuredClone(canonicalApprovals);
  tamperedApprovals.cases.find(
    (entry) => entry.case_id === "VA-L01",
  ).unverified_approvals.d2 = [];
  assert.throws(
    () => reconcileMilestoneEvidence(tamperedApprovals, []),
    /case_map_fixture_mismatch/,
  );
});

test("rejects an artifact-verification claim that exactly matches this bundle's own real hashes but was never produced by a genuine verifyAttemptArtifacts() call", () => {
  const mediaPass = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-forged-but-hash-correct",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: passRecord({ runKey: "va-l03-forged-but-hash-correct" }),
  });
  // Every hash matches exactly what a genuine call would have produced --
  // this is the strongest forgery a caller who never resolved or hashed a
  // single artifact byte can construct, and the exact minimal reproduction
  // from the prior review round (a self-assembled claim that is internally
  // consistent with the bundle it describes). `reconcile.mjs` must still
  // reject it: genuineness is tracked by object identity against
  // `verifyAttemptArtifacts`'s own `WeakSet`, never by matching hash values,
  // so there is no longer any shape a caller can forge by recomputing public
  // bundle fields.
  mediaPass.artifactVerification = forgedArtifactVerificationFor(mediaPass);
  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [mediaPass]);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, "invalid_artifact_verification");
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.deepEqual(reconciled.attempts, []);
});

test("a live pass with a self-assembled, bundle-consistent artifact-verification claim is rejected outright, never reaching full D2 acceptance", () => {
  const clearedApprovalsCaseMap = caseMap([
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
  ]);
  const livePass = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-full-acceptance",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-full-acceptance",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_A,
      profile: PROFILE_LIVE,
    }),
  });
  // Internally consistent with this exact bundle (same hashes a genuine
  // call would produce), but never actually produced by one -- the exact
  // binding-correctness-only claim an earlier review round flagged as
  // insufficient. It must be rejected outright, not merely marked
  // unverified, so the case never reaches full D2 acceptance on its say-so.
  livePass.artifactVerification = forgedArtifactVerificationFor(livePass);

  const result = reconcileMilestoneEvidenceForTesting(clearedApprovalsCaseMap, [
    livePass,
  ]);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, "invalid_artifact_verification");
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.deepEqual(reconciled.attempts, []);
  assert.equal(result.counts.passed, 0);
});

test("a live pass accepted using the real verifyAttemptArtifacts() result, resolved entirely from this file's own in-memory synthetic bytes, reaches full D2 acceptance", async () => {
  const clearedApprovalsCaseMap = caseMap([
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
  ]);
  const livePass = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-real-verifier-full-acceptance",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-real-verifier-full-acceptance",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_A,
      profile: PROFILE_LIVE,
    }),
  });
  // Genuinely call `reconcile.mjs`'s own `verifyAttemptArtifacts`, which
  // calls `evidence/store.mjs`'s real `verifyBundleArtifacts` -- every byte
  // it resolves comes from this file's own in-memory `artifactBytes` map (no
  // filesystem, network, or service access; every byte was already
  // constructed earlier in this file by `artifact()`), so this exercises
  // the real byte-level hash/PCM/echo checks and registers the exact
  // returned object in `reconcile.mjs`'s `WeakSet`, not a hand-rolled
  // lookalike of its return shape.
  livePass.artifactVerification =
    await genuineArtifactVerificationFor(livePass);

  const result = reconcileMilestoneEvidenceForTesting(clearedApprovalsCaseMap, [
    livePass,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  const scope = reconciled.byScope[0];
  assert.equal(scope.latestFormalStatus, "passed");
  assert.deepEqual(scope.gaps, []);
  assert.equal(scope.fullyAccepted, true);
  assert.equal(result.counts.passed, 1);
});

test("rejects a real VCS component that does not own this case's product repair", () => {
  const wrongTeam = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-L03",
    runKey: "va-l03-wrong-team-owner",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-wrong-team-owner",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: {
      layer: "product",
      owner: "VCS-BOOK-001",
      fixTaskId: "VCS-BOOK-001",
      retestScope: ["VA-L03"],
    },
  });
  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [wrongTeam]);
  const l03 = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.ok(l03.attempts[0].gaps.includes("missing_owner"));
});

test("a later formal pass under a different profile never clears a prior failure's pending remediation verification", () => {
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-profile-swap-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-profile-swap-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03"),
  });
  // Outside the D2 obligation (so a `pass` genuinely reaches `passed`), and
  // explicitly tagged as a retest of this exact fix task, but under a
  // different `profile` than the one that failed: a profile switch is not
  // evidence this specific failure was retested and fixed, even when the
  // fix-task association itself is correct.
  const differentProfilePass = attempt({
    candidateSha: CANDIDATE_B,
    profile: "unrelated-exploration-profile",
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-profile-swap-retest",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-profile-swap-retest" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const d1OnlyCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const result = reconcileMilestoneEvidenceForTesting(d1OnlyCaseMap, [
    failing,
    differentProfilePass,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.equal(reconciled.attempts[1].formalStatus, "passed");
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
    "a differently-profiled later pass must not clear the original failure's gap",
  );
});

test("a later live pass without its own verified artifacts never clears a prior failure's pending remediation verification for a D2-obligated case", () => {
  const d2CaseMap = caseMap([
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
  ]);
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-unverified-retest-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-unverified-retest-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-L03"),
  });
  // A genuine, same-profile, fix-task-tagged, formally-passed LIVE retest
  // under a new candidate SHA -- but its caller never attached the
  // `artifactVerification` a real `verifyAttemptArtifacts()` run would have
  // produced. A live-but-unverified pass is no more a credible retest of a
  // D2 obligation than an unverified pass is a credible first one.
  const unverifiedLiveRetest = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-unverified-retest-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-unverified-retest-pass",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const result = reconcileMilestoneEvidenceForTesting(d2CaseMap, [
    failing,
    unverifiedLiveRetest,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(reconciled.attempts[1].formalStatus, "passed");
  assert.equal(reconciled.attempts[1].artifactsVerified, false);
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
    "an unverified-artifact retest must not clear the original failure's gap",
  );
});

test("a later live pass with its own verified artifacts, under the same profile, a new candidate SHA and the claimed fix task, clears a prior failure's pending remediation verification for a D2-obligated case", async () => {
  const d2CaseMap = caseMap([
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
  ]);
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-verified-retest-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-verified-retest-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-L03"),
  });
  const verifiedLiveRetest = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-verified-retest-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-verified-retest-pass",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  verifiedLiveRetest.artifactVerification =
    await genuineArtifactVerificationFor(verifiedLiveRetest);
  const formal = reconcileMilestoneEvidence(loadCaseMap(), [
    failing,
    verifiedLiveRetest,
  ]);
  assert.deepEqual(formal.rejected, []);
  const [failure, pass] = formal.cases.find(
    (item) => item.caseId === "VA-L03",
  ).attempts;
  assert.deepEqual(failure.gaps, []);
  assert.equal(
    failure.firstFailedTraceSha256,
    failing.bundle.cases[0].failure.trace.sha256,
  );
  assert.equal(pass.artifactsVerified, true);
  assert.equal(pass.firstFailedStage, null);
  assert.equal(pass.firstFailedTraceSha256, null);
  assert.equal(pass.lastSuccessfulStage, null);
  assert.equal(pass.lastSuccessfulTraceSha256, null);
  const result = reconcileMilestoneEvidenceForTesting(d2CaseMap, [
    failing,
    verifiedLiveRetest,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(reconciled.attempts[0].firstFailedStage, "TOOL_EXECUTION");
  assert.deepEqual(
    reconciled.attempts.map((entry) => entry.correlation),
    [failing, verifiedLiveRetest].map(
      (input) => input.bundle.cases[0].execution.correlation,
    ),
  );
  assert.equal(reconciled.attempts[1].formalStatus, "passed");
  assert.equal(reconciled.attempts[1].artifactsVerified, true);
  assert.deepEqual(reconciled.attempts[0].gaps, []);
});

test("a verified tagged retest pass is never enough on its own once a later, untagged live pass for the exact same candidate SHA/profile/case supersedes it without its own verified artifacts, for a D2-obligated case", async () => {
  const d2CaseMap = caseMap([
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
  ]);
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-tagged-then-unverified-overall-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-tagged-then-unverified-overall-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-L03"),
  });
  // The explicitly tagged retest genuinely passes with real verified
  // artifact bytes -- this is the strongest evidence the fix was retested at
  // all.
  const taggedVerifiedRetest = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-tagged-then-unverified-overall-tagged-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-tagged-then-unverified-overall-tagged-pass",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  taggedVerifiedRetest.artifactVerification =
    await genuineArtifactVerificationFor(taggedVerifiedRetest);
  // But a *later* attempt, same candidate SHA/profile/case, never tagged as
  // a retest of anything, is what is actually governing right now -- and it
  // never submitted its own `artifactVerification`. Checking only the
  // tagged retest's verified bytes would let this later, unverified pass
  // stand in as "the" current, accepted result on the strength of an
  // artifact verification that was never run against it.
  const laterUnverifiedUntaggedPass = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-tagged-then-unverified-overall-untagged-pass",
    attemptedAt: "2026-12-14T03:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-tagged-then-unverified-overall-untagged-pass",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
  });
  const result = reconcileMilestoneEvidenceForTesting(d2CaseMap, [
    failing,
    taggedVerifiedRetest,
    laterUnverifiedUntaggedPass,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(reconciled.attempts[1].artifactsVerified, true);
  assert.equal(reconciled.attempts[2].formalStatus, "passed");
  assert.equal(reconciled.attempts[2].artifactsVerified, false);
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
    "a later, untagged pass without its own verified artifacts must not let an earlier tagged retest's verification vouch for the case's current state",
  );
  const liveScope = reconciled.byScope.find(
    (scope) => scope.candidateSha === CANDIDATE_B,
  );
  assert.ok(liveScope.gaps.includes("missing_verified_artifacts"));
});

test("a verified tagged retest pass followed by a later, untagged live pass that is itself also genuinely verified clears a prior failure's pending remediation verification for a D2-obligated case", async () => {
  const d2CaseMap = caseMap([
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
  ]);
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-tagged-then-verified-overall-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-tagged-then-verified-overall-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-L03"),
  });
  const taggedVerifiedRetest = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-tagged-then-verified-overall-tagged-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-tagged-then-verified-overall-tagged-pass",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  taggedVerifiedRetest.artifactVerification =
    await genuineArtifactVerificationFor(taggedVerifiedRetest);
  // The later, untagged pass that actually governs the case's current state
  // is, this time, genuinely verified in its own right -- so there is no
  // longer any unverified-bytes attempt anywhere in the case's current
  // state, and the remediation is credibly fulfilled.
  const laterVerifiedUntaggedPass = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-tagged-then-verified-overall-untagged-pass",
    attemptedAt: "2026-12-14T03:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-tagged-then-verified-overall-untagged-pass",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
  });
  laterVerifiedUntaggedPass.artifactVerification =
    await genuineArtifactVerificationFor(laterVerifiedUntaggedPass);
  const result = reconcileMilestoneEvidenceForTesting(d2CaseMap, [
    failing,
    taggedVerifiedRetest,
    laterVerifiedUntaggedPass,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.equal(reconciled.attempts[2].formalStatus, "passed");
  assert.equal(reconciled.attempts[2].artifactsVerified, true);
  assert.deepEqual(reconciled.attempts[0].gaps, []);
});

test("rejects a same-candidate-SHA rerun, even under the correct profile and fix-task tag, as evidence a failure was fixed", () => {
  const d1OnlyCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-same-candidate-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-same-candidate-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03"),
  });
  // Reruns the exact same (never-fixed) candidate SHA and happens to pass
  // this time, correctly tagged as a retest of the right fix task under the
  // right profile -- a flaky rerun of unchanged code is not evidence
  // anything was actually fixed.
  const sameCandidateRetest = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-same-candidate-retest",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-same-candidate-retest" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const result = reconcileMilestoneEvidenceForTesting(d1OnlyCaseMap, [
    failing,
    sameCandidateRetest,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.equal(reconciled.attempts[1].formalStatus, "passed");
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
    "a same-candidate-SHA rerun must never be credited as a retest of its own fix",
  );
});

test("rejects a retest tagged with an unrelated fix task as evidence a different failure was fixed", () => {
  const d1OnlyCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-unrelated-fix-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-unrelated-fix-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03"),
  });
  // A genuinely new candidate SHA, same case/profile, formally passed -- but
  // tagged as a retest of a *different* fix task than the one this failure
  // actually claimed. Sharing the case and profile is not evidence it
  // retested this specific remediation.
  const unrelatedFixRetest = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-unrelated-fix-retest",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-unrelated-fix-retest" }),
    retestOf: { fixTaskId: "VOICE-E2E-SCENARIO-001" },
  });
  const result = reconcileMilestoneEvidenceForTesting(d1OnlyCaseMap, [
    failing,
    unrelatedFixRetest,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.equal(reconciled.attempts[1].formalStatus, "passed");
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
    "a retest tagged with an unrelated fix task must never clear this failure's gap",
  );
});

test("a multi-case retestScope is not cleared when one named case's only same-SHA/profile attempt is tagged with a different fix task", () => {
  const twoCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
    {
      case_id: "VA-A04",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const failingA03 = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-crosstag-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-crosstag-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03", "VA-A04"),
  });
  // VA-A03 itself retests correctly, tagged with the claim's own fix task,
  // which is what establishes the FAULT-001 retest group at all.
  const a03Retest = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-crosstag-retest",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-crosstag-retest" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  // VA-A04 -- the other case the claim's own `retestScope` names -- also
  // passes under the exact same candidate SHA and profile, but its own
  // attempt is explicitly tagged as a retest of a *different*, unrelated fix
  // task. Sharing the SHA/profile with a genuine FAULT-001 retest is not
  // evidence that this particular attempt retested FAULT-001's remediation.
  const a04UnrelatedRetest = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A04",
    runKey: "va-a04-crosstag-retest",
    attemptedAt: "2026-12-14T02:05:00.000Z",
    record: passRecord({ runKey: "va-a04-crosstag-retest" }),
    retestOf: { fixTaskId: "VOICE-E2E-SCENARIO-001" },
  });
  const result = reconcileMilestoneEvidenceForTesting(twoCaseMap, [
    failingA03,
    a03Retest,
    a04UnrelatedRetest,
  ]);
  const reconciledA03 = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.ok(
    reconciledA03.attempts[0].gaps.includes("pending_remediation_verification"),
    "VA-A04's pass under an unrelated fix-task tag must never stand in for its own named retest of FAULT-001",
  );
});

test("a later pass under the same candidate SHA/profile but a different fix-task tag never shadows this fix task's own latest (failed) retest", () => {
  const d1OnlyCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const failing = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-shadow-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-shadow-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03"),
  });
  const retestPass = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-shadow-retest-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-shadow-retest-pass" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  // Same SHA/profile/fix-task tag, later, regresses to a fail: FAULT-001's
  // own governing retest result for this case is now "failed".
  const retestRegression = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-shadow-retest-fail",
    attemptedAt: "2026-12-14T03:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-shadow-retest-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  // Chronologically the latest attempt overall for this exact candidate
  // SHA/profile/case -- but tagged as a retest of a wholly different,
  // unrelated fix task. It must never be picked as FAULT-001's own "latest"
  // retest entry just because it is the newest attempt under that SHA and
  // profile: a case is only ever that attempt's own named retest.
  const unrelatedLaterPass = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-shadow-unrelated-pass",
    attemptedAt: "2026-12-14T04:00:00.000Z",
    record: passRecord({ runKey: "va-a03-shadow-unrelated-pass" }),
    retestOf: { fixTaskId: "VOICE-E2E-SCENARIO-001" },
  });
  const result = reconcileMilestoneEvidenceForTesting(d1OnlyCaseMap, [
    failing,
    retestPass,
    retestRegression,
    unrelatedLaterPass,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
    "an unrelated fix task's later pass under the same SHA/profile must never clear FAULT-001's own regressed gap",
  );
});

test("a multi-case retestScope's gap is not cleared until every case the claim names has its own matching retest pass", () => {
  const twoCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
    {
      case_id: "VA-A04",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const failingA03 = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-multiscope-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-multiscope-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03", "VA-A04"),
  });
  // Only VA-A03 -- one of the two cases the claim's own `retestScope` names
  // -- has actually retested and passed under the new candidate/fix task;
  // VA-A04 never did. The claim covers *both* cases together, so neither
  // may be treated as resolved until both have.
  const onlyOneRetested = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-multiscope-retest",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-multiscope-retest" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const partial = reconcileMilestoneEvidenceForTesting(twoCaseMap, [
    failingA03,
    onlyOneRetested,
  ]);
  const partialA03 = partial.cases.find((entry) => entry.caseId === "VA-A03");
  assert.equal(partialA03.attempts[1].formalStatus, "passed");
  assert.ok(
    partialA03.attempts[0].gaps.includes("pending_remediation_verification"),
    "a partial retest of a multi-case claim must not clear any of its named cases",
  );

  // Once VA-A04 also retests and passes under the same candidate/profile/fix
  // task, the claim is fully satisfied and VA-A03's original failure clears.
  const bothRetested = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A04",
    runKey: "va-a04-multiscope-retest",
    attemptedAt: "2026-12-14T02:05:00.000Z",
    record: passRecord({ runKey: "va-a04-multiscope-retest" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const resolved = reconcileMilestoneEvidenceForTesting(twoCaseMap, [
    failingA03,
    onlyOneRetested,
    bothRetested,
  ]);
  const resolvedA03 = resolved.cases.find((entry) => entry.caseId === "VA-A03");
  assert.deepEqual(resolvedA03.attempts[0].gaps, []);
});

test("a verified artifact attestation cannot be mutated to borrow its genuine identity for a different, unverified bundle", async () => {
  const d2CaseMap = caseMap([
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
  ]);
  const verifiedAttempt = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-genuine-bundle-a",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-genuine-bundle-a",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_A,
      profile: PROFILE_LIVE,
    }),
  });
  const genuine = await genuineArtifactVerificationFor(verifiedAttempt);

  const unverifiedAttempt = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-never-verified-bundle-b",
    attemptedAt: "2026-12-14T01:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-never-verified-bundle-b",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
  });
  const bForgedSummary = validateBundle(
    unverifiedAttempt.bundle,
    unverifiedAttempt.pins,
  );

  // The prior review round's exact minimal reproduction: after `genuine`
  // passes real verification for bundle A, mutate its own public fields in
  // place to match bundle B's hashes, keeping the same object identity (so
  // a membership-only check would still see it as "the genuine object").
  // `verifyAttemptArtifacts` now returns a frozen object, so the mutation
  // itself must throw before it can ever reach `recordAttempt`.
  assert.throws(() => {
    genuine.runSha256 = bForgedSummary.runSha256;
  }, TypeError);
  assert.throws(() => {
    genuine.scopeSha256 = bForgedSummary.scopeSha256;
  }, TypeError);
  assert.throws(() => {
    genuine.planSha256 = bForgedSummary.planSha256;
  }, TypeError);

  // Even disregarding the (now-impossible) mutation: the still-A-bound
  // attestation's internally-tracked verified snapshot was captured at
  // verification time, never re-read from the mutable object's current
  // fields, so attaching the untouched object to B's attempt is still
  // rejected -- B's bytes were never resolved or hashed.
  unverifiedAttempt.artifactVerification = genuine;
  const result = reconcileMilestoneEvidenceForTesting(d2CaseMap, [
    unverifiedAttempt,
  ]);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, "invalid_artifact_verification");
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.deepEqual(reconciled.attempts, []);
});

test("a new candidate SHA's own later failure for the same case/profile/fix-task is never masked by an earlier pass under that same SHA", () => {
  const d1OnlyCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const originalFailure = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-regressed-retest-original-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-regressed-retest-original-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03"),
  });
  // Under the new candidate SHA, the retest first passes, then -- on a
  // later attempt, same SHA/profile/fix task -- actually regresses to a
  // fail. The case's real, current state under this SHA is "failed"; an
  // earlier pass that this very SHA's own later attempt superseded must
  // never be read back out as if the remediation succeeded.
  const retestPass = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-regressed-retest-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-regressed-retest-pass" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const retestRegression = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-regressed-retest-fail",
    attemptedAt: "2026-12-14T03:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-regressed-retest-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const result = reconcileMilestoneEvidenceForTesting(d1OnlyCaseMap, [
    originalFailure,
    retestPass,
    retestRegression,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.equal(reconciled.attempts[1].formalStatus, "passed");
  assert.equal(reconciled.attempts[2].formalStatus, "failed");
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
    "an earlier pass that the same retest SHA's own later attempt regressed from must never clear the original failure's gap",
  );
  const retestScopeEntry = reconciled.byScope.find(
    (scope) => scope.candidateSha === CANDIDATE_B,
  );
  assert.equal(retestScopeEntry.latestFormalStatus, "failed");
});

test("a multi-case retestScope with every named case initially retested and passing is not cleared if any one of them later regresses to a fail under the claimed retest SHA", () => {
  const twoCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
    {
      case_id: "VA-A04",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const failingA03 = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-regress-multiscope-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-regress-multiscope-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03", "VA-A04"),
  });
  const a03Retest = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-regress-multiscope-retest",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-regress-multiscope-retest" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const a04Retest = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A04",
    runKey: "va-a04-regress-multiscope-retest",
    attemptedAt: "2026-12-14T02:05:00.000Z",
    record: passRecord({ runKey: "va-a04-regress-multiscope-retest" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  // VA-A04 then regresses, under the exact same retest SHA/profile/fix
  // task, to a fail -- after both cases the claim named had already passed
  // once.
  const a04Regression = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A04",
    runKey: "va-a04-regress-multiscope-fail",
    attemptedAt: "2026-12-14T02:10:00.000Z",
    record: failRecord({
      runKey: "va-a04-regress-multiscope-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const result = reconcileMilestoneEvidenceForTesting(twoCaseMap, [
    failingA03,
    a03Retest,
    a04Retest,
    a04Regression,
  ]);
  const reconciledA03 = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.ok(
    reconciledA03.attempts[0].gaps.includes("pending_remediation_verification"),
    "VA-A04's later regression under the claimed retest SHA must prevent VA-A03's original failure from clearing, even though VA-A04 had passed once",
  );
});

test("a multi-case retestScope is not cleared when each named case only passed under a different pinned scope; no single pinned scope retested the full affected range", async () => {
  const originalFailure = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-cross-scope-splinter-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-cross-scope-splinter-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-L03", "VA-B04"),
  });
  // VA-L03 is retested, passes, and is genuinely verified -- but under its
  // own pinned data/config scope ("scope-x").
  const l03RetestScopeX = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-cross-scope-splinter-retest-x",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-cross-scope-splinter-retest-x",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
    scopeSeed: "-scope-x",
  });
  l03RetestScopeX.artifactVerification =
    await genuineArtifactVerificationFor(l03RetestScopeX);
  // VA-B04 is also retested, passes, and is genuinely verified -- but under
  // a *different* pinned scope ("scope-y"), never the same pinned scope
  // VA-L03 was retested under. Read case by case, both named cases in the
  // claim's `retestScope` show a passing, verified retest under the exact
  // claimed candidate SHA/profile/fix task -- but neither pinned scope on
  // its own actually retested the full affected range together, which UAT
  // §7 requires.
  const b04RetestScopeY = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-B04",
    runKey: "va-b04-cross-scope-splinter-retest-y",
    attemptedAt: "2026-12-14T02:05:00.000Z",
    record: livePassRecord({
      runKey: "va-b04-cross-scope-splinter-retest-y",
      caseId: "VA-B04",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
    scopeSeed: "-scope-y",
  });
  b04RetestScopeY.artifactVerification =
    await genuineArtifactVerificationFor(b04RetestScopeY);
  const result = reconcileMilestoneEvidenceForTesting(CASE_MAP, [
    originalFailure,
    l03RetestScopeX,
    b04RetestScopeY,
  ]);
  const reconciledL03 = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.ok(
    reconciledL03.attempts[0].gaps.includes("pending_remediation_verification"),
    "two cases each passing under a different pinned scope must never be read as one scope having retested the full retestScope",
  );
  const scopeXReport = result.scopeReports.find(
    (report) =>
      report.candidateSha === CANDIDATE_B &&
      report.scopeSha256 === l03RetestScopeX.pins.scopeSha256,
  );
  const scopeYReport = result.scopeReports.find(
    (report) =>
      report.candidateSha === CANDIDATE_B &&
      report.scopeSha256 === b04RetestScopeY.pins.scopeSha256,
  );
  assert.equal(scopeXReport.counts.passed, 1);
  assert.equal(scopeXReport.counts.not_run, 2);
  assert.equal(scopeYReport.counts.passed, 1);
  assert.equal(scopeYReport.counts.not_run, 2);
});

test("a multi-case retestScope is cleared once every named case passes, genuinely verified, under the exact same pinned scope", async () => {
  const originalFailure = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-same-scope-retest-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-l03-same-scope-retest-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-L03", "VA-B04"),
  });
  // Both named cases are retested, genuinely verified, and pass under the
  // exact same pinned scope ("scope-shared") -- this is the one-scope,
  // full-retestScope retest UAT §7 actually requires.
  const l03RetestShared = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-L03",
    runKey: "va-l03-same-scope-retest-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: livePassRecord({
      runKey: "va-l03-same-scope-retest-pass",
      caseId: "VA-L03",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
    scopeSeed: "-scope-shared",
  });
  l03RetestShared.artifactVerification =
    await genuineArtifactVerificationFor(l03RetestShared);
  const b04RetestShared = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    caseId: "VA-B04",
    runKey: "va-b04-same-scope-retest-pass",
    attemptedAt: "2026-12-14T02:05:00.000Z",
    record: livePassRecord({
      runKey: "va-b04-same-scope-retest-pass",
      caseId: "VA-B04",
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
    }),
    retestOf: { fixTaskId: FAULT_TASK },
    scopeSeed: "-scope-shared",
  });
  b04RetestShared.artifactVerification =
    await genuineArtifactVerificationFor(b04RetestShared);
  assert.equal(
    l03RetestShared.pins.scopeSha256,
    b04RetestShared.pins.scopeSha256,
    "both retests must genuinely share the same pinned scope for this to be the positive case",
  );
  const result = reconcileMilestoneEvidence(loadCaseMap(), [
    originalFailure,
    l03RetestShared,
    b04RetestShared,
  ]);
  assert.deepEqual(result.rejected, []);
  const reconciledL03 = result.cases.find((entry) => entry.caseId === "VA-L03");
  assert.deepEqual(reconciledL03.attempts[0].gaps, []);
  assert.deepEqual(
    reconciledL03.attempts[0].retestEvidence[0].cases.map((c) => c.caseId),
    ["VA-L03", "VA-B04"],
  );
});

test("a tagged retest pass is never read as still fulfilling a remediation once a later, untagged attempt under the exact same candidate SHA/profile/case regresses to a fail", () => {
  const d1OnlyCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const originalFailure = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-untagged-regress-original-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-untagged-regress-original-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03"),
  });
  const retestPass = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-untagged-regress-retest-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-untagged-regress-retest-pass" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  // Same candidate SHA/profile/case, later than the tagged pass, but this
  // attempt carries no `retestOf` tag at all -- e.g. a routine subsequent
  // run rather than a submission explicitly claimed as a retest. The
  // retest-group view alone would never see this attempt (it is not tagged
  // with FAULT-001, or anything), so it would keep reporting the earlier
  // tagged pass as FAULT-001's "latest" result for this case. The case's
  // real current state under CANDIDATE_B is nonetheless a failure.
  const laterUntaggedFail = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-untagged-regress-fail",
    attemptedAt: "2026-12-14T03:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-untagged-regress-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
  });
  const result = reconcileMilestoneEvidenceForTesting(d1OnlyCaseMap, [
    originalFailure,
    retestPass,
    laterUntaggedFail,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.equal(reconciled.attempts[1].formalStatus, "passed");
  assert.equal(reconciled.attempts[2].formalStatus, "failed");
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
    "an untagged later failure for the same candidate SHA/profile/case must prevent the original failure's remediation from reading as fulfilled, even though the explicit fix-task retest itself passed",
  );
  const retestScopeEntry = reconciled.byScope.find(
    (scope) => scope.candidateSha === CANDIDATE_B,
  );
  assert.equal(
    retestScopeEntry.latestFormalStatus,
    "failed",
    "the candidate SHA's own overall latest result for this case must read as failed, separately from the explicit fix-task retest outcome",
  );
});

test("a tagged retest pass is never read as still fulfilling a remediation once a later, untagged attempt under the exact same candidate SHA/profile/case regresses to blocked", () => {
  const d1OnlyCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const originalFailure = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-untagged-blocked-original-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-untagged-blocked-original-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03"),
  });
  const retestPass = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-untagged-blocked-retest-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-untagged-blocked-retest-pass" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const laterUntaggedBlocked = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-untagged-blocked-fail",
    attemptedAt: "2026-12-14T03:00:00.000Z",
    record: blockedRecord({}),
  });
  const result = reconcileMilestoneEvidenceForTesting(d1OnlyCaseMap, [
    originalFailure,
    retestPass,
    laterUntaggedBlocked,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.equal(reconciled.attempts[1].formalStatus, "passed");
  assert.equal(reconciled.attempts[2].formalStatus, "blocked");
  assert.ok(
    reconciled.attempts[0].gaps.includes("pending_remediation_verification"),
    "an untagged later blocked result for the same candidate SHA/profile/case must prevent the original failure's remediation from reading as fulfilled",
  );
});

test("a multi-case retestScope naming a case that was never attempted at all under the new candidate SHA keeps the original failure's remediation pending (not_run is never read as satisfied)", () => {
  const twoCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
    {
      case_id: "VA-A04",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const failingA03 = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-notrun-scope-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-notrun-scope-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03", "VA-A04"),
  });
  // VA-A03 itself retests and passes under the new candidate SHA; VA-A04 --
  // the other case the claim's own `retestScope` names -- is never attempted
  // at all under that SHA, so it has no history under CANDIDATE_B whatsoever
  // and formally reads `not_run`.
  const a03Retest = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-notrun-scope-retest",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-notrun-scope-retest" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  const result = reconcileMilestoneEvidenceForTesting(twoCaseMap, [
    failingA03,
    a03Retest,
  ]);
  const reconciledA03 = result.cases.find((entry) => entry.caseId === "VA-A03");
  const reconciledA04 = result.cases.find((entry) => entry.caseId === "VA-A04");
  assert.equal(reconciledA04.attempts.length, 0);
  assert.ok(
    reconciledA03.attempts[0].gaps.includes("pending_remediation_verification"),
    "a retest-scope case that was never attempted at all (not_run) under the new candidate SHA must never be read as satisfying the claim",
  );
});

test("a tagged retest pass still fulfils a remediation when a later, untagged attempt under the same candidate SHA/profile/case is also a genuine pass (no regression)", () => {
  const d1OnlyCaseMap = caseMap([
    {
      case_id: "VA-A03",
      group: "VA-A",
      full_acceptance_owner: "VCS-JOURNEYQA-001",
      required_evidence_levels: ["D1_contract_unit"],
      unverified_approvals: { d1: [], d2: [], d3: [], d4: [] },
    },
  ]);
  const originalFailure = attempt({
    candidateSha: CANDIDATE_A,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-untagged-copass-original-fail",
    attemptedAt: "2026-12-14T00:00:00.000Z",
    record: failRecord({
      runKey: "va-a03-untagged-copass-original-fail",
      stage: "TOOL_EXECUTION",
      withCorrelation: true,
    }),
    claim: faultClaim("VA-A03"),
  });
  const retestPass = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-untagged-copass-retest-pass",
    attemptedAt: "2026-12-14T02:00:00.000Z",
    record: passRecord({ runKey: "va-a03-untagged-copass-retest-pass" }),
    retestOf: { fixTaskId: FAULT_TASK },
  });
  // Later than the tagged retest, same candidate SHA/profile/case, but
  // itself an untagged *pass* -- the case has not regressed, it is simply
  // still passing under a routine subsequent run that was never submitted
  // as an explicit retest claim.
  const laterUntaggedPass = attempt({
    candidateSha: CANDIDATE_B,
    profile: PROFILE_MEDIA,
    evidenceClass: DETERMINISTIC,
    caseId: "VA-A03",
    runKey: "va-a03-untagged-copass-pass",
    attemptedAt: "2026-12-14T03:00:00.000Z",
    record: passRecord({ runKey: "va-a03-untagged-copass-pass" }),
  });
  const result = reconcileMilestoneEvidenceForTesting(d1OnlyCaseMap, [
    originalFailure,
    retestPass,
    laterUntaggedPass,
  ]);
  const reconciled = result.cases.find((entry) => entry.caseId === "VA-A03");
  assert.deepEqual(
    reconciled.attempts[0].gaps,
    [],
    "an untagged later pass that does not regress the case must not block a genuinely fulfilled remediation",
  );
});

test("formal report binds each complete retest to its own scope and case runs", async () => {
  const cases = loadCaseMap();
  const fixTaskId = "VOICE-E2E-CI-001";
  const retestScope = ["VA-A03", "VA-A04"];
  const original = attempt({
    caseId: "VA-A03",
    candidateSha: CANDIDATE_A,
    profile: PROFILE_LIVE,
    evidenceClass: LIVE,
    attemptedAt: "2026-12-14T00:00:00.000Z",
    runKey: "blocked-original",
    record: blockedRecord({}),
    claim: { layer: "environment", owner: fixTaskId, fixTaskId, retestScope },
  });
  async function pass(caseId, scopeSeed, hour, candidateSha = CANDIDATE_B) {
    const run = {
      caseId,
      candidateSha,
      profile: PROFILE_LIVE,
      runKey: `retest-${scopeSeed}-${caseId}-${hour}`,
    };
    const input = attempt({
      ...run,
      scopeSeed,
      evidenceClass: LIVE,
      attemptedAt: `2026-12-14T0${hour}:00:00.000Z`,
      record: livePassRecord(run),
      retestOf: { fixTaskId },
    });
    input.artifactVerification = await genuineArtifactVerificationFor(input);
    return input;
  }
  const first = [await pass("VA-A03", "x", 1), await pass("VA-A04", "x", 4)];
  const second = [await pass("VA-A03", "y", 3), await pass("VA-A04", "y", 2)];
  assert.notEqual(first[0].pins.scopeSha256, second[0].pins.scopeSha256);
  function expectedGroup(runs) {
    return {
      fixTaskId,
      candidateSha: CANDIDATE_B,
      profile: PROFILE_LIVE,
      scopeSha256: runs[0].pins.scopeSha256,
      cases: runs.map(({ bundle, attemptedAt }) => ({
        caseId: bundle.cases[0].caseId,
        runIdHash: bundle.run.runIdHash,
        attemptedAt,
      })),
    };
  }
  const expected = [first, second]
    .map(expectedGroup)
    .sort((a, b) => a.scopeSha256.localeCompare(b.scopeSha256));

  function checkReport(inputs, evidence) {
    const report = reconcileMilestoneEvidence(cases, inputs);
    assert.deepEqual(report.rejected, []);
    assert.equal(report.denominator, 86);
    const a03 = report.cases.find((item) => item.caseId === "VA-A03");
    const blocked = a03.attempts[0];
    assert.equal(blocked.formalStatus, "blocked");
    assert.equal(a03.owner, "VCS-CLEANUP-001");
    assert.equal(blocked.remediation.layer, "environment");
    assert.equal(blocked.remediation.owner, "VOICE-E2E-CI-001");
    assert.deepEqual(
      blocked.gaps,
      evidence.length ? [] : ["pending_remediation_verification"],
    );
    assert.deepEqual(blocked.retestEvidence, evidence);
    assert.deepEqual(a03.byScope[0].attempts[0].retestEvidence, evidence);
    assert.deepEqual(a03.byScope[0].gaps, blocked.gaps);
    return report;
  }
  const inputs = [original, ...first, ...second];
  const report = checkReport(inputs, expected);
  assert.deepEqual(checkReport(inputs.toReversed(), expected), report);
  checkReport([original, ...first, second[1]], [expectedGroup(first)]);
  checkReport([original, first[0]], []);
  checkReport([original, first[0], second[1]], []);
  const otherVersion = await pass("VA-A04", "x", 7, "c".repeat(40));
  checkReport([original, first[0], otherVersion], []);
  checkReport(
    [original, first[0], { ...first[1], artifactVerification: undefined }],
    [],
  );
  checkReport(
    [
      original,
      first[0],
      { ...first[1], retestOf: { fixTaskId: "VOICE-E2E-SCENARIO-001" } },
    ],
    [],
  );

  // Unverified D2 evidence breaks both older groups on this candidate.
  // Only the scope with a fresh tagged verification can recover.
  const unverified = await pass("VA-A04", "z", 5);
  delete unverified.artifactVerification;
  checkReport([...inputs, unverified], []);
  const recovered = await pass("VA-A04", "x", 6);
  checkReport(
    [...inputs, unverified, recovered],
    [expectedGroup([first[0], recovered])],
  );
});

for (const status of ["fail", "blocked", "not_run"]) {
  test(`untagged ${status} invalidates a scoped pass until the same fix is retested`, async () => {
    const cases = loadCaseMap();
    const fixTaskId = "VCS-CLEANUP-001";
    const original = attempt({
      caseId: "VA-A03",
      candidateSha: CANDIDATE_A,
      profile: PROFILE_LIVE,
      evidenceClass: LIVE,
      attemptedAt: "2026-12-14T00:00:00.000Z",
      runKey: `original-${status}`,
      record: failRecord({
        runKey: `original-${status}`,
        stage: "TOOL_EXECUTION",
        withCorrelation: true,
      }),
      claim: {
        layer: "product",
        owner: fixTaskId,
        fixTaskId,
        retestScope: ["VA-A03", "VA-A04"],
      },
    });
    const history = [original];
    async function addPass(caseId, tag) {
      const run = {
        caseId,
        candidateSha: CANDIDATE_B,
        profile: PROFILE_LIVE,
        runKey: `pass-${status}-${history.length}`,
      };
      const pass = attempt({
        ...run,
        evidenceClass: LIVE,
        attemptedAt: `2026-12-14T0${history.length}:00:00.000Z`,
        record: livePassRecord(run),
        retestOf: { fixTaskId: tag },
      });
      pass.artifactVerification = await genuineArtifactVerificationFor(pass);
      history.push(pass);
    }
    function addRegression(attemptedAt, options = {}) {
      const runKey = `regression-${status}-${history.length}`;
      const record = {
        fail: () =>
          failRecord({
            runKey,
            stage: "TOOL_EXECUTION",
            withCorrelation: true,
          }),
        blocked: () => blockedRecord({}),
        not_run: () => ({ version: VERSION, status: "not_run" }),
      }[status]();
      history.push(
        attempt({
          caseId: "VA-A04",
          candidateSha: CANDIDATE_B,
          profile: PROFILE_LIVE,
          evidenceClass: LIVE,
          attemptedAt,
          runKey,
          record,
          ...options,
        }),
      );
    }
    function pending() {
      const result = reconcileMilestoneEvidence(cases, history);
      assert.deepEqual(result.rejected, []);
      const gap = "pending_remediation_verification";
      const a03 = result.cases.find((c) => c.caseId === "VA-A03");
      const originalScope = a03.byScope.find(
        (scope) => scope.candidateSha === CANDIDATE_A,
      );
      const pendingOnAttempt = a03.attempts[0].gaps.includes(gap);
      assert.equal(
        a03.attempts[0].retestEvidence.length,
        pendingOnAttempt ? 0 : 1,
      );
      assert.equal(originalScope.gaps.includes(gap), pendingOnAttempt);
      return pendingOnAttempt;
    }

    const otherFix = "VOICE-E2E-SCENARIO-001";
    await addPass("VA-A03", fixTaskId);
    await addPass("VA-A04", fixTaskId);
    assert.equal(pending(), false);

    addRegression("2026-12-14T03:00:00.000Z");
    assert.equal(pending(), true);
    await addPass("VA-A04", otherFix);
    assert.equal(pending(), true, "another fix cannot clear the original gap");
    await addPass("VA-A04", fixTaskId);
    assert.equal(pending(), false);

    // A different scope can arrive late. Its 05:30 regression invalidates
    // the 05:00 retest, even though we already saw another fix pass at 06:00.
    await addPass("VA-A04", otherFix);
    assert.equal(pending(), false);
    addRegression("2026-12-14T05:30:00.000Z", {
      scopeSeed: "-other-config",
      retestOf: { fixTaskId: otherFix },
    });
    assert.equal(pending(), true);
    await addPass("VA-A04", fixTaskId);
    assert.equal(pending(), false);
  });
}

function profileAttempt(profile, live, change = {}) {
  const args = {
    candidateSha: CANDIDATE_A,
    profile,
    caseId: "VA-L03",
    runKey: `profile-${profile}`,
  };
  const scope = buildScope({
    ...args,
    evidenceClass: live ? LIVE : DETERMINISTIC,
  });
  const record = live ? livePassRecord(args) : passRecord(args);
  Object.assign(scope, change.scope);
  if (change.label) record.evidenceLabel = change.label;
  if (change.mode) record.execution.observed.provider.mode = change.mode;
  return {
    candidateSha: args.candidateSha,
    profile,
    attemptedAt: "2026-12-14T00:00:00.000Z",
    ...buildBundle({ ...args, scope, record }),
  };
}

test("re-pinned mismatches and historical media get no artifact attestation or report credit", async () => {
  const oldClass = "D2_sip_audio_deterministic_provider";
  const oldLabel = "D2_deterministic_media_only";
  const badProfile = "evidence_profile_mismatch";
  const map = loadCaseMap();
  for (const [input, code] of [
    ...[
      DETERMINISTIC,
      "D1_contract_unit",
      "D1_real_db",
      oldClass,
      oldLabel,
    ].map((profile) => [profileAttempt(profile, true), badProfile]),
    ...[LIVE, oldClass, oldLabel].map((profile) => [
      profileAttempt(profile, false),
      badProfile,
    ]),
    [
      profileAttempt(LIVE, true, { scope: { provider: "deterministic" } }),
      "evidence_class_mismatch",
    ],
    [
      profileAttempt(DETERMINISTIC, false, {
        scope: { provider: "openai_realtime" },
      }),
      "evidence_class_mismatch",
    ],
    [
      profileAttempt(LIVE, true, { mode: "deterministic_media" }),
      "provider_scope_mismatch",
    ],
    [
      profileAttempt(DETERMINISTIC, false, { mode: "native_live" }),
      "provider_scope_mismatch",
    ],
    [
      profileAttempt(LIVE, true, { label: DETERMINISTIC }),
      "invalid_evidence_label",
    ],
    [
      profileAttempt(DETERMINISTIC, false, { label: LIVE }),
      "invalid_evidence_label",
    ],
    [
      profileAttempt(DETERMINISTIC, false, {
        scope: { evidenceClass: oldClass },
        label: oldLabel,
      }),
      "unexpected_value",
    ],
    [
      profileAttempt(DETERMINISTIC, false, { label: oldLabel }),
      "unexpected_value",
    ],
  ]) {
    await assert.rejects(genuineArtifactVerificationFor(input), { code });
    const report = reconcileMilestoneEvidence(map, [input]);
    assert.deepEqual(
      report.rejected.map((item) => item.code),
      [code],
    );
    assert.deepEqual(report.scopeReports, []);
    assert.equal(report.counts.passed, 0);
    assert.equal(report.counts.not_run, 77);
    assert.equal(report.cases.length, 86);
    assert.deepEqual(
      report.cases.find((row) => row.caseId === "VA-L03").attempts,
      [],
    );
  }
});

test("D1, canonical media and separately pinned profiles never borrow a live pass", async () => {
  const inputs = [
    profileAttempt("media_only_deterministic", false),
    profileAttempt("D1_contract_unit", false),
    profileAttempt("D1_real_db", false),
    profileAttempt(PROFILE_MEDIA, false),
    profileAttempt(LIVE, true),
    profileAttempt(PROFILE_LIVE, true),
  ];
  for (const input of inputs) {
    input.artifactVerification = await genuineArtifactVerificationFor(input);
  }
  const report = reconcileMilestoneEvidence(loadCaseMap(), inputs);
  assert.deepEqual(report.rejected, []);
  const row = report.cases.find((item) => item.caseId === "VA-L03");
  assert.equal(row.formalStatus, "per_scope");
  assert.equal(report.counts.passed, 0);
  assert.equal(report.scopeReports.length, inputs.length);
  for (const { profile, pins, artifactVerification } of inputs) {
    const live = profile === LIVE || profile === PROFILE_LIVE;
    const expected = live ? LIVE : "media_only_deterministic";
    const scope = report.scopeReports.find((item) => item.profile === profile);
    const entry = row.attempts.find((item) => item.profile === profile);
    assert.equal(scope.scopeSha256, pins.scopeSha256);
    assert.equal(scope.denominator, 86);
    assert.equal(scope.counts.not_applicable, 9);
    assert.equal(scope.counts.not_run, live ? 76 : 77);
    assert.equal(scope.counts.passed, Number(live));
    assert.equal(entry.formalStatus, live ? "passed" : "not_run");
    assert.equal(entry.evidenceLabel, expected);
    assert.equal(entry.bundleSummary.evidenceClass, expected);
    assert.equal(entry.bundleSummary.mediaOnlyPasses, Number(!live));
    assert.equal(entry.bundleSummary.structuralLivePasses, Number(live));
    assert.equal(artifactVerification.livePasses, Number(live));
    assert.equal(entry.artifactsVerified, true);
  }
});

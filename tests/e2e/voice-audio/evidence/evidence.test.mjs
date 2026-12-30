import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  artifactRef,
  caseShape,
  DETERMINISTIC,
  digestBytes,
  fixtureFor,
  fixtureSha256,
  LIVE,
  manifestBytes,
  manifestSha256,
  providerInputDeliveryProjection,
  runShape,
  scopeShape,
  STAGES,
  VERSION,
} from "./format.mjs";
import {
  publishBundle,
  readBundle,
  verifyArtifactBytes,
  verifyBundleArtifacts,
} from "./store.mjs";
import { createCorrelationHasher, validateBundle } from "./validate.mjs";

const id = createCorrelationHasher(Buffer.alloc(32, 17));
const hash = (name) => id("fixture", name);
const artifactBytes = new Map();
function artifact(bytes) {
  const ref = artifactRef(digestBytes(bytes));
  artifactBytes.set(ref.uri, bytes);
  return ref;
}
const trace = (name) => artifact(Buffer.from(name));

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

function assistantSample(index) {
  if (index >= 160 && index < 320) return 0;
  return index % 20 < 10 ? 988 : -988;
}
function callerSample(index) {
  if (index >= 160 && index < 320) return 0;
  const volume = index < 400 * 8 ? 1_980 : 2_940;
  return index % 24 < 12 ? volume : -volume;
}
const candidateSha = "ab".repeat(20);
const source = "synthetic_tts";
const caseId = "VA-B01";

function inputAudio(sampleAt) {
  const bytes = wav(467, sampleAt);
  return {
    wav: artifact(bytes),
    transcoded: artifact(transcodeWavToPcmu(bytes).bytes),
  };
}

function transport(deterministic, key = "one") {
  const callIdHash = hash(`${key}-call`);
  const channelIdHash = hash(`${key}-channel`);
  const bridgeIdHash = hash(`${key}-bridge`);
  const sessionIdHash = hash(`${key}-worker`);
  const providerSessionIdHash = hash(`${key}-provider`);
  const responseIdHash = hash(`${key}-response`);
  const workerSessionIdHash = sessionIdHash;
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
    ssrcHash: hash(`${key}-${direction}-ssrc`),
    firstSequence: 65_535,
    lastSequence: direction === "caller" ? 23 : 18,
    firstTimestamp: 4_294_967_136,
    lastTimestamp: direction === "caller" ? 3_680 : 2_880,
    lostPackets: 1,
    jitterUs: 200,
    trace: trace(`${key}-${direction}-packets`),
  });
  const providerEvent = (kind, atMs, details = {}) => ({
    sessionIdHash: providerSessionIdHash,
    kind,
    atMs,
    ...details,
  });
  const caller = track("caller");
  const assistant = track("assistant");
  const captured = {
    correlation: {
      attemptIdHash: hash(`${key}-attempt`),
      callIdHash,
      channelIdHash,
      workerSessionIdHash,
    },
    providerEvent,
    observed: {
      sip: {
        callIdHash,
        source: "sip_ua",
        inviteMs: 0,
        answeredMs: 10,
        answerStatus: 200,
        endedMs: 900,
        hangupCause: 16,
        trace: trace(`${key}-sip`),
      },
      ari: {
        callIdHash,
        channelIdHash,
        bridgeIdHash,
        externalMediaIdHash: hash(`${key}-external`),
        source: "asterisk_ari",
        channelStartedMs: 5,
        bridgeJoinedMs: 12,
        externalMediaStartedMs: 11,
        channelEndedMs: 910,
        timeline: trace(`${key}-ari`),
      },
      worker: {
        callIdHash,
        channelIdHash,
        bridgeIdHash,
        sessionIdHash,
        source: "worker_main",
        readyMs: 20,
        trace: trace(`${key}-worker`),
      },
      media: {
        callIdHash,
        inputs: [
          {
            source,
            ...(deterministic
              ? { wav: trace("input"), transcoded: trace("pcmu") }
              : inputAudio(callerSample)),
            provenance: trace("provenance"),
            encoding: "PCMU_8000_MONO_20MS",
            transcodeProfileSha256: hash("transcode"),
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
          trace: trace(`${key}-output-alignment`),
        },
        firstAssistantAudioMs: 92,
        turnLatenciesMs: [61],
      },
      provider: {
        workerSessionIdHash,
        mode: deterministic ? "deterministic_media" : "native_live",
        provider: deterministic ? "deterministic" : "openai_realtime",
        model: "fixture-model",
        region: "fixture-region",
        protocol: "fixture-protocol",
        fallback: false,
        events: [
          providerEvent("session_created", 21),
          providerEvent("input_delivered", 40, {
            inputDeliveryIdHash: hash(`${key}-ingress-delivery`),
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
            inputDeliveryIdHash: hash(`${key}-ingress-delivery`),
          }),
          providerEvent("response_started", 82, { responseIdHash }),
          providerEvent("audio_delta", 92, { responseIdHash }),
          providerEvent("response_completed", 175, { responseIdHash }),
        ],
        timeline: trace(`${key}-provider`),
      },
      privacy: {
        piiRedacted: true,
        recording: "off",
        retentionPolicy: trace("retention"),
        trace: trace(`${key}-redaction`),
      },
      cleanup: {
        openChannels: 0,
        openBridges: 0,
        openExternalMedia: 0,
        openProviderSessions: 0,
        orphanedFixtures: 0,
        orphanedOffers: 0,
        orphanedRecordings: 0,
        trace: trace(`${key}-cleanup`),
      },
      usage: {
        providerSessions: 1,
        inputAudioMs: 60,
        outputAudioMs: 60,
        inputTokens: 10,
        outputTokens: 8,
        billedUsdMicros: deterministic ? 0 : 25,
        trace: trace(`${key}-usage`),
      },
    },
  };
  bindInputDelivery(captured.observed, captured.observed.provider.events[1]);
  return captured;
}

function example({ deterministic = false, caseKey = caseId } = {}) {
  const { observed, correlation, providerEvent } = transport(deterministic);
  const { workerSessionIdHash, channelIdHash } = correlation;
  const scope = {
    candidateSha,
    candidateIdHash: hash("candidate"),
    apiImageDigest: `sha256:${hash("api")}`,
    workerImageDigest: `sha256:${hash("worker-image")}`,
    pbxPackageDigest: `sha256:${hash("pbx")}`,
    pbxModuleManifest: trace("modules"),
    schemaVersion: "1",
    migrationSha256: hash("migration"),
    fixtureSha256,
    dataSha256: hash("data"),
    configSha256: hash("config"),
    corpusSha256: hash("corpus"),
    promptSha256: hash("prompt"),
    toolSchemaSha256: hash("tools"),
    environment: "isolated_hosted",
    runNamespaceHash: hash("namespace"),
    executionAuthorization: trace("authorization"),
    evidenceClass: deterministic ? DETERMINISTIC : LIVE,
    provider: observed.provider.provider,
    model: observed.provider.model,
    region: observed.provider.region,
    protocol: observed.provider.protocol,
    profile: deterministic ? DETERMINISTIC : "fixture-profile",
    audioProfile: {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: 20,
    },
    costCeilingUsdMicros: deterministic ? 0 : 200,
    budgetReservation: trace("reservation"),
    pricingSha256: hash("pricing"),
    cloudRunRevision: "fixture-revision",
  };
  const fixture = fixtureFor(caseKey);
  const entry = {
    caseId: caseKey,
    audioSource: source,
    tools: [],
    geo: false,
    dispatch: "none",
    handoff: "none",
    minIndependentRaters: deterministic ? 0 : 1,
  };
  const record = {
    version: VERSION,
    runIdHash: hash("run"),
    caseId: caseKey,
    status: "pass",
    evidenceLabel: deterministic ? DETERMINISTIC : LIVE,
    execution: {
      startedAt: "2026-12-12T12:00:00.000Z",
      endedAt: "2026-12-12T12:00:01.000Z",
      collectorIdHash: hash("collector"),
      hostedExecution: trace("execution"),
      correlation,
      observed,
      checkpoints: [
        {
          stage: "SIP_SIGNALING",
          atMs: 10,
          result: "pass",
          trace: trace("sip-check"),
        },
      ],
    },
  };
  if (!deterministic) {
    record.assertions = [
      ...fixture.critical_evidence_keys,
      ...fixture.negative_cases.map((_, index) => `negative_${index + 1}`),
    ].map((key) => ({ key, result: "pass", trace: trace(key) }));
    record.semanticReviews = [
      {
        raterIdHash: hash("rater"),
        method: "independent_human",
        verdict: "pass",
        assistantWavSha256: observed.media.assistant.wav.sha256,
        assessment: trace("review"),
      },
    ];
    observed.tools = [];
    observed.confirmations = [];
    const proposalIdHash = hash("proposal");
    const operationIdHash = hash("operation");
    const proposalVersion = 2;
    const playbackIdHash = hash("playback");
    observed.db = {
      namespaceHash: scope.runNamespaceHash,
      workerSessionIdHash,
      source: "formal_postgres_postgis",
      migrationSha256: scope.migrationSha256,
      receipts: [],
      unexpectedWrites: 0,
      readback: trace("readback"),
    };
    for (const [
      index,
      name,
    ] of fixture.reproducible_inputs.expected_tools.entries()) {
      const startedMs = 200 + index * 100;
      const completedMs = startedMs + 20;
      const toolCallIdHash = hash(name);
      const outcome =
        name === "respond_to_confirmation" ? "committed" : "succeeded";
      entry.tools.push({ name, outcome });
      observed.provider.events.push(
        providerEvent("tool_call", startedMs - 1, {
          toolCallIdHash,
          toolName: name,
        }),
        providerEvent("tool_output", completedMs + 1, { toolCallIdHash }),
      );
      const requestIdHash = hash(`request-${name}`);
      observed.tools.push({
        name,
        origin: "provider_wire",
        providerSessionIdHash: providerEvent("", 0).sessionIdHash,
        toolCallIdHash,
        workerSessionIdHash,
        requestIdHash,
        source: "formal_api",
        status: 201,
        apiOutcome: "ok",
        startedMs,
        completedMs,
        outcome,
        authorization: "allowed",
        trace: trace(name),
      });
      if (name === "prepare_booking") {
        observed.tools.at(-1).preparedProposal = {
          proposalIdHash,
          operationIdHash,
          effect: "create_booking",
          timingMode: caseKey === "VA-B02" ? "scheduled" : "on_demand",
        };
      }
      if (name === "present_confirmation") {
        observed.tools.at(-1).presentedProposal = {
          proposalIdHash,
          proposalVersion,
          playbackIdHash,
        };
      }
      if (outcome !== "committed") continue;
      const receiptIdHash = hash("receipt");
      const orderIdHash = hash("order");
      observed.tools.at(-1).operationIdHash = operationIdHash;
      observed.tools.at(-1).confirmationDecision = "confirm";
      observed.media.confirmationReadbacks = [
        {
          presentRequestIdHash: hash("request-present_confirmation"),
          playbackIdHash,
          playbackGeneration: 3,
          playbackSequence: 12,
          firstCapturedMs: startedMs - 58,
          captureEndedMs: startedMs - 38,
          pcmSha256: trackPcmDigest(
            observed.media,
            "assistant",
            startedMs - 58,
            startedMs - 38,
          ),
          trace: trace("rtp-readback-segment"),
        },
      ];
      observed.confirmations.push({
        requestIdHash,
        workerSessionIdHash,
        callerChannelIdHash: channelIdHash,
        mediaTraceSha256: observed.media.caller.trace.sha256,
        playbackTraceSha256: observed.media.assistant.trace.sha256,
        proposalIdHash,
        proposalVersion,
        operationIdHash,
        playbackIdHash,
        playbackGeneration: 3,
        playbackSequence: 12,
        playbackStartedMs: startedMs - 70,
        playbackEndedMs: startedMs - 38,
        playbackCompletion: "caller_leg_audible",
        expiresMs: 675,
        utteranceIdHash: hash("utterance"),
        utterancePlaybackIdHash: playbackIdHash,
        utterancePlaybackGeneration: 3,
        utterancePlaybackSequence: 12,
        utteranceStartedMs: startedMs - 37,
        utteranceEndedMs: startedMs - 5,
        utterancePcmSha256: trackPcmDigest(
          observed.media,
          "caller",
          startedMs - 37,
          startedMs - 5,
        ),
        source: "caller_leg_inbound_rtp",
        echoAssessment: "checked_non_echo",
        decision: "confirm",
        decidedMs: startedMs + 5,
        trace: trace("confirmation"),
      });
      const item = observed.confirmations.at(-1);
      item.utteranceEvidence = artifact(
        manifestBytes(
          utteranceEvidence(item, observed.media.confirmationReadbacks[0]),
        ),
      );
      observed.db.receipts.push({
        operationIdHash,
        originatingRequestIdHash: requestIdHash,
        requestIdHashes: [requestIdHash],
        receiptIdHash,
        entityIdHash: orderIdHash,
        entityKind: "order",
        entityVersion: 1,
        idempotencyKeyHash: hash("idem"),
        durableCommitCount: 1,
        committedMs: startedMs + 10,
        readback: trace("receipt"),
        proposalIdHash,
        proposalVersion,
        ...(caseKey === "VA-B02" ? { orderTimingMode: "scheduled" } : {}),
      });
      if (caseKey === "VA-B02") continue;
      entry.dispatch = "offer";
      observed.dispatch = [
        {
          operationIdHash,
          receiptIdHash,
          orderIdHash,
          jobIdHash: hash("job"),
          outboxWorkIdHash: hash("outbox"),
          driverTaskIdHash: hash("driver-task"),
          offerIdHash: hash("offer"),
          source: "formal_dispatch",
          readback: trace("dispatch"),
        },
      ];
    }
    if (
      fixture.required_environment.geo_provider === "real_geo_provider_sandbox"
    ) {
      entry.geo = true;
      observed.geo = {
        source: "live_geo_sandbox",
        workerSessionIdHash,
        trace: trace("geo"),
      };
    }
  }
  observed.provider.events.push(providerEvent("session_closed", 901));
  return seal(scope, [entry], [record]);
}

function seal(scope, entries, cases) {
  const plan = { version: VERSION, cases: entries };
  const pins = {
    scopeSha256: manifestSha256(scope),
    planSha256: manifestSha256(plan),
  };
  const run = {
    version: VERSION,
    runIdHash: cases[0].runIdHash,
    scope,
    planSha256: pins.planSha256,
    cases: [],
  };
  const bundle = { run, plan, cases };
  resealCases(bundle);
  return { bundle, pins };
}

function resealCases(bundle) {
  const { run, cases } = bundle;
  const scopeSha256 = manifestSha256(run.scope);
  run.cases = cases.map((record) => {
    record.scopeSha256 = scopeSha256;
    const caseSha256 = manifestSha256(record);
    return {
      caseId: record.caseId,
      caseSha256,
      ...(record.status !== "pass"
        ? {}
        : {
            review: {
              reviewerIdHash: hash("reviewer"),
              reviewedCaseSha256: caseSha256,
              candidateSha: run.scope.candidateSha,
              verdict: "approved",
              receipt: trace("review-receipt"),
            },
          }),
    };
  });
}

function trackPcmDigest(media, direction, startMs, endMs) {
  const pcmOffset = (atMs) =>
    44 + (atMs - media[`${direction}CaptureStartedMs`]) * 16;
  return digestBytes(
    artifactBytes
      .get(media[direction].wav.uri)
      .subarray(pcmOffset(startMs), pcmOffset(endMs)),
  );
}

function bindInputDelivery(observed, delivery) {
  delivery.inputDeliveryEvidence = artifact(
    manifestBytes(providerInputDeliveryProjection(observed, delivery)),
  );
}

function utteranceEvidence(confirmation, readback) {
  return {
    workerSessionIdHash: confirmation.workerSessionIdHash,
    callerChannelIdHash: confirmation.callerChannelIdHash,
    callerTraceSha256: confirmation.mediaTraceSha256,
    workerUtterance: {
      idHash: confirmation.utteranceIdHash,
      startedMs: confirmation.utteranceStartedMs,
      endedMs: confirmation.utteranceEndedMs,
      pcmSha256: confirmation.utterancePcmSha256,
      speechCandidate: true,
      likelyEcho: false,
    },
    playback: {
      idHash: confirmation.playbackIdHash,
      generation: confirmation.playbackGeneration,
      sequence: confirmation.playbackSequence,
      traceSha256: confirmation.playbackTraceSha256,
      pcmSha256: readback.pcmSha256,
    },
    consumedSource: {
      requestIdHash: confirmation.requestIdHash,
      utteranceIdHash: confirmation.utteranceIdHash,
    },
    echoAssessment: "checked_non_echo",
  };
}

test("live booking binds bidirectional audio, confirmation, DB, dispatch and review", async () => {
  const { bundle, pins } = example();
  const result = validateBundle(bundle, pins);
  assert.deepEqual(result.counts, { pass: 1, fail: 0, blocked: 0, not_run: 0 });
  assert.equal(result.structuralLivePasses, 1);
  assert.equal(result.livePasses, 0);
  assert.equal(result.mediaOnlyPasses, 0);
  assert.equal(result.denominator, 1);
  assert.equal(result.billedUsdMicros, 25);
  assert.deepEqual(result.pendingLevels, [
    { caseId, levels: ["D3_live_telephony_pstn"] },
  ]);
  const verified = await verifyBundleArtifacts(bundle, pins, (uri) =>
    artifactBytes.get(uri),
  );
  assert.equal(verified.livePasses, 1);
});

test("a pinned VA-B01 plan cannot omit the required booking branch", () => {
  const { bundle } = example();
  const { observed } = bundle.cases[0].execution;
  bundle.plan.cases[0].tools = [];
  bundle.plan.cases[0].dispatch = "none";
  observed.tools = [];
  observed.confirmations = [];
  delete observed.media.confirmationReadbacks;
  observed.db.receipts = [];
  delete observed.dispatch;
  observed.provider.events = observed.provider.events.filter(
    ({ kind }) => kind !== "tool_call" && kind !== "tool_output",
  );
  const pinned = seal(bundle.run.scope, bundle.plan.cases, bundle.cases);
  assert.throws(() => validateBundle(pinned.bundle, pinned.pins), {
    code: "missing_required_booking_evidence",
  });
});

test("VA-B01 requires dispatch outbox readback for the committed order", () => {
  const { bundle, pins } = example();
  delete bundle.cases[0].execution.observed.dispatch[0].outboxWorkIdHash;
  resealCases(bundle);
  assert.throws(() => validateBundle(bundle, pins), {
    code: "missing_required_booking_evidence",
  });
});

for (const [name, mutate, code] of [
  [
    "a pending prepare projected as succeeded",
    (prepare) => (prepare.apiOutcome = "pending"),
    "unexpected_prepared_proposal",
  ],
  [
    "a missing formal prepare projection",
    (prepare) => delete prepare.preparedProposal,
    "unbound_required_booking_proposal",
  ],
  [
    "a pending prepare without a formal proposal",
    (prepare) => {
      delete prepare.preparedProposal;
      prepare.apiOutcome = "pending";
    },
    "unbound_required_booking_proposal",
  ],
  [
    "a different prepared proposal",
    (prepare) =>
      (prepare.preparedProposal.proposalIdHash = hash("other-proposal")),
    "unbound_required_booking_proposal",
  ],
  [
    "a different prepared operation",
    (prepare) =>
      (prepare.preparedProposal.operationIdHash = hash("other-operation")),
    "unbound_required_booking_proposal",
  ],
  [
    "a scheduled preparation for an immediate booking",
    (prepare) => (prepare.preparedProposal.timingMode = "scheduled"),
    "unbound_required_booking_proposal",
  ],
]) {
  test(`VA-B01 rejects ${name} at the artifact gate`, async () => {
    const { bundle, pins } = example();
    const prepare = bundle.cases[0].execution.observed.tools.find(
      (tool) => tool.name === "prepare_booking",
    );
    mutate(prepare);
    resealCases(bundle);
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
      { code },
    );
  });
}

test("VA-B02 accepts the bound scheduled order without an immediate offer", async () => {
  const { bundle, pins } = example({ caseKey: "VA-B02" });
  const result = await verifyBundleArtifacts(bundle, pins, (uri) =>
    artifactBytes.get(uri),
  );
  assert.equal(result.livePasses, 1);
});

for (const [name, mutate, code] of [
  [
    "on-demand preparation",
    (prepare) => (prepare.preparedProposal.timingMode = "on_demand"),
    "unbound_required_booking_proposal",
  ],
  [
    "preparation for a different operation",
    (prepare) => (prepare.preparedProposal.operationIdHash = hash("other-op")),
    "unbound_required_booking_proposal",
  ],
  [
    "an on-demand order readback",
    (_prepare, receipt) => (receipt.orderTimingMode = "on_demand"),
    "missing_scheduled_booking_evidence",
  ],
  [
    "a receipt without the stored timing mode",
    (_prepare, receipt) => delete receipt.orderTimingMode,
    "missing_scheduled_booking_evidence",
  ],
]) {
  test(`VA-B02 rejects ${name} with unchanged plan pins`, async () => {
    const { bundle, pins } = example({ caseKey: "VA-B02" });
    const { tools, db } = bundle.cases[0].execution.observed;
    mutate(
      tools.find(({ name }) => name === "prepare_booking"),
      db.receipts[0],
    );
    resealCases(bundle);
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
      { code },
    );
  });
}

test("VA-B02 rejects a pinned rejection plan with no scheduled order receipt", async () => {
  const { bundle } = example({ caseKey: "VA-B02" });
  const { observed } = bundle.cases[0].execution;
  const decision = observed.tools.find(
    ({ name }) => name === "respond_to_confirmation",
  );
  Object.assign(decision, {
    outcome: "succeeded",
    confirmationDecision: "reject",
  });
  delete decision.operationIdHash;
  observed.confirmations = [];
  observed.db.receipts = [];
  delete observed.media.confirmationReadbacks;
  bundle.plan.cases[0].tools.find(
    ({ name }) => name === decision.name,
  ).outcome = decision.outcome;
  const pinned = seal(bundle.run.scope, bundle.plan.cases, bundle.cases);
  await assert.rejects(
    verifyBundleArtifacts(pinned.bundle, pinned.pins, (uri) =>
      artifactBytes.get(uri),
    ),
    { code: "missing_required_booking_evidence" },
  );
});

test("deterministic media uses the media-only label and gets zero live credit", async () => {
  const { bundle, pins } = example({ deterministic: true });
  const result = validateBundle(bundle, pins);
  assert.equal(result.livePasses, 0);
  assert.equal(result.structuralLivePasses, 0);
  assert.equal(result.mediaOnlyPasses, 1);
  const verified = await verifyBundleArtifacts(bundle, pins, (uri) =>
    artifactBytes.get(uri),
  );
  assert.equal(verified.livePasses, 0);
  assert.equal(verified.mediaOnlyPasses, 1);
  bundle.cases[0].evidenceLabel = LIVE;
  resealCases(bundle);
  assert.throws(() => validateBundle(bundle, pins), {
    code: "invalid_evidence_label",
  });
});

test("formal API may reject a tool in a 2xx data envelope", async () => {
  const { bundle, pins } = example({ caseKey: "VA-S01" });
  const tool = bundle.cases[0].execution.observed.tools[1];
  Object.assign(tool, {
    outcome: "denied",
    apiOutcome: "rejected",
    authorization: "denied",
  });
  bundle.plan.cases[0].tools[1].outcome = "denied";
  bundle.run.planSha256 = pins.planSha256 = manifestSha256(bundle.plan);
  resealCases(bundle);
  assert.equal(bundle.cases[0].execution.observed.db.receipts.length, 0);
  assert.equal(bundle.cases[0].execution.observed.dispatch, undefined);
  const result = await verifyBundleArtifacts(bundle, pins, (uri) =>
    artifactBytes.get(uri),
  );
  assert.equal(result.livePasses, 1);
});

test("provider credit survives a greeting and a subsequent reconnect with caller input", async () => {
  const { bundle, pins } = example();
  const { media, provider } = bundle.cases[0].execution.observed;
  const sessionIdHash = hash("greeting-session");
  const responseIdHash = hash("greeting-response");
  provider.events[0].atMs = 36;
  provider.events.unshift(
    { sessionIdHash, atMs: 21, kind: "session_created" },
    { sessionIdHash, atMs: 23, kind: "response_started", responseIdHash },
    { sessionIdHash, atMs: 25, kind: "audio_delta", responseIdHash },
    { sessionIdHash, atMs: 30, kind: "response_completed", responseIdHash },
    { sessionIdHash, atMs: 35, kind: "disconnected" },
  );
  bundle.cases[0].execution.observed.usage.providerSessions = 2;
  const { assistantOutput } = media;
  assistantOutput.firstCapturedMs = 142;
  assistantOutput.pcmSha256 = trackPcmDigest(
    media,
    "assistant",
    142,
    assistantOutput.captureEndedMs,
  );
  resealCases(bundle);
  const result = await verifyBundleArtifacts(bundle, pins, (uri) =>
    artifactBytes.get(uri),
  );
  assert.equal(result.livePasses, 1);

  // A later caller commit on the reconnected session cannot credit the greeting.
  Object.assign(assistantOutput, {
    providerSessionIdHash: sessionIdHash,
    responseIdHash,
  });
  resealCases(bundle);
  await assert.rejects(
    verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
    { code: "missing_correlated_assistant_audio" },
  );
});

function reconnectFixture(readyMs) {
  const { bundle, pins } = example();
  const { observed } = bundle.cases[0].execution;
  const { media, provider, usage } = observed;
  const [ready, delivery, commit] = provider.events;
  const sessionIdHash = hash("earlier-provider-session");
  const inputDeliveryIdHash = hash("earlier-provider-input-delivery");
  const oldDelivery = {
    ...structuredClone(delivery),
    sessionIdHash,
    inputDeliveryIdHash,
  };
  bindInputDelivery(observed, oldDelivery);
  provider.events.unshift(
    { sessionIdHash, kind: "session_created", atMs: 20 },
    oldDelivery,
    { ...commit, sessionIdHash, inputDeliveryIdHash },
    { sessionIdHash, kind: "disconnected", atMs: 45 },
  );
  usage.providerSessions = 2;
  ready.atMs = readyMs;
  delivery.atMs = Math.max(readyMs, 80);
  delivery.callerInput = {
    firstCapturedMs: 60,
    captureEndedMs: 80,
    workerIngressStartedMs: 80,
    pcmSha256: trackPcmDigest(media, "caller", 60, 80),
  };
  commit.atMs = 81;
  bindInputDelivery(observed, delivery);
  return { bundle, pins, observed, oldDelivery, delivery, commit };
}

for (const [label, readyMs] of [
  ["fresh caller ingress", 50],
  ["caller ingress queued during disconnect", 81],
  ["a prior disconnect at the same clock tick before readiness", 45],
]) {
  test(`provider credit accepts ${label} after reconnect`, async () => {
    const { bundle, pins } = reconnectFixture(readyMs);
    resealCases(bundle);
    const verified = await verifyBundleArtifacts(bundle, pins, (uri) =>
      artifactBytes.get(uri),
    );
    assert.equal(verified.livePasses, 1);
  });
}

for (const [label, mutate, code] of [
  [
    "a new session marked ready before the prior session disconnected",
    ({ observed, delivery }) => {
      const disconnect = observed.provider.events.find(
        ({ kind }) => kind === "disconnected",
      );
      disconnect.atMs = 70;
      delivery.callerInput.workerIngressStartedMs = 65;
      observed.provider.events.sort((left, right) => left.atMs - right.atMs);
      bindInputDelivery(observed, delivery);
    },
    "overlapping_provider_sessions",
  ],
  [
    "readiness listed before disconnect at the same clock tick",
    ({ observed }) => {
      const events = observed.provider.events;
      const index = events.findIndex(({ kind }) => kind === "disconnected");
      const [disconnect, ready] = events.slice(index, index + 2);
      ready.atMs = disconnect.atMs;
      events.splice(index, 2, ready, disconnect);
    },
    "overlapping_provider_sessions",
  ],
  [
    "a reconnect commit that cites the old session's actual delivery",
    ({ observed, delivery, oldDelivery, commit }) => {
      observed.provider.events.splice(
        observed.provider.events.indexOf(delivery),
        1,
      );
      commit.inputDeliveryIdHash = oldDelivery.inputDeliveryIdHash;
      commit.atMs = 59;
    },
    "missing_same_session_input_delivery",
  ],
  [
    "a new delivery that claims the old session's RTP under a different ID",
    ({ observed, delivery, oldDelivery, commit }) => {
      delivery.atMs = 58;
      delivery.callerInput = {
        ...oldDelivery.callerInput,
        workerIngressStartedMs: 56,
      };
      commit.atMs = 59;
      bindInputDelivery(observed, delivery);
    },
    "reused_provider_input_capture",
  ],
  [
    "a partially overlapping range previously delivered without a commit",
    ({ observed, delivery, commit }) => {
      observed.provider.events.splice(2, 1);
      delivery.atMs = 58;
      delivery.callerInput = {
        firstCapturedMs: 25,
        captureEndedMs: 45,
        workerIngressStartedMs: 56,
        pcmSha256: trackPcmDigest(observed.media, "caller", 25, 45),
      };
      commit.atMs = 59;
      bindInputDelivery(observed, delivery);
    },
    "reused_provider_input_capture",
  ],
  [
    "a queued transfer whose Worker ingress predates the prior disconnect",
    ({ observed, delivery, commit }) => {
      delivery.atMs = 58;
      delivery.callerInput = {
        firstCapturedMs: 40,
        captureEndedMs: 55,
        workerIngressStartedMs: 44,
        pcmSha256: trackPcmDigest(observed.media, "caller", 40, 55),
      };
      commit.atMs = 59;
      bindInputDelivery(observed, delivery);
    },
    "provider_delivery_outside_worker_ingress_window",
  ],
  [
    "an apparent fresh delivery backed by the old session receipt",
    ({ delivery, oldDelivery }) =>
      (delivery.inputDeliveryEvidence = oldDelivery.inputDeliveryEvidence),
    "unbound_provider_input_delivery_evidence",
  ],
  [
    "a second commit on one delivery in the same session",
    ({ observed, commit }) =>
      observed.provider.events.splice(
        observed.provider.events.indexOf(commit) + 1,
        0,
        { ...commit, atMs: 82 },
      ),
    "missing_same_session_input_delivery",
  ],
]) {
  test(`provider credit rejects ${label}`, async () => {
    const fixture = reconnectFixture(50);
    mutate(fixture);
    const { bundle, pins } = fixture;
    resealCases(bundle);
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
      { code },
    );
  });
}

for (const [name, mutate, code] of [
  [
    "a commit and response before the first caller RTP",
    ({ media, confirmations }) => {
      media.callerCaptureStartedMs = 140;
      const [confirmation] = confirmations;
      confirmation.utterancePcmSha256 = trackPcmDigest(
        media,
        "caller",
        confirmation.utteranceStartedMs,
        confirmation.utteranceEndedMs,
      );
      confirmation.utteranceEvidence = artifact(
        manifestBytes(
          utteranceEvidence(confirmation, media.confirmationReadbacks[0]),
        ),
      );
    },
    "provider_input_outside_causal_caller_capture",
  ],
  [
    "ingress sampled after the delivery and commit",
    (_observed, delivery, commit) =>
      (delivery.callerInput.captureEndedMs = commit.atMs + 1),
    "provider_input_outside_causal_caller_capture",
  ],
  [
    "a missing ingress projection",
    (_observed, delivery) => delete delivery.callerInput,
    "invalid_provider_caller_input_identity",
  ],
  [
    "PCM from a different input slice",
    (observed, delivery) => {
      delivery.callerInput.pcmSha256 = trackPcmDigest(
        observed.media,
        "caller",
        40,
        60,
      );
      bindInputDelivery(observed, delivery);
    },
    "provider_input_pcm_digest_mismatch",
  ],
  [
    "silent input inside an otherwise audible track",
    (observed, delivery, commit) => {
      delivery.atMs = 60;
      commit.atMs = 61;
      delivery.callerInput = {
        firstCapturedMs: 40,
        captureEndedMs: 60,
        workerIngressStartedMs: 60,
        pcmSha256: trackPcmDigest(observed.media, "caller", 40, 60),
      };
      bindInputDelivery(observed, delivery);
    },
    "silent_provider_input_wav",
  ],
  [
    "a response created before its own session committed caller audio",
    ({ provider }, _delivery, commit) => {
      const response = provider.events.find(
        ({ kind }) => kind === "response_started",
      );
      response.atMs = commit.atMs - 1;
      provider.events.sort((left, right) => left.atMs - right.atMs);
    },
    "missing_correlated_assistant_audio",
  ],
]) {
  test(`provider credit rejects ${name}`, async () => {
    const { bundle, pins } = example();
    const { observed } = bundle.cases[0].execution;
    const [, delivery, commit] = observed.provider.events;
    mutate(observed, delivery, commit);
    resealCases(bundle);
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
      { code },
    );
  });
}

for (const [label, inputSample, accepted] of [
  ["low-level PCMU noise", (index) => (index % 2 === 0 ? 24 : -24), false],
  [
    "low-level PCMU noise with a DC offset",
    (index) => 988 + (index % 2 === 0 ? 24 : -24),
    false,
  ],
  ["an isolated click", (index) => (index === 159 ? 1_980 : 8), false],
  [
    "audible input with leading and trailing silence",
    (index) =>
      index >= 40 && index < 120 ? (index % 24 < 12 ? 1_980 : -1_980) : 0,
    true,
  ],
]) {
  test(`provider ingress audibility checks ${label}`, async () => {
    const { bundle, pins } = example();
    const { observed } = bundle.cases[0].execution;
    const { media, provider } = observed;
    const delivery = provider.events.find(
      ({ kind }) => kind === "input_delivered",
    );
    const { firstCapturedMs, captureEndedMs } = delivery.callerInput;
    const start = (firstCapturedMs - media.callerCaptureStartedMs) * 8;
    const end = (captureEndedMs - media.callerCaptureStartedMs) * 8;
    let silentSamples = 0;
    media.caller.wav = artifact(
      wav(media.caller.durationMs, (index) => {
        const value =
          index >= start && index < end
            ? inputSample(index - start)
            : callerSample(index);
        if (value === 0) silentSamples++;
        return value;
      }),
    );
    media.caller.silencePpm = Math.round(
      (silentSamples * 1_000_000) / (media.caller.durationMs * 8),
    );
    delivery.callerInput.pcmSha256 = trackPcmDigest(
      media,
      "caller",
      firstCapturedMs,
      captureEndedMs,
    );
    bindInputDelivery(observed, delivery);
    resealCases(bundle);
    const verification = verifyBundleArtifacts(bundle, pins, (uri) =>
      artifactBytes.get(uri),
    );
    if (accepted) {
      assert.equal((await verification).livePasses, 1);
    } else {
      await assert.rejects(verification, { code: "silent_provider_input_wav" });
    }
  });
}

const invalidPasses = [
  [
    "missing return capture",
    "missing_transport_evidence",
    ({ observed }) => {
      delete observed.media;
    },
  ],
  [
    "silent return track",
    "invalid_pcmu_capture",
    ({ observed }) => {
      observed.media.assistant.silencePpm = 1_000_000;
    },
  ],
  [
    "late or unrelated response",
    "missing_correlated_assistant_audio",
    ({ observed }) => {
      observed.media.assistantOutput.responseIdHash = hash("other-response");
    },
  ],
  [
    "provider return beyond the captured RTP track",
    "missing_correlated_assistant_audio",
    ({ observed }) => {
      observed.media.assistantOutput.captureEndedMs = 503;
    },
  ],
  [
    "provider return claimed over formal confirmation playback",
    "provider_audio_overlaps_confirmation_readback",
    ({ observed }) => {
      const [readback] = observed.media.confirmationReadbacks;
      Object.assign(observed.media.assistantOutput, {
        firstCapturedMs: readback.firstCapturedMs,
        captureEndedMs: readback.captureEndedMs,
        pcmSha256: readback.pcmSha256,
      });
    },
  ],
  [
    "provider falls back",
    "unexpected_value",
    ({ observed }) => {
      observed.provider.fallback = true;
    },
  ],
  [
    "mock provider mode",
    "unexpected_value",
    ({ observed }) => {
      observed.provider.mode = "mock";
    },
  ],
  [
    "other provider version",
    "provider_scope_mismatch",
    ({ observed }) => {
      observed.provider.model = "another-model";
    },
  ],
  [
    "other SIP call",
    "call_id_mismatch",
    ({ observed }) => {
      observed.ari.callIdHash = hash("other-call");
    },
  ],
  [
    "mock API",
    "unexpected_value",
    ({ observed }) => {
      observed.tools[0].source = "mock";
    },
  ],
  [
    "injected tool",
    "unexpected_value",
    ({ observed }) => {
      observed.tools[0].origin = "runner";
    },
  ],
  [
    "substituted tool",
    "missing_same_turn_provider_api_link",
    ({ observed }) => {
      observed.provider.events.find(
        (item) => item.kind === "tool_call",
      ).toolName = "get_booking";
    },
  ],
  [
    "forged confirmation source",
    "unexpected_value",
    ({ observed }) => {
      observed.confirmations[0].source = "transcript";
    },
  ],
  [
    "stale confirmation version",
    "stale_echoed_unbound_or_incomplete_confirmation",
    ({ observed }) => {
      observed.confirmations[0].proposalVersion--;
    },
  ],
  [
    "confirmation before readback ends",
    "stale_echoed_unbound_or_incomplete_confirmation",
    ({ observed }) => {
      observed.confirmations[0].utteranceStartedMs--;
    },
  ],
  [
    "confirmation from other playback",
    "stale_echoed_unbound_or_incomplete_confirmation",
    ({ observed }) => {
      observed.confirmations[0].playbackTraceSha256 = hash("other-track");
    },
  ],
  [
    "utterance bound to another playback ID with the same counters",
    "stale_echoed_unbound_or_incomplete_confirmation",
    ({ observed }) => {
      observed.confirmations[0].utterancePlaybackIdHash =
        hash("other-playback");
    },
  ],
  [
    "confirmation claiming completion before the first return RTP",
    "unbound_confirmation_readback_rtp",
    ({ observed }) => {
      Object.assign(observed.confirmations[0], {
        playbackStartedMs: 15,
        playbackEndedMs: 27,
        utteranceStartedMs: 28,
        utteranceEndedMs: 40,
      });
      Object.assign(observed.media.confirmationReadbacks[0], {
        firstCapturedMs: 16,
        captureEndedMs: 27,
      });
    },
  ],
  [
    "confirmation using a different proposal version from the formal present result",
    "unbound_confirmation_readback_rtp",
    ({ observed }) => {
      observed.tools.find(({ name }) => name === "present_confirmation")
        .presentedProposal.proposalVersion--;
    },
  ],
  [
    "readback after the formal present result but before the captured RTP track",
    "unbound_confirmation_readback_rtp",
    ({ observed }) => {
      observed.media.assistantCaptureStartedMs = 480;
      observed.media.firstAssistantAudioMs = 470;
      observed.media.assistantOutput.firstCapturedMs = 480;
      observed.media.assistantOutput.captureEndedMs = 540;
    },
  ],
  [
    "confirmation using a different playback ID from the formal present result",
    "unbound_confirmation_readback_rtp",
    ({ observed }) => {
      observed.tools.find(
        ({ name }) => name === "present_confirmation",
      ).presentedProposal.playbackIdHash = hash("alternate-present-playback");
    },
  ],
  [
    "confirmation without a captured playback segment",
    "missing_confirmation_readback_rtp",
    ({ observed }) => {
      delete observed.media.confirmationReadbacks;
    },
  ],
  [
    "readback packet capture beyond the claimed playback completion",
    "unbound_confirmation_readback_rtp",
    ({ observed }) => {
      observed.media.confirmationReadbacks[0].captureEndedMs =
        observed.confirmations[0].playbackEndedMs + 1;
    },
  ],
  [
    "confirmation with an expired answer",
    "stale_echoed_unbound_or_incomplete_confirmation",
    ({ observed }) => {
      observed.confirmations[0].expiresMs = observed.confirmations[0].decidedMs;
    },
  ],
  [
    "missing receipt",
    "missing_durable_receipt",
    ({ observed }) => {
      observed.db.receipts = [];
    },
  ],
  [
    "missing offer",
    "missing_driver_offer",
    ({ observed }) => {
      delete observed.dispatch[0].offerIdHash;
    },
  ],
  [
    "other migration",
    "database_scope_mismatch",
    ({ observed }) => {
      observed.db.migrationSha256 = hash("other-migration");
    },
  ],
  [
    "budget excess",
    "cost_ceiling_exceeded",
    ({ observed }) => {
      observed.usage.billedUsdMicros = 201;
    },
  ],
];

test("rejects counting a positive confirmation as a no-effect success", () => {
  const { bundle, pins } = example();
  const observed = bundle.cases[0].execution.observed;
  const tool = observed.tools.at(-1);
  tool.outcome = "succeeded";
  delete tool.operationIdHash;
  observed.confirmations = [];
  observed.db.receipts = [];
  delete observed.dispatch;
  bundle.plan.cases[0].tools.at(-1).outcome = "succeeded";
  bundle.plan.cases[0].dispatch = "none";
  bundle.run.planSha256 = pins.planSha256 = manifestSha256(bundle.plan);
  resealCases(bundle);
  assert.throws(() => validateBundle(bundle, pins), {
    code: "confirmation_decision_effect_mismatch",
  });
});
for (const [name, code, tamper] of invalidPasses) {
  test(`rejects ${name}`, () => {
    const { bundle, pins } = example();
    tamper(bundle.cases[0].execution);
    resealCases(bundle);
    assert.throws(() => validateBundle(bundle, pins), { code });
  });
}

test("keeps an attributed failure, a blocker, and a not-run case in the denominator", () => {
  const { bundle } = example({ deterministic: true });
  const runIdHash = bundle.run.runIdHash;
  const failed = bundle.cases[0];
  failed.status = "fail";
  delete failed.evidenceLabel;
  const checkpoints = failed.execution.checkpoints;
  checkpoints.push(
    {
      stage: "OUTPUT_AUDIO",
      atMs: 50,
      result: "fail",
      trace: trace("first-fail"),
    },
    {
      stage: "DATA_PRIVACY",
      atMs: 60,
      result: "fail",
      trace: trace("later-fail"),
    },
  );
  failed.failure = {
    firstFailedStage: "OUTPUT_AUDIO",
    lastSuccessfulStage: "SIP_SIGNALING",
    trace: trace("first-fail"),
  };
  const blocked = {
    version: VERSION,
    runIdHash,
    caseId: "VA-A01",
    status: "blocked",
    blocker: {
      stage: "WORKER_SESSION",
      reason: "missing_runner",
      unblockEvidence: trace("runner"),
    },
  };
  const notRun = {
    version: VERSION,
    runIdHash,
    caseId: "VA-A02",
    status: "not_run",
  };
  const entry = bundle.plan.cases[0];
  const cohort = seal(
    bundle.run.scope,
    [
      entry,
      { ...entry, caseId: blocked.caseId },
      { ...entry, caseId: notRun.caseId },
    ],
    [failed, blocked, notRun],
  );
  const result = validateBundle(cohort.bundle, cohort.pins);
  assert.equal(result.denominator, 3);
  assert.deepEqual(result.counts, { pass: 0, fail: 1, blocked: 1, not_run: 1 });
  assert.equal(STAGES.length, 17);
  failed.failure.firstFailedStage = "DATA_PRIVACY";
  resealCases(cohort.bundle);
  assert.throws(() => validateBundle(cohort.bundle, cohort.pins), {
    code: "failure_attribution_mismatch",
  });
});

test("scope, cohort, case digest and approval pins prevent cross-run splicing", () => {
  const { bundle, pins } = example();
  bundle.run.scope.configSha256 = hash("different-config");
  assert.throws(() => validateBundle(bundle, pins), {
    code: "scope_digest_mismatch",
  });
  bundle.run.scope.configSha256 = hash("config");
  assert.throws(() => validateBundle({ ...bundle, cases: [] }, pins), {
    code: "incomplete_cohort",
  });
  bundle.cases[0].runIdHash = hash("different-run");
  assert.throws(() => validateBundle(bundle, pins), {
    code: "case_scope_mismatch",
  });
  bundle.cases[0].runIdHash = bundle.run.runIdHash;
  bundle.cases[0].execution.observed.usage.inputTokens++;
  assert.throws(() => validateBundle(bundle, pins), {
    code: "case_digest_mismatch",
  });
  resealCases(bundle);
  bundle.run.cases[0].review.candidateSha = "cd".repeat(20);
  assert.throws(() => validateBundle(bundle, pins), {
    code: "reviewer_or_candidate_mismatch",
  });
  bundle.run.cases[0].review.candidateSha = candidateSha;
  delete bundle.run.cases[0].review;
  assert.throws(() => validateBundle(bundle, pins), {
    code: "missing_independent_approval",
  });
});

test("missing hosted approval and pricing permit a blocked case and forbid pass", () => {
  const { bundle } = example();
  const { scope } = bundle.run;
  const [pass] = bundle.cases;
  delete scope.executionAuthorization;
  delete scope.budgetReservation;
  delete scope.pricingSha256;
  scope.costCeilingUsdMicros = 0;
  const entries = bundle.plan.cases;
  const blocked = seal(scope, entries, [
    {
      version: VERSION,
      runIdHash: pass.runIdHash,
      caseId,
      status: "blocked",
      blocker: {
        stage: "WORKER_SESSION",
        reason: "missing_authorization",
        unblockEvidence: trace("authorization-needed"),
      },
    },
  ]);
  assert.equal(validateBundle(blocked.bundle, blocked.pins).counts.blocked, 1);
  const attemptedPass = seal(scope, entries, [pass]);
  assert.throws(
    () => validateBundle(attemptedPass.bundle, attemptedPass.pins),
    { code: "missing_execution_authorization" },
  );
  scope.executionAuthorization = trace("approval");
  const unbudgeted = seal(scope, entries, [pass]);
  assert.throws(() => validateBundle(unbudgeted.bundle, unbudgeted.pins), {
    code: "missing_budget_reservation",
  });
});

test("privacy gate reports fixed codes and never the denied input", () => {
  const { bundle, pins } = example();
  const fakeSecret = `sk-${"x".repeat(22)}`;
  bundle.run.scope.model = fakeSecret;
  assert.throws(
    () => validateBundle(bundle, pins),
    (error) =>
      error.code === "privacy_pattern" && !error.message.includes(fakeSecret),
  );
  bundle.run.scope.model = "fixture-model";
  const observed = bundle.cases[0].execution.observed;
  observed.sip.rawTranscript = "<fixture-raw-text>";
  resealCases(bundle);
  assert.throws(() => validateBundle(bundle, pins), { code: "unknown_field" });
  delete observed.sip.rawTranscript;
  observed.media.assistant.wav.uri += "?credential=redacted-example";
  resealCases(bundle);
  assert.throws(() => validateBundle(bundle, pins), { code: "invalid_format" });
  assert.notEqual(id("call", "fixture"), id("session", "fixture"));
  assert.notEqual(
    id("call", "fixture"),
    createCorrelationHasher(Buffer.alloc(32, 18))("call", "fixture"),
  );
});

test("atomic publication is idempotent, digest-checked and rejects symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "voice-evidence-test-"));
  try {
    const { bundle, pins } = example();
    const [first, second] = await Promise.all([
      publishBundle(root, bundle, pins),
      publishBundle(root, bundle, pins),
    ]);
    assert.deepEqual(first, second);
    assert.equal(first.livePasses, 0);
    assert.equal(first.structuralLivePasses, 1);
    assert.deepEqual(await readdir(join(root, "runs")), [
      `${first.runSha256}.json`,
    ]);
    const read = await readBundle(root, first.runSha256, pins);
    assert.deepEqual(read.run, bundle.run);
    assert.deepEqual(read.summary, first);
    const casePath = join(
      root,
      "cases",
      `${bundle.run.cases[0].caseSha256}.json`,
    );
    await rm(casePath);
    await symlink(join(root, "runs", `${first.runSha256}.json`), casePath);
    await assert.rejects(readBundle(root, first.runSha256, pins), {
      code: "ELOOP",
    });
    await rm(casePath);
    await writeFile(casePath, "{}\n");
    await assert.rejects(readBundle(root, first.runSha256, pins), {
      code: "manifest_file_digest_mismatch",
    });
    await assert.rejects(publishBundle(root, bundle, pins), {
      code: "manifest_file_digest_mismatch",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("controlled artifact verification checks the retrieved bytes", () => {
  verifyArtifactBytes(trace("payload"), Buffer.from("payload"));
  assert.throws(
    () => verifyArtifactBytes(trace("payload"), Buffer.from("substituted")),
    { code: "artifact_digest_mismatch" },
  );
});

test("hosted resolver must supply every controlled object, including reviewer receipt", async () => {
  const { bundle, pins } = example();
  const receiptUri = bundle.run.cases[0].review.receipt.uri;
  const result = await verifyBundleArtifacts(bundle, pins, (uri) =>
    Uint8Array.from(artifactBytes.get(uri)),
  );
  assert.ok(result.verifiedArtifactCount > 20);
  assert.equal(result.livePasses, 1);
  await assert.rejects(
    verifyBundleArtifacts(bundle, pins, (uri) => {
      if (uri === receiptUri) throw new Error("private storage identifier");
      return artifactBytes.get(uri);
    }),
    (error) =>
      error.code === "artifact_unavailable" &&
      !error.message.includes("private storage"),
  );
  await assert.rejects(
    verifyBundleArtifacts(bundle, pins, (uri) =>
      uri === receiptUri ? Buffer.from("wrong") : artifactBytes.get(uri),
    ),
    { code: "artifact_digest_mismatch" },
  );
});

const invalidWavs = [
  [
    "digest-matching text",
    () => Buffer.from("one-assistant-wav"),
    "invalid_assistant_wav",
  ],
  ["empty WAV", () => wav(0, assistantSample), "invalid_assistant_wav"],
  ["silent WAV", () => wav(400, () => 0), "silent_assistant_wav"],
  ["constant DC WAV", () => wav(400, () => 988), "silent_assistant_wav"],
  [
    "wrong sample rate",
    () => {
      const bytes = wav(400, assistantSample);
      bytes.writeUInt32LE(16_000, 24);
      bytes.writeUInt32LE(32_000, 28);
      return bytes;
    },
    "invalid_assistant_wav",
  ],
  [
    "duration different from RTP",
    () => wav(380, assistantSample),
    "assistant_wav_metrics_mismatch",
  ],
  [
    "undeclared clipping",
    () => wav(400, (index) => (index === 0 ? 32_124 : assistantSample(index))),
    "assistant_wav_metrics_mismatch",
  ],
  [
    "silent readback within otherwise audible WAV with matching metrics",
    () =>
      wav(400, (index) => {
        if (index < 320) return 988;
        if (index >= 340 * 8 && index < 360 * 8) return 0;
        return assistantSample(index);
      }),
    "silent_confirmation_readback_wav",
  ],
];

for (const [name, artifactBytesForTest, code] of invalidWavs) {
  test(`artifact verification rejects ${name}`, async () => {
    const { bundle, pins } = example();
    const [record] = bundle.cases;
    const track = record.execution.observed.media.assistant;
    track.wav = artifact(artifactBytesForTest());
    if (code === "silent_confirmation_readback_wav") {
      const { media } = record.execution.observed;
      const [segment] = media.confirmationReadbacks;
      segment.pcmSha256 = trackPcmDigest(
        media,
        "assistant",
        segment.firstCapturedMs,
        segment.captureEndedMs,
      );
    }
    record.semanticReviews[0].assistantWavSha256 = track.wav.sha256;
    resealCases(bundle);
    const result = validateBundle(bundle, pins);
    assert.equal(result.structuralLivePasses, 1);
    assert.equal(result.livePasses, 0);
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
      { code },
    );
  });
}

test("return WAV digest is checked before decoding", async () => {
  const { bundle, pins } = example();
  const uri = bundle.cases[0].execution.observed.media.assistant.wav.uri;
  await assert.rejects(
    verifyBundleArtifacts(bundle, pins, (ref) =>
      ref === uri ? Buffer.from("other WAV bytes") : artifactBytes.get(ref),
    ),
    { code: "artifact_digest_mismatch" },
  );
});

test("readback PCM digest must match the claimed slice of the retrieved return WAV", async () => {
  const { bundle, pins } = example();
  const [segment] =
    bundle.cases[0].execution.observed.media.confirmationReadbacks;
  segment.pcmSha256 = hash("other-readback-pcm");
  resealCases(bundle);
  await assert.rejects(
    verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
    { code: "confirmation_readback_pcm_digest_mismatch" },
  );
});

for (const [label, readbackSample, code] of [
  [
    "low-level PCMU noise",
    (index) => (index % 2 ? 24 : -24),
    "silent_confirmation_readback_wav",
  ],
  [
    "low-level noise with a DC offset",
    (index) => (index % 2 ? 1_052 : 924),
    "silent_confirmation_readback_wav",
  ],
  [
    "one subthreshold click",
    (index) => (index === 0 ? 3_900 : 8),
    "silent_confirmation_readback_wav",
  ],
  [
    "audible content between silent edges",
    (index) => (index >= 24 && index < 136 ? assistantSample(index) : 0),
  ],
]) {
  test(`artifact verification checks attested readback with ${label}`, async () => {
    const { bundle, pins } = example();
    const [record] = bundle.cases;
    const { media, confirmations } = record.execution.observed;
    const [readback] = media.confirmationReadbacks;
    const start =
      (readback.firstCapturedMs - media.assistantCaptureStartedMs) * 8;
    const end = (readback.captureEndedMs - media.assistantCaptureStartedMs) * 8;
    let silentSamples = 0;
    media.assistant.wav = artifact(
      wav(media.assistant.durationMs, (index) => {
        const sample =
          index >= start && index < end
            ? readbackSample(index - start)
            : assistantSample(index);
        if (sample === 0) silentSamples += 1;
        return sample;
      }),
    );
    media.assistant.silencePpm = Math.round(
      (silentSamples * 1_000_000) / (media.assistant.durationMs * 8),
    );
    record.semanticReviews[0].assistantWavSha256 = media.assistant.wav.sha256;
    readback.pcmSha256 = trackPcmDigest(
      media,
      "assistant",
      readback.firstCapturedMs,
      readback.captureEndedMs,
    );
    const [confirmation] = confirmations;
    confirmation.utteranceEvidence = artifact(
      manifestBytes(utteranceEvidence(confirmation, readback)),
    );
    resealCases(bundle);
    const verification = verifyBundleArtifacts(bundle, pins, (uri) =>
      artifactBytes.get(uri),
    );
    if (code) {
      await assert.rejects(verification, { code });
    } else {
      assert.equal((await verification).livePasses, 1);
    }
  });
}

for (const [name, sampleAt, silencePpm, code] of [
  [
    "a return WAV with audible readback but silent provider audio",
    (sample) =>
      sample >= 340 * 8 && sample < 360 * 8 ? assistantSample(sample) : 0,
    950_000,
    "silent_provider_return_wav",
  ],
  [
    "a provider return with silence at its claimed onset",
    (sample) => (sample < 20 * 8 ? 0 : assistantSample(sample)),
    100_000,
    "silent_provider_return_onset",
  ],
  [
    "a provider return with only sub-threshold variation at its claimed onset",
    (sample) =>
      sample < 20 * 8 ? (sample % 2 ? 8 : -8) : assistantSample(sample),
    50_000,
    "silent_provider_return_onset",
  ],
]) {
  test(`artifact verification rejects ${name}`, async () => {
    const { bundle, pins } = example();
    const [record] = bundle.cases;
    const { media } = record.execution.observed;
    media.assistant.wav = artifact(wav(400, sampleAt));
    media.assistant.silencePpm = silencePpm;
    record.semanticReviews[0].assistantWavSha256 = media.assistant.wav.sha256;
    for (const segment of [
      media.assistantOutput,
      ...media.confirmationReadbacks,
    ]) {
      segment.pcmSha256 = trackPcmDigest(
        media,
        "assistant",
        segment.firstCapturedMs,
        segment.captureEndedMs,
      );
    }
    resealCases(bundle);
    assert.equal(validateBundle(bundle, pins).structuralLivePasses, 1);
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
      { code },
    );
  });
}

test("provider PCM digest must match the claimed slice of the return WAV", async () => {
  const { bundle, pins } = example();
  const { media } = bundle.cases[0].execution.observed;
  media.assistantOutput.pcmSha256 = media.confirmationReadbacks[0].pcmSha256;
  resealCases(bundle);
  await assert.rejects(
    verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
    { code: "provider_return_pcm_digest_mismatch" },
  );
});

for (const [name, mutate, code] of [
  [
    "a 32 ms confirmation utterance claimed from a 20 ms caller capture",
    (media, confirmation) => {
      media.callerCaptureStartedMs = confirmation.utteranceStartedMs;
      Object.assign(media.caller, {
        wav: artifact(wav(20, callerSample)),
        durationMs: 20,
        silencePpm: 0,
        packets: 1,
        payloadBytes: 160,
        lastSequence: media.caller.firstSequence,
        lastTimestamp: media.caller.firstTimestamp,
        lostPackets: 0,
      });
    },
    "confirmation_utterance_outside_caller_capture",
  ],
  [
    "a confirmation utterance that starts before the caller capture",
    (media, confirmation, { ari, sip, provider }) => {
      media.callerCaptureStartedMs = confirmation.utteranceStartedMs + 1;
      sip.endedMs = 980;
      ari.channelEndedMs = 990;
      provider.events.at(-1).atMs = 981;
    },
    "confirmation_utterance_outside_caller_capture",
  ],
  [
    "a caller capture WAV truncated relative to the RTP span",
    (media) => {
      media.caller.wav = artifact(wav(480, callerSample));
    },
    "caller_wav_metrics_mismatch",
  ],
  [
    "PCM from another caller segment in place of the confirmation utterance",
    (media, confirmation) => {
      confirmation.utterancePcmSha256 = trackPcmDigest(media, "caller", 63, 95);
    },
    "confirmation_utterance_pcm_digest_mismatch",
  ],
  [
    "a silent confirmation utterance in an otherwise audible caller track",
    (media, confirmation) => {
      media.caller.wav = artifact(
        wav(500, (sample) =>
          sample >= 443 * 8 && sample < 475 * 8 ? 0 : callerSample(sample),
        ),
      );
      media.caller.silencePpm = 104_000;
      confirmation.utterancePcmSha256 = trackPcmDigest(
        media,
        "caller",
        confirmation.utteranceStartedMs,
        confirmation.utteranceEndedMs,
      );
    },
    "silent_confirmation_utterance_wav",
  ],
  [
    "a confirmation utterance containing only quiet PCMU samples",
    (media, confirmation) => {
      const callerWav = Buffer.from(artifactBytes.get(media.caller.wav.uri));
      const start =
        44 +
        (confirmation.utteranceStartedMs - media.callerCaptureStartedMs) * 16;
      const end =
        44 +
        (confirmation.utteranceEndedMs - media.callerCaptureStartedMs) * 16;
      for (let offset = start; offset < end; offset += 2) {
        callerWav.writeInt16LE(offset % 4 === 0 ? 24 : -24, offset);
      }
      media.caller.wav = artifact(callerWav);
      confirmation.utterancePcmSha256 = trackPcmDigest(
        media,
        "caller",
        confirmation.utteranceStartedMs,
        confirmation.utteranceEndedMs,
      );
    },
    "silent_confirmation_utterance_wav",
  ],
]) {
  test(`artifact verification rejects ${name}`, async () => {
    const { bundle, pins } = example();
    const { observed } = bundle.cases[0].execution;
    mutate(observed.media, observed.confirmations[0], observed);
    resealCases(bundle);
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
      { code },
    );
  });
}

for (const [
  label,
  offsetMs,
  copiedMs,
  gain,
  paddingMs,
  paddingSample = 0,
  clickSample = 0,
  leadingPadding = false,
  adjacentClick = false,
] of [
  ["an exact readback replay", 0, 20, 1, 0],
  ["a zero-padded readback replay", 0, 20, 1, 12],
  ["a truncated readback replay", 1, 18, 1, 0],
  ["a half-gain readback replay", 0, 20, 0.5, 0],
  ["an attenuated, padded subsegment from earlier in playback", -9, 8, 0.4, 8],
  [
    "a half-gain readback replay followed by quiet PCMU samples",
    0,
    20,
    0.5,
    12,
    8,
  ],
  ["an exact readback replay followed by quiet PCMU samples", 0, 20, 1, 14, -8],
  ["a readback replay followed by a quiet PCMU click", 0, 20, 1, 14, 8, 356],
  [
    "an attenuated readback replay preceded by a quiet PCMU click",
    0,
    20,
    0.5,
    14,
    8,
    1_980,
    true,
  ],
  ["a readback replay with a stronger disjoint click", 0, 20, 1, 14, 8, 3_900],
  [
    "a readback replay with a stronger adjacent tail click",
    0,
    20,
    1,
    14,
    8,
    3_900,
    false,
    true,
  ],
  [
    "an attenuated readback replay with a stronger adjacent leading click",
    0,
    20,
    0.5,
    14,
    8,
    3_900,
    true,
    true,
  ],
  ["a replay with an independently audible caller reply", 0, 20, 1, 14, null],
]) {
  const accepts = paddingSample === null;
  test(`artifact verification ${accepts ? "accepts" : "rejects"} ${label} as confirmation`, async () => {
    const { bundle, pins } = example();
    const [record] = bundle.cases;
    const { media, confirmations } = record.execution.observed;
    const [confirmation] = confirmations;
    const [readback] = media.confirmationReadbacks;
    const callerWav = Buffer.from(artifactBytes.get(media.caller.wav.uri));
    const assistantWav = Buffer.from(
      artifactBytes.get(media.assistant.wav.uri),
    );
    const from =
      44 +
      (readback.firstCapturedMs + offsetMs - media.assistantCaptureStartedMs) *
        16;
    const to =
      44 +
      (confirmation.utteranceStartedMs - media.callerCaptureStartedMs) * 16;
    const copyTo = to + (leadingPadding ? paddingMs * 16 : 0);
    const paddingStart = leadingPadding ? to : to + copiedMs * 16;
    if (offsetMs < 0) {
      // This waveform only exists before the attested audible playback slice.
      for (let offset = 0; offset < copiedMs * 16; offset += 2) {
        assistantWav.writeInt16LE(360 + offset * 7, from + offset);
      }
      media.assistant.wav = artifact(assistantWav);
      record.semanticReviews[0].assistantWavSha256 = media.assistant.wav.sha256;
    }
    for (let offset = 0; offset < copiedMs * 16; offset += 2) {
      callerWav.writeInt16LE(
        Math.round(assistantWav.readInt16LE(from + offset) * gain),
        copyTo + offset,
      );
    }
    for (let offset = 0; offset < paddingMs * 16; offset += 2) {
      const sample =
        paddingSample ?? callerSample((paddingStart + offset - 44) / 2);
      callerWav.writeInt16LE(sample, paddingStart + offset);
    }
    if (clickSample) {
      const clickOffset =
        leadingPadding !== adjacentClick ? 0 : paddingMs * 16 - 2;
      callerWav.writeInt16LE(clickSample, paddingStart + clickOffset);
    }
    media.caller.wav = artifact(callerWav);
    if (paddingSample === 0) {
      media.caller.silencePpm +=
        (paddingMs * 1_000_000) / media.caller.durationMs;
    }
    confirmation.utteranceEndedMs =
      confirmation.utteranceStartedMs + copiedMs + paddingMs;
    confirmation.utterancePcmSha256 = trackPcmDigest(
      media,
      "caller",
      confirmation.utteranceStartedMs,
      confirmation.utteranceEndedMs,
    );
    confirmation.utteranceEvidence = artifact(
      manifestBytes(utteranceEvidence(confirmation, readback)),
    );
    resealCases(bundle);
    const verification = verifyBundleArtifacts(bundle, pins, (uri) =>
      artifactBytes.get(uri),
    );
    if (accepts) {
      assert.equal((await verification).livePasses, 1);
    } else {
      await assert.rejects(verification, {
        code: "echoed_confirmation_readback",
      });
    }
  });
}

test("artifact verification accepts a distinct caller reply with quiet edges and a click", async () => {
  const { bundle, pins } = example();
  const { media, confirmations } = bundle.cases[0].execution.observed;
  const [confirmation] = confirmations;
  const [readback] = media.confirmationReadbacks;
  const start =
    (confirmation.utteranceStartedMs - media.callerCaptureStartedMs) * 8;
  const end =
    (confirmation.utteranceEndedMs - media.callerCaptureStartedMs) * 8;
  const padSamples = 6 * 8;
  media.caller.wav = artifact(
    wav(media.caller.durationMs, (index) => {
      if (index === end - 1) return 356;
      if (index >= start && index < start + padSamples) return 8;
      if (index >= end - padSamples && index < end) return -24;
      return callerSample(index);
    }),
  );
  confirmation.utterancePcmSha256 = trackPcmDigest(
    media,
    "caller",
    confirmation.utteranceStartedMs,
    confirmation.utteranceEndedMs,
  );
  confirmation.utteranceEvidence = artifact(
    manifestBytes(utteranceEvidence(confirmation, readback)),
  );
  resealCases(bundle);
  const result = await verifyBundleArtifacts(bundle, pins, (uri) =>
    artifactBytes.get(uri),
  );
  assert.equal(result.livePasses, 1);
});

for (const [description, mutate] of [
  [
    "a worker-classified echo",
    (evidence) => (evidence.workerUtterance.likelyEcho = true),
  ],
  [
    "a different consumed source",
    (evidence) =>
      (evidence.consumedSource.utteranceIdHash = hash("other-source")),
  ],
  [
    "a different playback generation",
    (evidence) => evidence.playback.generation++,
  ],
  ["a different playback sequence", (evidence) => evidence.playback.sequence++],
  [
    "different readback PCM",
    (evidence) => (evidence.playback.pcmSha256 = hash("another-readback")),
  ],
]) {
  test(`artifact verification rejects confirmation evidence with ${description}`, async () => {
    const { bundle, pins } = example();
    const { media, confirmations } = bundle.cases[0].execution.observed;
    const [confirmation] = confirmations;
    const evidence = utteranceEvidence(
      confirmation,
      media.confirmationReadbacks[0],
    );
    mutate(evidence);
    confirmation.utteranceEvidence = artifact(manifestBytes(evidence));
    resealCases(bundle);
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
      { code: "unbound_confirmation_utterance_evidence" },
    );
  });
}

test("artifact verification requires the formal caller utterance projection", async () => {
  const { bundle, pins } = example();
  delete bundle.cases[0].execution.observed.confirmations[0].utteranceEvidence;
  resealCases(bundle);
  await assert.rejects(
    verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
    { code: "unbound_confirmation_utterance_evidence" },
  );
});

test("formal handoff keeps the caller and agent bridges separate and requires media ACK", () => {
  const { bundle, pins } = example({ caseKey: "VA-H08" });
  const observed = bundle.cases[0].execution.observed;
  bundle.plan.cases[0].handoff = "connected";
  bundle.run.planSha256 = pins.planSha256 = manifestSha256(bundle.plan);
  observed.handoff = {
    callIdHash: observed.sip.callIdHash,
    workerSessionIdHash: observed.worker.sessionIdHash,
    queueIdHash: hash("queue"),
    attemptIdHash: hash("handoff-attempt"),
    state: "connected",
    trace: trace("handoff"),
    readback: trace("handoff-db"),
    connection: {
      endpoint: "agent_simulator",
      agentChannelIdHash: hash("agent-leg"),
      relayChannelIdHash: hash("agent-relay"),
      callerBridgeIdHash: observed.ari.bridgeIdHash,
      bridgeIdHash: hash("agent-bridge"),
      leaseIdHash: hash("handoff-lease"),
      ownerIdHash: hash("handoff-owner"),
      mediaAck: trace("ack"),
      answeredMs: 630,
      mediaAcknowledgedMs: 680,
      callerToAgentPackets: 3,
      agentToCallerPackets: 2,
    },
  };
  resealCases(bundle);
  assert.equal(validateBundle(bundle, pins).structuralLivePasses, 1);
  delete observed.handoff.connection;
  resealCases(bundle);
  assert.throws(() => validateBundle(bundle, pins), {
    code: "false_handoff_connection",
  });
});

test("source WAV binding rejects missing format", async () => {
  const { bundle, pins } = example();
  bundle.cases[0].execution.observed.media.inputs[0].wav = trace("not-a-wav");
  resealCases(bundle);
  assert.equal(validateBundle(bundle, pins).structuralLivePasses, 1);
  await assert.rejects(
    verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
    {
      name: "EvidenceError",
      code: "invalid_input_wav",
      message: "artifact: invalid_input_wav",
    },
  );
});

for (const scenario of [
  "wrong first",
  "wrong last",
  "mutated while resolving",
]) {
  test(`source WAV binding rejects ${scenario}`, async () => {
    const { bundle, pins } = example();
    const { inputs } = bundle.cases[0].execution.observed.media;
    const good = inputs[0];
    const wrong = {
      ...good,
      transcoded: inputAudio(assistantSample).transcoded,
    };
    if (scenario === "wrong first") inputs.unshift(wrong);
    else inputs.push(wrong);
    resealCases(bundle);
    assert.equal(validateBundle(bundle, pins).structuralLivePasses, 1);
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) => {
        if (scenario === "mutated while resolving")
          wrong.transcoded = good.transcoded;
        return artifactBytes.get(uri);
      }),
      {
        code: "input_transcode_mismatch",
        message: "artifact: input_transcode_mismatch",
      },
    );
  });
}

test("source WAV binding checks padded input and repeated references using byte views", async () => {
  const { bundle, pins } = example();
  const { inputs } = bundle.cases[0].execution.observed.media;
  const second = { ...inputs[0], ...inputAudio(assistantSample) };
  const pcmu = artifactBytes.get(second.transcoded.uri);
  assert.equal(pcmu.length, 24 * 160);
  assert.ok(pcmu.subarray(467 * 8).every((byte) => byte === 0xff));
  inputs.push(second, { ...inputs[0] });
  resealCases(bundle);
  const result = await verifyBundleArtifacts(bundle, pins, (uri) => {
    const bytes = artifactBytes.get(uri);
    const view = new Uint8Array(bytes.length + 2).subarray(1, -1);
    view.set(bytes);
    return view;
  });
  assert.equal(result.livePasses, 1);
});

for (const key of ["wav", "transcoded"]) {
  test(`source WAV binding rejects replaced ${key} bytes`, async () => {
    const { bundle, pins } = example();
    const [input] = bundle.cases[0].execution.observed.media.inputs;
    const replacement = inputAudio(assistantSample)[key];
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) =>
        artifactBytes.get(uri === input[key].uri ? replacement.uri : uri),
      ),
      { code: "artifact_digest_mismatch" },
    );
  });
}

// Both labels use synthetic waveforms and simulated provenance only.
function a01Input(audioSource) {
  const { bundle } = example({ caseKey: "VA-A01" });
  const [input] = bundle.cases[0].execution.observed.media.inputs;
  bundle.plan.cases[0].audioSource = audioSource;
  input.source = audioSource;
  if (audioSource === "human_consented")
    input.consent = trace("fixture-consent");
  return seal(bundle.run.scope, bundle.plan.cases, bundle.cases);
}

for (const audioSource of ["synthetic_tts", "human_consented"]) {
  test(`VA-A01 verifies a single ${audioSource} input before resolver changes`, async () => {
    const { bundle, pins } = a01Input(audioSource);
    const [input] = bundle.cases[0].execution.observed.media.inputs;
    const matched = await verifyBundleArtifacts(bundle, pins, (uri) =>
      artifactBytes.get(uri),
    );
    assert.equal(matched.livePasses, 1);
    const original = input.wav;
    input.wav = inputAudio(assistantSample).wav;
    resealCases(bundle);
    assert.equal(validateBundle(bundle, pins).structuralLivePasses, 1);
    await assert.rejects(
      verifyBundleArtifacts(bundle, pins, (uri) => {
        input.wav = original;
        return artifactBytes.get(uri);
      }),
      { code: "input_transcode_mismatch" },
    );
  });
}

test("VA-A01 requires consent even for a valid WAV and PCMU pair", async () => {
  const { bundle, pins } = a01Input("human_consented");
  delete bundle.cases[0].execution.observed.media.inputs[0].consent;
  resealCases(bundle);
  await assert.rejects(
    verifyBundleArtifacts(bundle, pins, (uri) => artifactBytes.get(uri)),
    { code: "input_provenance_mismatch" },
  );
});

const oldClass = "D2_sip_audio_deterministic_provider";
const oldLabel = "D2_deterministic_media_only";

test("publication retains each D1 and media profile and refuses re-pinned live evidence", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "voice-profiles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const profile of [
    "D1_contract_unit",
    "D1_real_db",
    "media_only_deterministic",
  ]) {
    const { bundle: media } = example({ deterministic: true });
    media.run.scope.profile = profile;
    const { bundle, pins } = seal(
      media.run.scope,
      media.plan.cases,
      media.cases,
    );
    const published = await publishBundle(root, bundle, pins);
    const stored = await readBundle(root, published.runSha256, pins);
    assert.deepEqual(stored.summary, published);
    assert.equal(stored.run.scope.profile, profile);
    assert.equal(stored.run.scope.evidenceClass, "media_only_deterministic");
    assert.equal(stored.cases[0].evidenceLabel, "media_only_deterministic");
    assert.equal(stored.summary.structuralLivePasses, 0);
    assert.equal(stored.summary.livePasses, 0);

    const { bundle: live } = example();
    live.run.scope.profile = profile;
    const conflict = seal(live.run.scope, live.plan.cases, live.cases);
    const denied = { code: "evidence_profile_mismatch" };
    assert.throws(() => runShape(conflict.bundle.run, "run"), denied);
    await assert.rejects(
      publishBundle(root, conflict.bundle, conflict.pins),
      denied,
    );
  }
  assert.equal((await readdir(join(root, "runs"))).length, 3);
});

// Generate the original, unmodified v2 bytes outside the current publisher.
// Re-seal every variation so a stale pin cannot mask a classification error.
async function storedMedia(
  t,
  {
    profile = DETERMINISTIC,
    provider = "deterministic",
    evidenceClass = oldClass,
    evidenceLabel = oldLabel,
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "voice-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle: fixture } = example({ deterministic: true });
  const scope = fixture.run.scope;
  Object.assign(scope, { profile, provider, evidenceClass });
  fixture.cases[0].evidenceLabel = evidenceLabel;
  const { bundle, pins } = seal(scope, fixture.plan.cases, fixture.cases);
  const files = [];
  for (const [kind, value] of [
    ["plans", bundle.plan],
    ["runs", bundle.run],
    ["cases", bundle.cases[0]],
  ]) {
    await mkdir(join(root, kind));
    const path = join(root, kind, `${manifestSha256(value)}.json`);
    const bytes = manifestBytes(value);
    await writeFile(path, bytes);
    files.push({ path, bytes });
  }
  return { root, bundle, pins, files, runSha: manifestSha256(bundle.run) };
}

test("the stored v2 media pair retains its original pins and cannot be republished", async (t) => {
  const { root, bundle, pins, files, runSha } = await storedMedia(t);
  // The pre-migration writer at b31d3cb8eb published this VA-B01 run.
  assert.equal(
    runSha,
    "d80323fa58fb1d3b4dc1ab2ac0839a2f97f58fc408ce56b9d049e0333bb905ec",
  );
  const { summary, ...read } = await readBundle(root, runSha, pins);
  assert.deepEqual(read, bundle);
  assert.equal(summary.runSha256, runSha);
  assert.equal(summary.scopeSha256, pins.scopeSha256);
  assert.equal(summary.planSha256, pins.planSha256);
  assert.equal(summary.evidenceClass, oldClass);
  assert.equal(summary.mediaOnlyPasses, 1);
  assert.equal(summary.structuralLivePasses, 0);
  assert.equal(summary.livePasses, 0);
  await assert.rejects(
    readBundle(root, runSha, { ...pins, scopeSha256: "0".repeat(64) }),
    { code: "scope_digest_mismatch" },
  );
  await assert.rejects(
    readBundle(root, runSha, { ...pins, planSha256: "0".repeat(64) }),
    { code: "plan_digest_mismatch" },
  );
  // No public shape, validator, writer or artifact gate may switch to a
  // permissive mode when callers pass a historical flag.
  const denied = { code: "unexpected_value" };
  assert.throws(() => scopeShape(read.run.scope, "scope", true), denied);
  assert.throws(() => runShape(read.run, "run", true), denied);
  assert.throws(() => caseShape(read.cases[0], "case", true), denied);
  assert.throws(() => validateBundle(read, pins, true), denied);
  await assert.rejects(publishBundle(root, read, pins, true), denied);
  await assert.rejects(
    verifyBundleArtifacts(read, pins, (uri) => artifactBytes.get(uri), true),
    denied,
  );
  for (const { path, bytes } of files) {
    assert.deepEqual(await readFile(path), bytes);
    // Even an extra newline preserves the JSON value but violates the digest.
    await writeFile(path, Buffer.concat([bytes, Buffer.from("\n")]));
    await assert.rejects(readBundle(root, runSha, pins), {
      code: "manifest_file_digest_mismatch",
    });
    await writeFile(path, bytes);
  }
  const padded = Buffer.concat([manifestBytes(bundle.run), Buffer.from("\n")]);
  const paddedSha = digestBytes(padded);
  await writeFile(join(root, "runs", `${paddedSha}.json`), padded);
  await assert.rejects(readBundle(root, paddedSha, pins), {
    code: "noncanonical_manifest_file",
  });
});

test("the v2 reader enforces reserved profiles, provider and exact class/label pairs", async (t) => {
  for (const [change, code] of [
    [{ profile: LIVE }, "evidence_profile_mismatch"],
    [{ profile: oldClass }, "evidence_profile_mismatch"],
    [{ profile: oldLabel }, "evidence_profile_mismatch"],
    [{ provider: "gemini_live" }, "evidence_class_mismatch"],
    [{ evidenceClass: DETERMINISTIC }, "invalid_evidence_label"],
    [{ evidenceLabel: DETERMINISTIC }, "invalid_evidence_label"],
    [{ evidenceLabel: LIVE }, "invalid_evidence_label"],
    [{ evidenceClass: oldLabel, evidenceLabel: oldClass }, "unexpected_value"],
  ]) {
    const { root, runSha, pins } = await storedMedia(t, change);
    await assert.rejects(readBundle(root, runSha, pins), { code });
  }
});

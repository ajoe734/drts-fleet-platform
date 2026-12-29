import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  DETERMINISTIC,
  fixtureSha256,
  manifestBytes,
  manifestSha256,
  observedShape,
  providerInputDeliveryProjection,
  VERSION,
} from "../evidence/format.mjs";
import { verifyBundleArtifacts } from "../evidence/store.mjs";
import {
  createCorrelationHasher,
  validateBundle,
} from "../evidence/validate.mjs";
import { analyzeBidirectionalCall } from "./track-analysis.mjs";

import { buildTrackEvidence } from "./track-evidence.mjs";

const runKey = Buffer.alloc(32, 23);
const id = createCorrelationHasher(runKey);
const hash = (name) => id("fixture", name);
const callIdHash = hash("call");
const channelIdHash = hash("channel");
const callerSource = "ua_to_pbx_rtp";
const assistantSource = "pbx_to_ua_rtp";

function capture() {
  function packet(direction, sequenceNumber, timestamp, arrivalMs) {
    const caller = direction === "caller";
    const payload = Buffer.alloc(160);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = caller ? (i % 2 ? 0x20 : 0xa0) : i % 4 < 2 ? 0x30 : 0xb0;
    }
    if (sequenceNumber === 65535) {
      payload.set(caller ? [0xff, 0x7f, 0x00, 0x80] : [0xff, 0x80]);
    }
    return {
      direction,
      callIdHash,
      channelIdHash,
      source: caller ? callerSource : assistantSource,
      ssrc: caller ? 101 : 202,
      payloadType: 0,
      sequenceNumber,
      timestamp,
      arrivalMs,
      payload,
    };
  }
  // Caller starts one frame late, then receives the pre-wrap frame,
  // a duplicate and a gap. The assistant wraps in order.
  return [
    packet("caller", 0, 0, 40),
    packet("caller", 65535, 4294967136, 44),
    packet("caller", 0, 0, 46),
    packet("caller", 2, 320, 100),
    packet("callee", 65535, 4294967216, 120),
    packet("callee", 0, 80, 140),
    packet("callee", 1, 240, 162),
  ];
}

test("raw analysis cannot be used as observed media or a full WAV digest", () => {
  const { tracks } = analyzeBidirectionalCall(capture());
  const { description, wavBytes } = tracks.caller;
  assert.equal(description.sha256, digestBytes(wavBytes.subarray(44)));
  assert.notEqual(description.sha256, digestBytes(wavBytes));
  assert.equal(description.silentFrameCount, 1);
  assert.throws(
    () => observedShape({ media: tracks }, "observed"),
    /unknown_field/,
  );
});

const runNamespaceHash = hash("namespace");
const externalMediaIdHash = hash("external");
const workerSessionIdHash = hash("worker");
const sessionIdHash = hash("provider");
const responseIdHash = hash("response");
const inputDeliveryIdHash = hash("delivery");
const bridgeIdHash = hash("bridge");
const source = "synthetic_tts";

function fixture() {
  const bytes = new Map();
  function store(data) {
    const ref = artifactRef(digestBytes(data));
    bytes.set(ref.uri, data);
    return ref;
  }
  const trace = (label) => store(Buffer.from(label));
  const packets = capture();
  const { tracks } = analyzeBidirectionalCall(packets);
  const rtp = {
    runNamespaceHash,
    callIdHash,
    channelIdHash,
    externalMediaIdHash,
    trace: trace("rtp capture"),
    uaToPbx: {
      packets: 3,
      payloadBytes: 480,
      lostPackets: 1,
      jitterUs: 1656,
      ssrcHash: id("ssrc", "101"),
    },
    pbxToUa: {
      packets: 3,
      payloadBytes: 480,
      lostPackets: 0,
      jitterUs: 125,
      ssrcHash: id("ssrc", "202"),
    },
  };
  function refs(track, source, counters, captureStartedMs, span) {
    const wav = store(track.wavBytes);
    return {
      source,
      wav,
      trace: store(
        manifestBytes({
          runNamespaceHash,
          callIdHash,
          channelIdHash,
          externalMediaIdHash,
          rtpTraceSha256: rtp.trace.sha256,
          source,
          captureStartedMs,
          ...counters,
          ...span,
          wavSha256: wav.sha256,
        }),
      ),
    };
  }
  const media = {
    callIdHash,
    inputs: [
      {
        source,
        wav: trace("input"),
        transcoded: trace("pcmu"),
        encoding: "PCMU_8000_MONO_20MS",
        provenance: trace("provenance"),
        transcodeProfileSha256: hash("profile"),
      },
    ],
    caller: refs(tracks.caller, callerSource, rtp.uaToPbx, 20, {
      firstSequence: 65535,
      lastSequence: 2,
      firstTimestamp: 4294967136,
      lastTimestamp: 320,
    }),
    assistant: refs(tracks.callee, assistantSource, rtp.pbxToUa, 120, {
      firstSequence: 65535,
      lastSequence: 1,
      firstTimestamp: 4294967216,
      lastTimestamp: 240,
    }),
    callerCaptureStartedMs: 20,
    assistantCaptureStartedMs: 120,
    firstAssistantAudioMs: 110,
    turnLatenciesMs: [79],
    assistantOutput: {
      providerSessionIdHash: sessionIdHash,
      responseIdHash,
      firstCapturedMs: 120,
      captureEndedMs: 140,
      pcmSha256: digestBytes(tracks.callee.wavBytes.subarray(44, 364)),
      echoAssessment: "checked_non_echo",
      trace: trace("alignment"),
    },
  };
  const input = {
    runKey,
    runNamespaceHash,
    packets,
    rtp,
    media,
    correlation: {
      attemptIdHash: hash("attempt"),
      callIdHash,
      channelIdHash,
      workerSessionIdHash,
    },
    sip: {
      callIdHash,
      source: "sip_ua",
      inviteMs: 0,
      answeredMs: 10,
      answerStatus: 200,
      endedMs: 900,
      hangupCause: 16,
      trace: trace("sip"),
    },
    ari: {
      callIdHash,
      channelIdHash,
      bridgeIdHash,
      externalMediaIdHash,
      source: "asterisk_ari",
      channelStartedMs: 5,
      bridgeJoinedMs: 12,
      externalMediaStartedMs: 11,
      channelEndedMs: 910,
      timeline: trace("ari"),
    },
  };
  return { input, bytes, store, trace };
}

test("both media records match the fixed wrap, loss and sample vector", () => {
  const { input, bytes } = fixture();
  const media = buildTrackEvidence(input);
  const { caller, assistant } = input.media;
  // Check every returned field, including the absence of raw audio/packet data.
  assert.deepEqual(media, {
    ...input.media,
    caller: {
      ...caller,
      ...input.rtp.uaToPbx,
      channelIdHash,
      payloadType: 0,
      firstSequence: 65535,
      lastSequence: 2,
      firstTimestamp: 4294967136,
      lastTimestamp: 320,
      durationMs: 80,
      silencePpm: 253125,
      clippedSamples: 2,
    },
    assistant: {
      ...assistant,
      ...input.rtp.pbxToUa,
      channelIdHash,
      payloadType: 0,
      firstSequence: 65535,
      lastSequence: 1,
      firstTimestamp: 4294967216,
      lastTimestamp: 240,
      durationMs: 60,
      silencePpm: 2083,
      clippedSamples: 1,
    },
  });
  assert.equal(
    media.caller.wav.sha256,
    "faea97c6c8714b946f2ce5c9983d49980fe8b4e392ea08ae710168f0089f8ce7",
  );
  assert.equal(
    media.assistant.wav.sha256,
    "4785f45dab115f1f96f289a263a91582ba08844982dd2a6ce1d49e6942bec60b",
  );
  assert.deepEqual(
    bytes.get(caller.wav.uri).subarray(44 + 640, 44 + 960),
    Buffer.alloc(320),
  );
});

// Synthetic transport and review metadata only. Exercise the real passing
// deterministic path, including the provider delivery and WAV byte checks.
function deterministicBundle({ input, bytes, store, trace }) {
  const { sip, ari, correlation } = input;
  const media = buildTrackEvidence(input);
  const providerConfig = {
    provider: "deterministic",
    model: "fixture-model",
    region: "fixture-region",
    protocol: "fixture-protocol",
  };
  const delivery = {
    sessionIdHash,
    kind: "input_delivered",
    atMs: 40,
    inputDeliveryIdHash,
    callerInput: {
      firstCapturedMs: 20,
      captureEndedMs: 40,
      workerIngressStartedMs: 40,
      pcmSha256: digestBytes(bytes.get(media.caller.wav.uri).subarray(44, 364)),
    },
  };
  const observed = {
    sip,
    ari,
    media,
    worker: {
      callIdHash,
      channelIdHash,
      bridgeIdHash,
      sessionIdHash: workerSessionIdHash,
      source: "worker_main",
      readyMs: 20,
      trace: trace("worker"),
    },
    provider: {
      ...providerConfig,
      workerSessionIdHash,
      mode: "deterministic_media",
      fallback: false,
      timeline: trace("provider"),
      events: [
        { sessionIdHash, kind: "session_created", atMs: 21 },
        delivery,
        {
          sessionIdHash,
          kind: "input_committed",
          atMs: 41,
          inputDeliveryIdHash,
        },
        { sessionIdHash, kind: "response_started", atMs: 82, responseIdHash },
        { sessionIdHash, kind: "audio_delta", atMs: 92, responseIdHash },
        {
          sessionIdHash,
          kind: "response_completed",
          atMs: 175,
          responseIdHash,
        },
        { sessionIdHash, kind: "session_closed", atMs: 901 },
      ],
    },
    privacy: {
      piiRedacted: true,
      recording: "off",
      retentionPolicy: trace("retention"),
      trace: trace("privacy"),
    },
    cleanup: {
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
      trace: trace("cleanup"),
    },
    usage: {
      providerSessions: 1,
      inputAudioMs: 20,
      outputAudioMs: 20,
      inputTokens: 0,
      outputTokens: 0,
      billedUsdMicros: 0,
      trace: trace("usage"),
    },
  };
  delivery.inputDeliveryEvidence = store(
    manifestBytes(providerInputDeliveryProjection(observed, delivery)),
  );
  const version = VERSION;
  const caseId = "VA-B01";
  const runIdHash = hash("run");
  const scope = {
    ...providerConfig,
    candidateSha: "ab".repeat(20),
    candidateIdHash: hash("candidate"),
    apiImageDigest: "sha256:" + hash("api"),
    workerImageDigest: "sha256:" + hash("image"),
    pbxPackageDigest: "sha256:" + hash("pbx"),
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
    runNamespaceHash,
    executionAuthorization: trace("authorization"),
    evidenceClass: DETERMINISTIC,
    profile: DETERMINISTIC,
    audioProfile: {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: 20,
    },
    costCeilingUsdMicros: 0,
    budgetReservation: trace("reservation"),
    pricingSha256: hash("pricing"),
  };
  const plan = {
    version,
    cases: [
      {
        caseId,
        audioSource: source,
        tools: [],
        geo: false,
        dispatch: "none",
        handoff: "none",
        minIndependentRaters: 0,
      },
    ],
  };
  const pins = {
    scopeSha256: manifestSha256(scope),
    planSha256: manifestSha256(plan),
  };
  const record = {
    version,
    runIdHash,
    caseId,
    scopeSha256: pins.scopeSha256,
    status: "pass",
    evidenceLabel: DETERMINISTIC,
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
  const caseSha256 = manifestSha256(record);
  const review = {
    reviewerIdHash: hash("reviewer"),
    reviewedCaseSha256: caseSha256,
    candidateSha: scope.candidateSha,
    verdict: "approved",
    receipt: trace("review"),
  };
  const run = {
    version,
    runIdHash,
    scope,
    planSha256: pins.planSha256,
    cases: [{ caseId, caseSha256, review }],
  };
  return { bundle: { run, plan, cases: [record] }, pins };
}

test("the official bundle and artifact gates accept both tracks with zero live passes", async () => {
  const sample = fixture();
  const { bundle, pins } = deterministicBundle(sample);
  assert.equal(validateBundle(bundle, pins).mediaOnlyPasses, 1);
  const resolve = (uri) => sample.bytes.get(uri);
  const summary = await verifyBundleArtifacts(bundle, pins, resolve);
  assert.equal(summary.evidenceClass, "media_only_deterministic");
  assert.equal(summary.structuralLivePasses, 0);
  assert.equal(summary.mediaOnlyPasses, 1);
  assert.equal(summary.livePasses, 0);
  const { caller, assistant } = sample.input.media;
  sample.bytes.set(assistant.wav.uri, resolve(caller.wav.uri));
  await assert.rejects(
    verifyBundleArtifacts(bundle, pins, resolve),
    /artifact_digest_mismatch/,
  );
});

function rejects(name, mutate, reason) {
  test(`rejects ${name}`, () => {
    const { input } = fixture();
    mutate(input);
    assert.throws(() => buildTrackEvidence(input), reason);
  });
}

for (const cutoff of [0, 9999]) {
  rejects(
    `${cutoff} ms cutoff without a selector on a 900 ms call`,
    ({ media }) => {
      media.bargeInCutoffMs = cutoff;
    },
    /missing_interrupt_selector/,
  );
}

for (const direction of ["uaToPbx", "pbxToUa"]) {
  for (const key of [
    "packets",
    "payloadBytes",
    "lostPackets",
    "jitterUs",
    "ssrcHash",
  ]) {
    rejects(
      `${direction} with changed ${key}`,
      ({ rtp }) => {
        const leg = rtp[direction];
        leg[key] = key === "ssrcHash" ? hash("other") : leg[key] + 1;
      },
      new RegExp(key + ": rtp_counter_mismatch"),
    );
  }
}

for (const [section, field] of [
  ["correlation", "callIdHash"],
  ["sip", "callIdHash"],
  ["ari", "callIdHash"],
  ["media", "callIdHash"],
  ["rtp", "callIdHash"],
  ["rtp", "runNamespaceHash"],
  ["rtp", "externalMediaIdHash"],
  ["ari", "channelIdHash"],
  ["rtp", "channelIdHash"],
]) {
  rejects(
    `foreign ${section}.${field}`,
    (input) => {
      input[section][field] = hash("foreign");
    },
    /capture_correlation_mismatch/,
  );
}

for (const role of ["caller", "callee"]) {
  rejects(
    `missing ${role} packets`,
    (input) => {
      input.packets = input.packets.filter((p) => p.direction !== role);
    },
    /empty_track/,
  );
  rejects(
    `silent ${role} packets`,
    ({ packets }) => {
      for (const packet of packets)
        if (packet.direction === role) packet.payload.fill(0xff);
    },
    /empty_echo/,
  );
}

rejects(
  "one foreign packet even on a duplicate",
  ({ packets }) => {
    packets[2].callIdHash = hash("another-call");
  },
  /packet_correlation_mismatch/,
);
rejects(
  "a return packet without a caller channel",
  ({ packets }) => {
    delete packets[4].channelIdHash;
  },
  /packet_correlation_mismatch/,
);
rejects(
  "missing independent call correlation",
  ({ correlation }) => {
    delete correlation.callIdHash;
  },
  /invalid_format/,
);
rejects(
  "a missing capture origin",
  ({ media }) => {
    delete media.assistantCaptureStartedMs;
  },
  /invalid_integer/,
);
rejects(
  "a missing provider alignment",
  ({ media }) => {
    delete media.assistantOutput;
  },
  /unbound_capture_window/,
);
rejects(
  "a different provider PCM segment",
  ({ media }) => {
    media.assistantOutput.pcmSha256 = hash("wrong");
  },
  /segment_digest_mismatch/,
);
rejects(
  "a capture beyond hangup",
  ({ sip }) => {
    sip.endedMs = 179;
  },
  /unbound_capture_window/,
);
rejects(
  "a missing per-track artifact",
  ({ media }) => {
    delete media.caller.trace;
  },
  /expected_object/,
);
rejects(
  "a non-controlled URI",
  ({ media }) => {
    media.caller.wav.uri = "file:///audio";
  },
  /invalid_format/,
);
rejects(
  "an extra field on a controlled WAV reference",
  ({ media }) => {
    media.caller.wav.payload = "unexpected";
  },
  /unknown_field/,
);
rejects(
  "a trace with valid fields on a non-plain object",
  ({ media }) => {
    media.assistant.trace = Object.assign(new Map(), media.assistant.trace);
  },
  /expected_object/,
);
rejects(
  "an unrelated lifecycle trace",
  ({ rtp }) => {
    rtp.trace = artifactRef(hash("other-call"));
  },
  /artifact_digest_mismatch/,
);
rejects(
  "a swapped direction trace",
  ({ media }) => {
    media.caller.trace = media.assistant.trace;
  },
  /artifact_digest_mismatch/,
);
rejects(
  "a copied WAV reference",
  ({ media }) => {
    media.assistant.wav = media.caller.wav;
  },
  /artifact_digest_mismatch/,
);
rejects(
  "a PCM digest in place of a WAV digest",
  ({ media, packets }) => {
    media.caller.wav = artifactRef(
      analyzeBidirectionalCall(packets).tracks.caller.description.sha256,
    );
  },
  /artifact_digest_mismatch/,
);
rejects(
  "one changed payload byte",
  ({ packets }) => {
    packets[3].payload[42] ^= 1;
  },
  /artifact_digest_mismatch/,
);
rejects(
  "non-byte pseudo payloads",
  ({ packets }) => {
    packets[0].payload = { length: 160 };
  },
  /invalid_capture_sample/,
);
rejects(
  "a packet with no observed arrival",
  ({ packets }) => {
    delete packets[3].arrivalMs;
  },
  /invalid_capture_sample/,
);
rejects(
  "a mismatched packet source",
  ({ packets }) => {
    packets[0].source = assistantSource;
  },
  /packet_source_mismatch/,
);
rejects(
  "a mismatched artifact source",
  ({ media }) => {
    media.assistant.source = callerSource;
  },
  /unexpected_value/,
);
rejects(
  "swapped lifecycle legs",
  ({ rtp }) => {
    [rtp.uaToPbx, rtp.pbxToUa] = [rtp.pbxToUa, rtp.uaToPbx];
  },
  /rtp_counter_mismatch/,
);
rejects(
  "an SSRC HMAC from a different run key",
  (input) => {
    input.runKey = Buffer.alloc(32, 24);
  },
  /ssrcHash: rtp_counter_mismatch/,
);
rejects(
  "shared SSRC",
  ({ packets }) => {
    for (const packet of packets) packet.ssrc = 101;
  },
  /cross_direction_ssrc_reuse/,
);
rejects(
  "copied audio even with independent SSRCs",
  (input) => {
    const caller = input.packets.filter((p) => p.direction === "caller");
    const echo = caller.map((p) => ({
      ...p,
      direction: "callee",
      source: assistantSource,
      ssrc: 202,
      arrivalMs: p.arrivalMs + 100,
    }));
    input.packets = [...caller, ...echo];
  },
  /copied_track_audio/,
);
rejects(
  "raw bytes smuggled through metadata",
  ({ media }) => {
    media.inputs[0].payload = Buffer.alloc(160);
  },
  /unknown_field/,
);

rejects(
  "a shifted RTP clock even when the WAV and counters are identical",
  ({ packets }) => {
    for (const packet of packets) {
      if (packet.direction === "callee")
        packet.timestamp = (packet.timestamp + 160) >>> 0;
    }
  },
  /artifact_digest_mismatch/,
);
rejects(
  "a shifted sequence range with the same audio",
  ({ packets }) => {
    for (const packet of packets) {
      if (packet.direction === "caller")
        packet.sequenceNumber = (packet.sequenceNumber + 12) & 0xffff;
    }
  },
  /artifact_digest_mismatch/,
);

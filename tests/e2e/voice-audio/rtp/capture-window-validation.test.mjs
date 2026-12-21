import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { buildTrackEvidence } from "./track-evidence.mjs";

// Pin the seven-packet vector and controlled objects from track-evidence.test.mjs.
// Moving arrivals must not regenerate the expected counters, WAVs or traces.
const expectedMediaSha256 =
  "6088e27c89a0303acd602fed49db6ea8b37fc5775cc066cc3d4f57f3b7771bf2";
const runKey = Buffer.alloc(32, 23);
const id = createCorrelationHasher(runKey);
const hash = (name) => id("fixture", name);
const trace = (label) => artifactRef(digestBytes(Buffer.from(label)));
const runNamespaceHash = hash("namespace");
const callIdHash = hash("call");
const channelIdHash = hash("channel");
const externalMediaIdHash = hash("external");
const callerSource = "ua_to_pbx_rtp";
const assistantSource = "pbx_to_ua_rtp";

function packet(direction, sequenceNumber, timestamp, arrivalMs) {
  const caller = direction === "caller";
  const pattern = caller ? [0xa0, 0x20] : [0x30, 0x30, 0xb0, 0xb0];
  const payload = Buffer.alloc(160, Buffer.from(pattern));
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

export function fixture(calleeDelay = 0, commonOffset = 0) {
  const packets = [
    packet("caller", 0, 0, 40),
    packet("caller", 65535, 4294967136, 44),
    packet("caller", 0, 0, 46),
    packet("caller", 2, 320, 100),
    packet("callee", 65535, 4294967216, 120),
    packet("callee", 0, 80, 140),
    packet("callee", 1, 240, 162),
  ];
  for (const p of packets) {
    if (p.direction === "callee") p.arrivalMs += calleeDelay;
    p.arrivalMs += commonOffset;
  }
  return {
    runKey,
    runNamespaceHash,
    packets,
    correlation: { callIdHash, channelIdHash },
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
      bridgeIdHash: hash("bridge"),
      externalMediaIdHash,
      source: "asterisk_ari",
      channelStartedMs: 5,
      bridgeJoinedMs: 12,
      externalMediaStartedMs: 11,
      channelEndedMs: 910,
      timeline: trace("ari"),
    },
    rtp: {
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
    },
    media: {
      callIdHash,
      inputs: [
        {
          source: "synthetic_tts",
          wav: trace("input"),
          transcoded: trace("pcmu"),
          encoding: "PCMU_8000_MONO_20MS",
          provenance: trace("provenance"),
          transcodeProfileSha256: hash("profile"),
        },
      ],
      caller: {
        source: callerSource,
        wav: artifactRef(
          "faea97c6c8714b946f2ce5c9983d49980fe8b4e392ea08ae710168f0089f8ce7",
        ),
        trace: artifactRef(
          "96698b28c0d85ee41c6ceda2c88b237c0adec6d4b93f89ea470d32eebe0ecff5",
        ),
      },
      assistant: {
        source: assistantSource,
        wav: artifactRef(
          "4785f45dab115f1f96f289a263a91582ba08844982dd2a6ce1d49e6942bec60b",
        ),
        trace: artifactRef(
          "d50ab75d8f2bb11946190ee0202077a7919bffde0966757b6c9afd8f430d6548",
        ),
      },
      callerCaptureStartedMs: 20,
      assistantCaptureStartedMs: 120,
      firstAssistantAudioMs: 110,
      turnLatenciesMs: [79],
      assistantOutput: {
        providerSessionIdHash: hash("provider"),
        responseIdHash: hash("response"),
        firstCapturedMs: 120,
        captureEndedMs: 140,
        pcmSha256:
          "c98e3d5640b7f4a908476e241a1bebbd514c7171415f1b32dba567f10d0f6503",
        echoAssessment: "checked_non_echo",
        trace: trace("alignment"),
      },
    },
  };
}

function unchanged(input) {
  assert.equal(manifestSha256(buildTrackEvidence(input)), expectedMediaSha256);
}

function outsideCall(input) {
  assert.throws(() => buildTrackEvidence(input), {
    path: "packets",
    code: "arrival_span_exceeds_sip_window",
  });
}

// Share the pinned vector with capture-origin-boundary without registering tests twice.
if (import.meta.main) {
  test("122 ms merged capture preserves wrap, reorder, loss, jitter and WAV references", () => {
    unchanged(fixture());
  });

  test("delaying only callee by 1000 ms puts 1122 ms of arrivals in a 900 ms call", () => {
    outsideCall(fixture(1000));
  });

  test("a fractional common capture offset is independent of the SIP clock", () => {
    unchanged(fixture(0, 10000.25));
    unchanged(fixture(758, 10000.25));
    outsideCall(fixture(758.125, 10000.25));
    outsideCall(fixture(778.125, 10000.25));
  });

  for (const offset of [100.4, 100.9, 24.07, 88.015, 3214.1]) {
    test(`a common ${offset} ms shift preserves the 880 ms boundary`, () => {
      unchanged(fixture(758, offset));
      outsideCall(fixture(758.001, offset));
      outsideCall(fixture(778.001, offset));
    });
  }

  test("rejects the next representable arrival after the decimal boundary", () => {
    const input = fixture(758, 120.4);
    unchanged(input);
    input.packets.at(-1).arrivalMs = 1040.4000000000003;
    outsideCall(input);
  });

  test("accepts up to the caller-to-end duration without rounding", () => {
    unchanged(fixture(757.875));
    unchanged(fixture(758));
    outsideCall(fixture(758.125));
    outsideCall(fixture(778.125));
  });

  test("a nonzero invite still allows capture time zero at the caller boundary", () => {
    const input = fixture(758, -40);
    input.sip.inviteMs = 5;
    unchanged(input);
    input.sip.endedMs--;
    outsideCall(input);
  });

  test("a late duplicate in either direction counts towards the merged span", () => {
    for (const index of [0, 4]) {
      const input = fixture();
      // At zero callee delay, assistant capture 120 also maps to case 120.
      const duplicate = { ...input.packets[index], arrivalMs: 900 };
      input.packets.push(duplicate);
      unchanged(input);
      duplicate.arrivalMs += 0.25;
      outsideCall(input);
    }
  });

  test("rejects the impossible span before projecting even the caller WAV", () => {
    const input = fixture(1000);
    input.media.caller.wav = input.media.assistant.wav;
    outsideCall(input);
  });

  test("requires invite <= answer < end even when each WAV fits", () => {
    const input = fixture();
    input.sip.inviteMs = input.sip.answeredMs;
    input.ari.channelStartedMs = input.sip.inviteMs;
    unchanged(input);
    input.sip.inviteMs++;
    assert.throws(() => buildTrackEvidence(input), {
      code: "invalid_sip_lifecycle",
    });
    input.sip.answeredMs = input.sip.endedMs;
    assert.throws(() => buildTrackEvidence(input), {
      code: "invalid_sip_lifecycle",
    });
  });
}

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestBytes,
} from "../evidence/format.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { measureInterruptCutoff } from "./interrupt-cutoff.mjs";
import { analyzeBidirectionalCall } from "./track-analysis.mjs";
import { buildTrackEvidence } from "./track-evidence.mjs";

const runKey = Buffer.alloc(32, 23);
const id = createCorrelationHasher(runKey);
const hash = (label) => id("fixture", label);
const ref = (bytes) => artifactRef(digestBytes(bytes));
const trace = (label) => ref(Buffer.from(label));
const callIdHash = hash("call");
const channelIdHash = hash("channel");
const runNamespaceHash = hash("namespace");
const externalMediaIdHash = hash("external");
const playback = (generation) => hash(`playback-${generation}`);

// Synthetic speech and playback labels. Build real WAVs and matching track
// traces even for reordered arrivals, so projection cannot mask meter errors.
function fixture({
  generations = [1, 1, 1, 2, 2],
  arrivals = [0, 20, 40, 60, 80],
  sequences = [0, 1, 2, 3, 4],
  deadline = 60,
  silentIndex,
  firstAudioMs = 20,
  outputFrame = 0,
  callerCaptureStartedMs = 60,
  callerLeadIn = [],
} = {}) {
  const caller = {
    direction: "caller",
    source: "ua_to_pbx_rtp",
    callIdHash,
    channelIdHash,
    ssrc: 101,
    payloadType: 0,
    sequenceNumber: callerLeadIn.length,
    timestamp: callerLeadIn.length * 160,
    arrivalMs: 40,
    payload: Buffer.alloc(160, Buffer.from([0x20, 0xa0])),
    speech: { speechCandidate: true, likelyEcho: false, echoChecked: true },
  };
  const callee = generations.map((generation, i) => ({
    direction: "callee",
    source: "pbx_to_ua_rtp",
    callIdHash,
    channelIdHash,
    ssrc: 202,
    payloadType: 0,
    sequenceNumber: sequences[i],
    timestamp: sequences[i] * 160,
    arrivalMs: arrivals[i],
    payload: Buffer.alloc(
      160,
      i === silentIndex ? 0xff : Buffer.from([0x3c, 0xbc]),
    ),
    attribution: {
      callIdHash,
      playbackIdHash: playback(generation),
      playbackGeneration: generation,
    },
  }));
  const leadIn = callerLeadIn.map((arrivalMs, i) => ({
    ...caller,
    sequenceNumber: i,
    timestamp: i * 160,
    arrivalMs,
    payload: Buffer.alloc(160, 0xff),
    speech: { speechCandidate: false, likelyEcho: false, echoChecked: false },
  }));
  const packets = [...leadIn, caller, ...callee].sort(
    (a, b) => a.arrivalMs - b.arrivalMs,
  );
  const { tracks } = analyzeBidirectionalCall(packets);
  const scope = {
    runNamespaceHash,
    callIdHash,
    channelIdHash,
    externalMediaIdHash,
  };
  const rtp = { ...scope, trace: trace("rtp") };
  function track(leg, { analysis, wavBytes }, source, captureStartedMs) {
    const wav = ref(wavBytes);
    const counters = {
      packets: analysis.receivedPacketCount,
      payloadBytes: analysis.receivedPacketCount * 160,
      lostPackets: analysis.lostPacketCount,
      jitterUs: Math.round(analysis.jitterMs * 1000),
      ssrcHash: id("ssrc", String(analysis.ssrc)),
    };
    rtp[leg] = counters;
    return {
      source,
      wav,
      trace: ref(
        manifestBytes({
          ...scope,
          rtpTraceSha256: rtp.trace.sha256,
          source,
          captureStartedMs,
          ...counters,
          firstSequence: 0,
          lastSequence: analysis.maxSequence,
          firstTimestamp: 0,
          lastTimestamp: analysis.maxSequence * 160,
          wavSha256: wav.sha256,
        }),
      ),
    };
  }
  return {
    runKey,
    runNamespaceHash,
    packets,
    correlation: { callIdHash, channelIdHash },
    interruptSelector: {
      callIdHash,
      oldPlaybackIdHash: playback(1),
      oldPlaybackGeneration: 1,
      newPlaybackIdHash: playback(2),
      newPlaybackGeneration: 2,
      cutoffDeadlineMs: deadline,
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
      bridgeIdHash: hash("bridge"),
      externalMediaIdHash,
      source: "asterisk_ari",
      channelStartedMs: 5,
      bridgeJoinedMs: 12,
      externalMediaStartedMs: 11,
      channelEndedMs: 910,
      timeline: trace("ari"),
    },
    rtp,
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
      caller: track(
        "uaToPbx",
        tracks.caller,
        caller.source,
        callerCaptureStartedMs,
      ),
      assistant: track("pbxToUa", tracks.callee, callee[0].source, 20),
      callerCaptureStartedMs,
      assistantCaptureStartedMs: 20,
      firstAssistantAudioMs: firstAudioMs - 10,
      turnLatenciesMs: [10],
      assistantOutput: {
        providerSessionIdHash: hash("provider"),
        responseIdHash: hash("response"),
        firstCapturedMs: 20 + outputFrame * 20,
        captureEndedMs: 40 + outputFrame * 20,
        pcmSha256: digestBytes(
          tracks.callee.wavBytes.subarray(
            44 + outputFrame * 320,
            364 + outputFrame * 320,
          ),
        ),
        echoAssessment: "checked_non_echo",
        trace: trace("alignment"),
      },
    },
  };
}

test("the selector derives the cutoff, and only the measured number enters media", () => {
  const input = fixture();
  const ordinary = buildTrackEvidence({
    ...input,
    interruptSelector: undefined,
  });
  assert.ok(!Object.hasOwn(ordinary, "bargeInCutoffMs"));
  const expected = { ...ordinary, bargeInCutoffMs: 20 };
  assert.deepEqual(buildTrackEvidence(input), expected);
  assert.ok(!Object.hasOwn(input.media, "bargeInCutoffMs"));
  input.media.bargeInCutoffMs = 20;
  for (const packet of input.packets) packet.arrivalMs += 10000;
  assert.deepEqual(buildTrackEvidence(input), expected);
});

test("zero requires an observed clean cutover and a valid natural number", () => {
  const input = fixture({ generations: [1, 1, 2, 2, 2] });
  input.media.bargeInCutoffMs = 0;
  assert.equal(buildTrackEvidence(input).bargeInCutoffMs, 0);
  for (const invalid of [-0, -1, 0.5, null, "0", undefined]) {
    input.media.bargeInCutoffMs = invalid;
    assert.throws(() => buildTrackEvidence(input), /invalid_integer/);
  }
});

test("a claimed zero, in-call mismatch or impossible duration cannot override 20 ms", () => {
  const input = fixture();
  for (const value of [0, 19, 9999]) {
    input.media.bargeInCutoffMs = value;
    assert.throws(() => buildTrackEvidence(input), /interrupt_cutoff_mismatch/);
  }
});

test("rejects foreign selectors, packets and nested playback attribution", () => {
  const input = fixture();
  const foreign = hash("other-call");
  input.interruptSelector.callIdHash = foreign;
  assert.throws(() => buildTrackEvidence(input), /cross_call_packet/);
  input.interruptSelector.callIdHash = callIdHash;
  input.packets[0].callIdHash = foreign;
  assert.throws(() => buildTrackEvidence(input), /packet_correlation_mismatch/);
  input.packets[0].callIdHash = callIdHash;
  input.packets[0].attribution.callIdHash = foreign;
  assert.throws(
    () => buildTrackEvidence(input),
    /cross_call_attribution_packet/,
  );
});

test("checks both playback identities, generation ordering, deadline and profile", () => {
  const input = fixture();
  for (const [changes, reason] of [
    [{ oldPlaybackIdHash: hash("retry") }, /interrupt_cutoff_blocked/],
    [{ newPlaybackIdHash: hash("retry") }, /interrupt_cutoff_blocked/],
    [{ newPlaybackGeneration: 3 }, /interrupt_cutoff_blocked/],
    [{ oldPlaybackGeneration: 2 }, /invalid_selector/],
    [{ cutoffDeadlineMs: undefined }, /invalid_integer/],
    [{ cutoffDeadlineMs: 1_000_001 }, /cutoff_deadline_too_large/],
    [{ profile: { payloadType: 8 } }, /unsupported_profile_override/],
  ]) {
    const interruptSelector = { ...input.interruptSelector, ...changes };
    assert.throws(
      () => buildTrackEvidence({ ...input, interruptSelector }),
      reason,
    );
  }
});

for (const kind of ["non-enumerable property", "class getter"]) {
  test(`the meter and evidence agree on a profile from a ${kind}`, () => {
    for (const payloadType of [0, 8]) {
      const input = fixture();
      const profile = { payloadType };
      if (kind === "class getter") {
        class Selector {
          get profile() {
            return profile;
          }
        }
        input.interruptSelector = Object.assign(
          new Selector(),
          input.interruptSelector,
        );
      } else {
        Object.defineProperty(input.interruptSelector, "profile", {
          value: profile,
        });
      }
      const measure = () =>
        measureInterruptCutoff(input.packets, input.interruptSelector);
      const build = () => buildTrackEvidence(input);
      for (const claimed of [false, true]) {
        if (claimed) input.media.bargeInCutoffMs = 20;
        if (payloadType === 8) {
          assert.throws(measure, /unsupported_profile_override/);
          assert.throws(build, /unsupported_profile_override/);
        } else {
          assert.equal(measure().verdict, "pass");
          assert.equal(build().bargeInCutoffMs, 20);
        }
      }
    }
  });
}

test("the selector deadline is read once even when inherited", () => {
  const input = fixture();
  let reads = 0;
  input.interruptSelector = Object.create(input.interruptSelector, {
    cutoffDeadlineMs: { get: () => (++reads === 1 ? 19 : 60) },
  });
  assert.throws(() => buildTrackEvidence(input), {
    code: "interrupt_cutoff_fail",
    reasons: ["residual_audible_playback_after_cutoff_deadline"],
  });
  assert.equal(reads, 1);
});

test("a non-enumerable cutoff claim still requires a matching measurement", () => {
  for (const value of [0, 20, 9999]) {
    const input = fixture();
    Object.defineProperty(input.media, "bargeInCutoffMs", { value });
    assert.throws(
      () => buildTrackEvidence({ ...input, interruptSelector: undefined }),
      /missing_interrupt_selector/,
    );
    if (value === 20) {
      assert.equal(buildTrackEvidence(input).bargeInCutoffMs, value);
    } else {
      assert.throws(
        () => buildTrackEvidence(input),
        /interrupt_cutoff_mismatch/,
      );
    }
  }
});

test("a collector's inherited claim is checked against the same measurement", () => {
  const input = fixture();
  const collector = { bargeInCutoffMs: 20 };
  input.media = Object.assign(Object.create(collector), input.media);
  assert.equal(buildTrackEvidence(input).bargeInCutoffMs, 20);
  collector.bargeInCutoffMs = 0;
  assert.throws(() => buildTrackEvidence(input), {
    code: "interrupt_cutoff_mismatch",
  });
});

test("a previous pass cannot replace caller speech or missing playback attribution", () => {
  const input = fixture();
  input.media.bargeInCutoffMs = 20;
  const prior = measureInterruptCutoff(input.packets, input.interruptSelector);
  assert.equal(prior.verdict, "pass");
  const caller = input.packets.find((packet) => packet.direction === "caller");
  const speech = caller.speech;
  delete caller.speech;
  assert.throws(
    () => buildTrackEvidence({ ...input, interruptSelector: prior }),
    /invalid_caller_speech_evidence/,
  );
  assert.throws(
    () =>
      buildTrackEvidence({
        ...input,
        interruptSelector: undefined,
        measurement: prior,
      }),
    /missing_interrupt_selector/,
  );
  caller.speech = speech;
  delete input.packets[0].attribution;
  assert.throws(
    () => buildTrackEvidence({ ...input, measurement: prior }),
    /interrupt_cutoff_blocked/,
  );
});

test("a duplicate beyond the deadline cannot extend a truncated capture", () => {
  const input = fixture({ deadline: 61 });
  input.packets.push({ ...input.packets.at(-1), arrivalMs: 120 });
  assert.throws(() => buildTrackEvidence(input), {
    code: "interrupt_cutoff_blocked",
    reasons: ["no_callee_observation_through_cutoff_deadline"],
  });
});

const latePlayback = { generations: [1, 1, 1, 1, 2], deadline: 20 };

for (const claimed of [false, true]) {
  const mode = claimed ? "claimed" : "derived";
  for (const change of ["reference getters", "in-place replacement"]) {
    test(`${mode} cutoff stays with the passing WAV and trace despite ${change}`, () => {
      // Same silence count and cutoff, but only the first recording has
      // silence in the old frame that extends beyond the deadline.
      const passing = fixture({ ...latePlayback, silentIndex: 3 });
      const failing = fixture({ ...latePlayback, silentIndex: 1 });
      const other = buildTrackEvidence({
        ...failing,
        interruptSelector: undefined,
      });
      if (claimed) {
        passing.media.bargeInCutoffMs = 40;
        failing.media.bargeInCutoffMs = 40;
      }
      const expected = buildTrackEvidence(passing);
      assert.equal(expected.bargeInCutoffMs, 40);
      assert.equal(expected.assistant.silencePpm, other.assistant.silencePpm);
      assert.notDeepEqual(expected.assistant.wav, other.assistant.wav);
      assert.throws(() => buildTrackEvidence(failing), {
        code: "interrupt_cutoff_fail",
        reasons: ["residual_audible_playback_after_cutoff_deadline"],
        bargeInCutoffMs: 40,
      });

      const { assistant } = passing.media;
      const { wav, trace } = assistant;
      if (change === "reference getters") {
        let wavReads = 0;
        let traceReads = 0;
        Object.defineProperties(assistant, {
          wav: { get: () => (++wavReads <= 3 ? wav : other.assistant.wav) },
          trace: {
            get: () => (++traceReads <= 2 ? trace : other.assistant.trace),
          },
        });
      } else {
        Object.defineProperty(passing.interruptSelector, "profile", {
          get() {
            Object.assign(wav, other.assistant.wav);
            Object.assign(trace, other.assistant.trace);
            return { payloadType: 0 };
          },
        });
      }
      assert.deepEqual(buildTrackEvidence(passing), expected);
    });
  }

  for (const key of ["callerCaptureStartedMs", "endedMs"]) {
    test(`${mode} cutoff cannot gain 20 ms by rereading ${key}`, () => {
      const input = fixture({
        ...latePlayback,
        silentIndex: 3,
        callerCaptureStartedMs: 880,
      });
      if (claimed) input.media.bargeInCutoffMs = 40;
      const reject = () =>
        assert.throws(() => buildTrackEvidence(input), {
          code: "interrupt_window_exceeds_sip_window",
        });
      reject();
      let reads = 0;
      if (key === "endedMs") {
        Object.defineProperty(input.sip, key, {
          get: () => (++reads > 2 && reads <= 7 ? 920 : 900),
        });
      } else {
        Object.defineProperty(input.media, key, {
          get: () => (++reads <= 2 ? 880 : 860),
        });
      }
      reject();
      assert.equal(reads, 1);
    });
  }

  test(`${mode} cutoff accepts real trailing silence in both byte views`, () => {
    const input = fixture({ ...latePlayback, silentIndex: 3 });
    if (claimed) input.media.bargeInCutoffMs = 40;
    for (const bytes of [Buffer.alloc(162), new Uint8Array(162)]) {
      input.packets.at(-2).payload = bytes.fill(0xff, 1, 161).subarray(1, 161);
      const result = buildTrackEvidence(input);
      assert.equal(result.bargeInCutoffMs, 40);
      assert.equal(result.assistant.silencePpm, 200000);
      assert.deepEqual(result.assistant.wav, input.media.assistant.wav);
    }
  });

  for (const change of ["payload getter", "reused buffer"]) {
    test(`${mode} cutoff cannot hide audible playback via a ${change}`, () => {
      const input = fixture(latePlayback);
      if (claimed) input.media.bargeInCutoffMs = 40;
      const frame = input.packets.at(-2);
      const audible = frame.payload;
      const measured = measureInterruptCutoff(
        input.packets,
        input.interruptSelector,
      );
      assert.equal(measured.verdict, "fail");
      assert.equal(measured.bargeInCutoffMs, 40);
      let reads = 0;
      if (change === "payload getter") {
        // Previously WAV verification saw audio and the meter saw silence.
        Object.defineProperty(frame, "payload", {
          get: () => (++reads <= 5 ? audible : Buffer.alloc(160, 0xff)),
        });
      } else {
        Object.defineProperty(input.interruptSelector, "profile", {
          enumerable: true,
          get() {
            audible.fill(0xff);
            return { payloadType: 0 };
          },
        });
      }
      assert.throws(() => buildTrackEvidence(input), {
        code: "interrupt_cutoff_fail",
        verdict: measured.verdict,
        reasons: measured.reasons,
        bargeInCutoffMs: measured.bargeInCutoffMs,
      });
      if (change === "payload getter") assert.equal(reads, 1);
    });
  }
}

for (const interrupt of [false, true]) {
  test(`correlation, lifecycle and media fields are sampled once ${interrupt ? "with" : "without"} interruption`, () => {
    const input = fixture();
    if (!interrupt) delete input.interruptSelector;
    const expected = buildTrackEvidence(input);
    const rereads = [];
    function watch(record, path) {
      for (const [field, value] of Object.entries(record)) {
        const name = `${path}.${field}`;
        if (typeof value === "object") watch(value, name);
        let reads = 0;
        Object.defineProperty(record, field, {
          get() {
            if (++reads > 1) rereads.push(name);
            return value;
          },
        });
      }
    }
    for (const name of ["correlation", "sip", "ari", "rtp", "media"]) {
      watch(input[name], name);
    }
    assert.deepEqual(buildTrackEvidence(input), expected);
    assert.deepEqual(rereads, []);
  });
}

test("arrival, speech and playback tags retain their first observed values", () => {
  const input = fixture();
  const caller = input.packets.find((packet) => packet.direction === "caller");
  for (const [record, field] of [
    [input.packets.at(-1), "arrivalMs"],
    [caller.speech, "speechCandidate"],
    [input.packets[0].attribution, "playbackGeneration"],
  ]) {
    const value = record[field];
    let reads = 0;
    Object.defineProperty(record, field, {
      get: () => (++reads === 1 ? value : undefined),
    });
  }
  assert.equal(buildTrackEvidence(input).bargeInCutoffMs, 20);
});

for (const [scenario, options, verdict, reason, cutoff] of [
  [
    "missing tail",
    { deadline: 61 },
    "blocked",
    "no_callee_observation_through_cutoff_deadline",
    20,
  ],
  [
    "reordered tail",
    { sequences: [0, 1, 2, 4, 3] },
    "blocked",
    "reordered_packets_present",
    20,
  ],
  [
    "late audible playback",
    { deadline: 19 },
    "fail",
    "residual_audible_playback_after_cutoff_deadline",
    20,
  ],
  [
    "stale old frame within deadline",
    { generations: [1, 1, 2, 1, 2] },
    "fail",
    "stale_old_generation_frame_after_new_generation_started",
    40,
  ],
]) {
  test(`${scenario} retains ${verdict} even with the exact diagnostic number`, () => {
    const input = fixture(options);
    const measured = measureInterruptCutoff(
      input.packets,
      input.interruptSelector,
    );
    assert.equal(measured.verdict, verdict);
    assert.equal(measured.bargeInCutoffMs, cutoff);
    input.media.bargeInCutoffMs = cutoff;
    assert.throws(() => buildTrackEvidence(input), {
      code: `interrupt_cutoff_${verdict}`,
      verdict,
      reasons: [reason],
      ...(verdict === "fail" ? { bargeInCutoffMs: cutoff } : {}),
    });
  });
}

function checkHangupBoundary(input, cutoff, exactEnd, earlierEnds = []) {
  const measured = measureInterruptCutoff(
    input.packets,
    input.interruptSelector,
  );
  assert.equal(measured.verdict, "pass");
  assert.equal(measured.bargeInStartMs, 40);
  assert.equal(measured.bargeInCutoffMs, cutoff);
  for (const shift of [0, 10000]) {
    const packets = input.packets.map((packet) => ({
      ...packet,
      arrivalMs: packet.arrivalMs + shift,
    }));
    for (const media of [
      input.media,
      { ...input.media, bargeInCutoffMs: cutoff },
    ]) {
      const build = (endedMs) =>
        buildTrackEvidence({
          ...input,
          packets,
          media,
          sip: { ...input.sip, endedMs },
        });
      assert.equal(build(exactEnd).bargeInCutoffMs, cutoff);
      for (const end of [...earlierEnds, exactEnd - 1]) {
        assert.throws(() => build(end), {
          code: "interrupt_window_exceeds_sip_window",
        });
      }
    }
  }
}

for (const [observation, generations, arrivals, cutoff, missingReasons] of [
  [
    "deadline coverage",
    [1, 1, 1, 2],
    [0, 20, 40, 60],
    20,
    ["no_callee_observation_through_cutoff_deadline"],
  ],
  [
    "the only new generation frame",
    [1, 1],
    [0, 20],
    0,
    [
      "no_new_generation_frames_observed",
      "no_callee_observation_after_barge_in",
      "playback_cutoff_not_determinable",
    ],
  ],
]) {
  test(`${observation} requires a real arrival, including at hangup`, () => {
    const truncated = fixture({ generations, arrivals });
    truncated.sip.endedMs = 120;
    assert.throws(() => buildTrackEvidence(truncated), {
      code: "interrupt_cutoff_blocked",
      reasons: missingReasons,
    });
    for (const arrivalMs of [80, 100]) {
      const input = fixture({
        generations: [...generations, 2],
        arrivals: [...arrivals, arrivalMs],
      });
      input.sip.endedMs = 120;
      // A duplicate cannot extend coverage, but its own receipt must fit.
      const duplicate = { ...input.packets.at(-1), arrivalMs: 100 };
      input.packets.push(duplicate);
      assert.equal(buildTrackEvidence(input).bargeInCutoffMs, cutoff);
      duplicate.arrivalMs++;
      assert.equal(
        measureInterruptCutoff(input.packets, input.interruptSelector).verdict,
        "pass",
      );
      assert.throws(() => buildTrackEvidence(input), {
        code: "interrupt_window_exceeds_sip_window",
      });
      input.sip.endedMs++;
      assert.equal(buildTrackEvidence(input).bargeInCutoffMs, cutoff);
    }
  });

  for (const arrivalMs of [101, 881]) {
    test(`${observation} at ${arrivalMs} ms cannot rely on a post-hangup frame`, () => {
      const input = fixture({
        generations: [...generations, 2],
        arrivals: [...arrivals, arrivalMs],
      });
      // First audio at case 20 ms corresponds to capture 0 ms.
      checkHangupBoundary(input, cutoff, 20 + arrivalMs);
    });
  }
}

test("the last callee arrival also respects a later caller WAV onset", () => {
  const input = fixture({
    callerLeadIn: [40],
    arrivals: [0, 20, 40, 60, 101],
  });
  // Caller sample zero at 60 plus a silent frame, then 61 ms to receipt.
  checkHangupBoundary(input, 20, 141);
});

for (const [boundary, deadline, cutoff] of [
  ["playout", 20, 861],
  ["deadline", 861, 20],
]) {
  test(`a passing ${boundary} must fit after the first audible playback plus 40 ms`, () => {
    for (const callerCaptureStartedMs of [30, 60]) {
      const input = fixture({
        callerCaptureStartedMs,
        generations: [1, 1, 1, cutoff === 861 ? 1 : 2, 2],
        arrivals: [0, 20, 40, 881, 890],
        silentIndex: 3,
        deadline,
      });
      input.ari.channelEndedMs = 921;
      checkHangupBoundary(input, cutoff, 921, [900, 901]);
    }
  });
}

for (const [boundary, generation, deadline, cutoff] of [
  ["silent playout", 1, 20, 71],
  ["deadline", 2, 71, 20],
  ["audible playout", 1, 71, 71],
]) {
  test(`${boundary} includes the actual arrival gap after both tracks start`, () => {
    const input = fixture({
      callerCaptureStartedMs: 20,
      callerLeadIn: [0],
      generations: [1, 1, 1, generation, 2],
      arrivals: [0, 20, 40, 91, 95],
      silentIndex: boundary === "audible playout" ? undefined : 3,
      deadline,
    });
    checkHangupBoundary(input, cutoff, 131, [120]);
  });
}

test("caller arrival gap can exceed both the WAV prefix and the assistant bound", () => {
  const input = fixture({
    callerCaptureStartedMs: 30,
    callerLeadIn: [0],
    arrivals: [0, 20, 40, 91, 95],
    deadline: 71,
  });
  checkHangupBoundary(input, 20, 141);
});

test("the first RTP arrival must follow answer and bridge join on the case clock", () => {
  const input = fixture({
    callerCaptureStartedMs: 0,
    callerLeadIn: [0],
    generations: [1, 1, 2, 2, 2],
    arrivals: [20, 40, 60, 91, 105],
    deadline: 81,
  });
  // Bridge at 12, then at least 40 ms to onset and another 81 to deadline.
  checkHangupBoundary(input, 20, 133);
});

test("assistant sample zero bounds arrival even when the first packet is silent", () => {
  const input = fixture({
    callerCaptureStartedMs: 30,
    arrivals: [0, 35, 40, 91, 95],
    silentIndex: 0,
    firstAudioMs: 40,
    outputFrame: 1,
    deadline: 71,
  });
  checkHangupBoundary(input, 20, 131);
});

test("first audio time applies to the first audible arrival, skipping leading silence and duplicates", () => {
  const input = fixture({
    callerCaptureStartedMs: 30,
    arrivals: [0, 20, 40, 91, 95],
    silentIndex: 0,
    firstAudioMs: 50,
    outputFrame: 2,
    deadline: 71,
  });
  input.packets.splice(1, 0, {
    ...input.packets[0],
    arrivalMs: 5,
    payload: Buffer.alloc(160, 0x3c),
  });
  // First audible packet at 20, onset at 40. Case onset >= 50 + (40 - 20).
  checkHangupBoundary(input, 20, 141);
});

test("a first audible packet after onset contributes only its signed arrival difference", () => {
  const input = fixture({
    callerCaptureStartedMs: 30,
    arrivals: [0, 50, 70, 91, 95],
    silentIndex: 0,
    firstAudioMs: 80,
    outputFrame: 3,
    deadline: 71,
  });
  checkHangupBoundary(input, 50, 141);
});

test("a passing 850 ms cutoff cannot fit between caller sample zero at 60 and hangup at 900", () => {
  const input = fixture({
    generations: [1, 1, 1, 1, 2],
    arrivals: [0, 20, 40, 870, 890],
    deadline: 850,
  });
  input.media.bargeInCutoffMs = 850;
  assert.equal(
    measureInterruptCutoff(input.packets, input.interruptSelector).verdict,
    "pass",
  );
  assert.throws(() => buildTrackEvidence(input), {
    code: "interrupt_window_exceeds_sip_window",
  });
});

for (const [boundary, deadline, cutoff] of [
  ["playout", 20, 40],
  ["deadline", 40, 20],
]) {
  for (const claimed of [false, true]) {
    test(`${claimed ? "claimed" : "derived"} ${boundary} must fit from the caller frame to hangup`, () => {
      for (const callerCaptureStartedMs of [860, 861, 880]) {
        const input = fixture({
          callerCaptureStartedMs,
          generations: [1, 1, 1, cutoff === 40 ? 1 : 2, 2],
          silentIndex: 3,
          deadline,
        });
        if (claimed) input.media.bargeInCutoffMs = cutoff;
        for (const shift of [0, 10000]) {
          for (const packet of input.packets) packet.arrivalMs += shift;
          if (callerCaptureStartedMs === 860) {
            assert.equal(buildTrackEvidence(input).bargeInCutoffMs, cutoff);
          } else {
            assert.throws(() => buildTrackEvidence(input), {
              code: "interrupt_window_exceeds_sip_window",
            });
          }
        }
      }
    });
  }
}

test("caller speech starts after the silent WAV prefix even with tied arrivals and duplicates", () => {
  const input = fixture({
    callerCaptureStartedMs: 840,
    callerLeadIn: [40],
    deadline: 40,
  });
  const first = input.packets.find((packet) => packet.direction === "caller");
  input.packets.splice(input.packets.indexOf(first), 0, { ...first });
  assert.equal(buildTrackEvidence(input).bargeInCutoffMs, 20);
  input.sip.endedMs = 899;
  assert.throws(() => buildTrackEvidence(input), {
    code: "interrupt_window_exceeds_sip_window",
  });
});

test("a late caller retry must fit even after the silent caller WAV prefix", () => {
  const input = fixture({
    callerCaptureStartedMs: 840,
    callerLeadIn: [40],
    deadline: 40,
  });
  const speech = input.packets.find((packet) => packet.speech?.speechCandidate);
  input.packets.push({ ...speech, arrivalMs: 81 });
  // The ordinary caller anchor allows 60 ms. Speech starts one frame later.
  assert.ok(buildTrackEvidence({ ...input, interruptSelector: undefined }));
  assert.throws(() => buildTrackEvidence(input), {
    code: "interrupt_window_exceeds_sip_window",
  });
  input.sip.endedMs++;
  assert.equal(buildTrackEvidence(input).bargeInCutoffMs, 20);
});

for (const [name, options, exactEnd] of [
  [
    "caller first after assistant",
    { callerCaptureStartedMs: 100, deadline: 40 },
    140,
  ],
  [
    "assistant starts with silence",
    {
      silentIndex: 0,
      firstAudioMs: 40,
      outputFrame: 1,
      arrivals: [0, 35, 40, 60, 110],
    },
    130,
  ],
  [
    "assistant audio after silence",
    {
      silentIndex: 0,
      firstAudioMs: 60,
      outputFrame: 2,
      arrivals: [0, 20, 40, 60, 100],
    },
    140,
  ],
]) {
  test(`ordinary and interrupt captures share the same receipt limit for ${name}`, () => {
    const input = fixture(options);
    if (options.silentIndex === 0) {
      input.packets.splice(1, 0, {
        ...input.packets[0],
        arrivalMs: 5,
        payload: Buffer.alloc(160, 0x3c),
      });
    }
    for (const interruptSelector of [undefined, input.interruptSelector]) {
      const build = (endedMs) =>
        buildTrackEvidence({
          ...input,
          interruptSelector,
          sip: { ...input.sip, endedMs },
        });
      const media = build(exactEnd);
      assert.deepEqual(media.assistant.wav, input.media.assistant.wav);
      assert.equal(media.bargeInCutoffMs, interruptSelector ? 20 : undefined);
      assert.throws(() => build(exactEnd - 1), {
        code: interruptSelector
          ? "interrupt_window_exceeds_sip_window"
          : "arrival_span_exceeds_sip_window",
      });
    }
  });
}

test("a reordered audible callee frame after a gap is a first receipt, not a duplicate", () => {
  const input = fixture({
    sequences: [2, 0, 3, 4, 5],
    silentIndex: 0,
    firstAudioMs: 60,
    outputFrame: 3,
    arrivals: [0, 10, 60, 80, 120],
  });
  delete input.interruptSelector;
  // Sequence 0 arrives after silent sequence 2. Missing sequence 1 is
  // zero-filled in the WAV only. First audio at case 60 leaves 110 ms to cover.
  input.sip.endedMs = 170;
  const media = buildTrackEvidence(input);
  assert.equal(media.assistant.lostPackets, 1);
  assert.deepEqual(media.assistant.wav, input.media.assistant.wav);
  input.sip.endedMs--;
  assert.throws(() => buildTrackEvidence(input), {
    code: "arrival_span_exceeds_sip_window",
  });
});

test("answer bounds a caller-first capture even when bridge join and caller sample zero are earlier", () => {
  const input = fixture({
    callerCaptureStartedMs: 0,
    callerLeadIn: [0],
    arrivals: [20, 40, 60, 80, 130],
  });
  delete input.interruptSelector;
  input.ari.bridgeJoinedMs = 8;
  input.sip.endedMs = 140;
  assert.deepEqual(
    buildTrackEvidence(input).caller.wav,
    input.media.caller.wav,
  );
  input.sip.endedMs--;
  assert.throws(() => buildTrackEvidence(input), {
    code: "arrival_span_exceeds_sip_window",
  });
});

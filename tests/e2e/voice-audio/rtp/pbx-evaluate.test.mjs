// Synthetic calls for the judge of the isolated PBX runs. They prove what the
// judge accepts and refuses. They are not evidence of a real Asterisk call.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  encodeWavPcm16,
  ulawToPcm16Le,
} from "../sip-to-llm-sim/audio-synth.mjs";
import { encodeRtpPacket } from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import { corpusInput } from "./judge-saved.mjs";
import { readCall, readUdpDatagrams } from "./pbx-capture.mjs";
import { evaluateRun } from "./pbx-evaluate.mjs";
import {
  checkImpairment,
  pcmKey,
  playbackFrames,
  SCENARIOS,
} from "./pbx-scenarios.mjs";
import { createSpeechGate } from "./production-voice.mjs";

const START_US = 1_798_000_000_000_000;
const FRAME_US = 20_000;
const SILENCE = Buffer.alloc(160, 0xff);
const inputs = [
  corpusInput("c02-confirm-kokoro"),
  corpusInput("c04-correction-kokoro"),
];
const speech = inputs.map(({ ulaw }) => {
  const frames = Array.from({ length: ulaw.length / 160 }, (_, frame) =>
    ulaw.subarray(frame * 160, (frame + 1) * 160),
  );
  // Starts at the first frame that passes the worker's voice gate.
  const gate = createSpeechGate();
  const start = frames.findIndex((frame) => gate.assess(frame).speechCandidate);
  assert.ok(start >= 0);
  return frames.slice(start, start + 12);
});
const wavOf = (frames) => encodeWavPcm16(ulawToPcm16Le(Buffer.concat(frames)));

function udp(atUs, from, to, payload) {
  const record = Buffer.alloc(16 + 42);
  const size = 42 + payload.length;
  record.writeUInt32LE(Math.floor(atUs / 1_000_000), 0);
  record.writeUInt32LE(atUs % 1_000_000, 4);
  record.writeUInt32LE(size, 8);
  record.writeUInt32LE(size, 12);
  record.writeUInt16BE(0x0800, 28);
  record[30] = 0x45;
  record[39] = 17;
  record.writeUInt32BE(0x7f000001, 42);
  record.writeUInt32BE(0x7f000001, 46);
  record.writeUInt16BE(from, 50);
  record.writeUInt16BE(to, 52);
  record.writeUInt16BE(8 + payload.length, 54);
  return Buffer.concat([record, payload]);
}

function pcapOf(datagrams) {
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0xa1b2c3d4, 0);
  header.writeUInt32LE(1, 20);
  return Buffer.concat([header, ...datagrams.map((args) => udp(...args))]);
}

function sip(startLine, method, port) {
  const body = port
    ? `v=0\r\nc=IN IP4 127.0.0.1\r\nm=audio ${port} RTP/AVP 0\r\n`
    : "";
  return Buffer.from(
    `${startLine}\r\nCall-ID: call-1\r\nCSeq: 1 ${method}\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
  );
}

/**
 * One call on the PBX, 20 ms per slot: the caller speaks, the old playback
 * starts, the caller interrupts, the old playback ends, the new one follows.
 */
function synthesize({
  bridge = "softmix",
  residualFrames = 2,
  speaks = true,
  reachesUa = true,
} = {}) {
  const slots = 90;
  const interruptSlot = 40;
  const lines = Array.from({ length: slots }, () => ({
    label: "silence",
    payload: SILENCE,
  }));
  speech[0].forEach((payload, i) => {
    lines[5 + i] = { label: "first", payload };
  });
  speech[1].forEach((payload, i) => {
    lines[interruptSlot + i] = { label: "interrupt", payload };
  });
  const playbacks = [
    { id: "old-id", generation: 1, frames: speaks ? 60 : 0, marks: [] },
    { id: "new-id", generation: 2, frames: speaks ? 20 : 0, marks: [] },
  ];
  const callee = Array.from({ length: slots }, () => null);
  const play = ({ id, frames }, slot, count) =>
    playbackFrames(id, Math.min(frames, count)).forEach((payload, i) => {
      callee[slot + i] = payload;
    });
  play(playbacks[0], 25, interruptSlot - 25 + residualFrames);
  play(playbacks[1], 65, 20);

  const answeredUs = START_US + 40_000;
  const mediaUs = answeredUs + 5000;
  const caller = lines.map(({ payload }, i) => ({
    atUs: mediaUs + i * FRAME_US,
    from: 16000,
    to: 16010,
    sequence: (65_500 + i) & 0xffff,
    timestamp: (4_294_960_000 + i * 160) >>> 0,
    ssrc: 11,
    marker: i === 0,
    payload,
  }));
  const back = [];
  let sent = 0;
  let previous = -1;
  callee.forEach((payload, slot) => {
    // Only a mixing bridge fills the pauses.
    if (!payload && bridge !== "softmix") return;
    back.push({
      atUs: mediaUs + 9000 + slot * FRAME_US,
      from: 16010,
      to: 16000,
      sequence: (65_530 + sent) & 0xffff,
      timestamp: (4_294_966_000 + slot * 160) >>> 0,
      ssrc: 22,
      marker: slot !== previous + 1 || sent === 0,
      payload: payload ?? SILENCE,
    });
    previous = slot;
    sent += 1;
  });
  for (const { id, frames, marks } of playbacks) {
    playbackFrames(id, frames).forEach((frame, index) => {
      const packet = back.find(({ payload }) => payload.equals(frame));
      if (packet && index % 10 === 9) {
        marks.push({ lastFrame: index, atUs: packet.atUs + FRAME_US });
      }
    });
  }

  const endUs = mediaUs + slots * FRAME_US;
  const heard = reachesUa ? back : [];
  // The UA's receiver shifts its output by part of a frame.
  const uaPcm = Buffer.concat([
    Buffer.alloc(80),
    ...heard.map(({ payload }) => ulawToPcm16Le(payload)),
    Buffer.alloc(240),
  ]);
  const uaSide = (packets) => ({ packets, lost: 0 });
  return {
    rtp: [...caller, ...back].sort((a, b) => a.atUs - b.atUs),
    signalling: {
      invite: START_US,
      answer: answeredUs,
      ack: answeredUs + 100,
      bye: endUs + 60_000,
      byeOk: endUs + 61_000,
    },
    extra: [],
    caller: {
      call_id: "call-1",
      stopped_us: endUs,
      sent: caller.map(({ atUs }, i) => [atUs - 200, lines[i].label]),
      counters: {
        before_us: endUs + 1000,
        after_us: endUs + 1200,
        sent: uaSide(caller.length),
        received: uaSide(heard.length),
      },
    },
    uaReceivedWav: encodeWavPcm16(uaPcm),
    peer: {
      sipCallId: "call-1",
      channelId: "channel-1",
      externalMediaId: "media-1",
      bridgeId: "bridge-1",
      bridge: { type: "test", technology: bridge },
      playbacks,
      onsets: [{ atUs: 0, decidedUs: 0 }],
      statistics: [
        {
          beforeUs: endUs + 3000,
          afterUs: endUs + 4000,
          local_ssrc: 22,
          remote_ssrc: 11,
          txcount: back.length,
          rxcount: caller.length,
        },
      ],
      ari: {
        channelStarted: START_US / 1000 + 5,
        bridgeJoined: START_US / 1000 + 20,
        externalMediaStarted: START_US / 1000 + 10,
        channelEnded: (endUs + 65_000) / 1000,
      },
    },
    wavs: { first: wavOf(speech[0]), interrupt: wavOf(speech[1]) },
  };
}

function datagramsOf({ rtp, signalling: at, extra }) {
  return [
    [at.invite, 15061, 15060, sip("INVITE sip:a SIP/2.0", "INVITE", 16000)],
    [at.answer, 15060, 15061, sip("SIP/2.0 200 OK", "INVITE", 16010)],
    [at.ack, 15061, 15060, sip("ACK sip:a SIP/2.0", "ACK")],
    [at.bye, 15061, 15060, sip("BYE sip:a SIP/2.0", "BYE")],
    [at.byeOk, 15060, 15061, sip("SIP/2.0 200 OK", "BYE")],
    ...rtp.map(({ atUs, from, to, sequence, payload, marker, ...rest }) => {
      const packet = encodeRtpPacket({
        sequenceNumber: sequence,
        payload,
        ...rest,
      });
      if (marker) packet[1] |= 0x80;
      return [atUs, from, to, packet];
    }),
    ...extra,
  ].sort((a, b) => a[0] - b[0]);
}

// What the worker hears, unless a test says otherwise, is the caller's RTP.
const ingressOf = ({ rtp }) =>
  Buffer.concat(
    rtp
      .filter(({ from }) => from === 16000)
      .sort((a, b) => a.atUs - b.atUs)
      .map(({ payload }) => payload),
  );

function judge(run, options = {}) {
  const { caller, uaReceivedWav, wavs } = run;
  const peer = { ingress: ingressOf(run), ...run.peer };
  return evaluateRun({
    pcap: pcapOf(datagramsOf(run)),
    caller,
    uaReceivedWav,
    peer,
    wavs,
    inputs,
    runKey: Buffer.alloc(32, 5),
    ...options,
  });
}

test("a barge-in on a mixing bridge yields both tracks, a cutoff and the evidence record", () => {
  const report = judge(synthesize(), { evidence: true });
  assert.deepEqual(report.verdicts, {
    callerSource: "ua_rtp",
    returnAudio: "heard",
    cutoff: "pass",
    reasons: [],
  });
  const { caller, callee } = report.tracks;
  assert.equal(caller.receivedPacketCount, 90);
  assert.equal(callee.receivedPacketCount, 90);
  assert.equal(caller.lostPacketCount + callee.lostPacketCount, 0);
  assert.equal(caller.durationMs, 1800);
  assert.equal(caller.clippedSampleCount, 0);
  assert.equal(report.injection.speechFrames, 24);
  assert.equal(report.injection.pathDelayUs, 200);
  assert.equal(report.returnAudio.uaPlaybackFrames, 17 + 20);
  assert.equal(report.returnAudio.uaOtherAudibleSamples, 0);
  // The second residual frame arrives 29 ms after the onset and lasts 20 ms.
  assert.equal(report.cutoff.exactUs, 49_000);
  assert.equal(report.evidence.bargeInCutoffMs, 49);
  assert.equal(report.evidence.caller.packets, 90);
  assert.equal(report.evidence.caller.wav.sha256.length, 64);
});

test("a simple bridge pauses the return leg, and only its evidence record is refused", () => {
  const report = judge(synthesize({ bridge: "simple_bridge" }));
  assert.equal(report.verdicts.cutoff, "pass");
  assert.equal(report.tracks.callee.receivedPacketCount, 37);
  assert.deepEqual(
    report.tracks.callee.senderPauses.map(({ samples }) => samples),
    [(65 - 42) * 160],
  );
  assert.throws(
    () => judge(synthesize({ bridge: "simple_bridge" }), { evidence: true }),
    /sender_pause_outside_evidence_contract/u,
  );
});

test("an old playback that goes on after the barge-in fails", () => {
  const report = judge(synthesize({ residualFrames: 20 }));
  assert.equal(report.verdicts.cutoff, "fail");
  assert.deepEqual(report.verdicts.reasons, [
    "residual_audible_playback_after_cutoff_deadline",
  ]);
  assert.equal(report.cutoff.exactUs, 409_000);
});

test("no return audio counts only if the PBX is shown to have spoken", () => {
  const lost = judge(synthesize({ reachesUa: false }));
  assert.equal(lost.verdicts.returnAudio, "no_return");
  assert.equal(lost.returnAudio.pbxPlaybackPackets, 37);
  assert.equal(lost.verdicts.cutoff, null);
  for (const bridge of ["softmix", "simple_bridge"]) {
    const silent = judge(synthesize({ speaks: false, bridge }));
    assert.equal(silent.verdicts.returnAudio, "upstream_silent");
    assert.equal(silent.verdicts.cutoff, null);
  }
});

test("audio that did not come in on the UA's RTP cannot stand in for the caller", () => {
  const run = synthesize();
  // As when the PBX plays the caller's recording to the worker by itself.
  run.peer.ingress = ingressOf(run);
  run.wavs = {};
  run.caller.sent = run.caller.sent.map(([atUs]) => [atUs, "silence"]);
  for (const packet of run.rtp) {
    if (packet.from === 16000) packet.payload = SILENCE;
  }
  const report = judge(run);
  assert.equal(report.verdicts.callerSource, "not_ua_rtp");
  assert.equal(report.callerSource.foreignFrames, 24);
  assert.equal(report.injection.pathDelayUs, null);
  assert.equal(report.verdicts.cutoff, null);
});

for (const [name, mutate, message] of [
  [
    "another call's UA record",
    (run) => (run.caller.call_id = "call-2"),
    /sip_call_id_mismatch/u,
  ],
  [
    "another call's PBX record",
    (run) => (run.peer.sipCallId = "call-2"),
    /sip_call_id_mismatch/u,
  ],
  [
    "an SSRC the PBX did not send with",
    (run) => (run.peer.statistics[0].local_ssrc = 23),
    /pbx_ssrc_mismatch:callee/u,
  ],
  [
    "an SSRC the PBX did not receive",
    (run) => (run.peer.statistics[0].remote_ssrc = 12),
    /pbx_ssrc_mismatch:caller/u,
  ],
  [
    "a PBX that received fewer packets",
    (run) => (run.peer.statistics[0].rxcount -= 1),
    /pbx_receive_counter_mismatch/u,
  ],
  [
    "a UA that received fewer packets",
    (run) => (run.caller.counters.received.packets -= 1),
    /ua_receive_counter_mismatch/u,
  ],
  [
    "counters read before the UA stopped",
    (run) => (run.peer.statistics[0].beforeUs = run.caller.stopped_us - 1),
    /no_counter_read_between_packets/u,
  ],
  [
    "encoded audio that differs from the input",
    (run) => {
      const spoken = run.rtp.find(
        ({ from, payload }) => from === 16000 && payload !== SILENCE,
      );
      spoken.payload = Buffer.from(spoken.payload);
      spoken.payload[0] ^= 1;
    },
    /injected_audio_mismatch/u,
  ],
  [
    "a script that did not finish",
    (run) => (run.wavs.interrupt = wavOf([...speech[1], ...speech[1]])),
    /injection_incomplete/u,
  ],
]) {
  test(`the judge refuses ${name}`, () => {
    const run = synthesize();
    mutate(run);
    assert.throws(() => judge(run), message);
  });
}

test("noise that passes for the interruption is refused", () => {
  const run = synthesize();
  run.wavs = { first: run.wavs.first, noise: run.wavs.interrupt };
  run.caller.sent = run.caller.sent.map(([atUs, label]) => [
    atUs,
    label === "interrupt" ? "noise" : label,
  ]);
  assert.throws(() => judge(run), /onset_outside_interruption/u);
});

test("an echo of the old playback is ignored and does not reset echo checks before the real interruption", () => {
  const run = synthesize();
  const echoFrame = playbackFrames("old-id", 6)[5];
  const echoSlot = 32;
  const callerPacket = run.rtp.filter(({ from }) => from === 16000)[echoSlot];
  callerPacket.payload = echoFrame;
  run.caller.sent[echoSlot] = [run.caller.sent[echoSlot][0], "echo"];
  run.wavs = { ...run.wavs, echo: wavOf([echoFrame]) };
  const report = judge(run);
  assert.equal(report.verdicts.cutoff, "pass");
  assert.ok(report.cutoff.counts.callerLikelyEchoFrameCount >= 1);
  assert.equal(report.cutoff.exactUs, 49_000);
});

test("capture skew up to 1 ms before answeredUs keeps arrival times non-negative", () => {
  const run = synthesize();
  // Shift answer across a millisecond boundary while keeping packet 0 within
  // pbx-capture's 1 ms skew tolerance.
  run.signalling.answer = START_US + 41_427;
  run.signalling.ack = run.signalling.answer + 100;
  const firstCallee = run.rtp.find(({ from }) => from === 16010);
  firstCallee.atUs = run.signalling.answer - 446;
  const report = judge(run);
  assert.equal(report.verdicts.cutoff, "pass");
  assert.equal(report.tracks.callee.receivedPacketCount, 90);
});

test("UA counter check allows one in-flight packet within 5 ms before read and rejects older shortfalls", () => {
  const run = synthesize();
  const lastCallee = run.rtp.findLast(({ from }) => from === 16010);
  const inFlight = {
    ...lastCallee,
    atUs: run.caller.counters.before_us - 850,
    sequence: (lastCallee.sequence + 1) & 0xffff,
    timestamp: (lastCallee.timestamp + 160) >>> 0,
    payload: SILENCE,
  };
  run.rtp.push(inFlight);
  run.peer.statistics[0].txcount += 1;
  const report = judge(run);
  assert.equal(report.counters.uaReceivedEveryCapturedPacket, true);

  // One additional missing packet beyond the 5 ms window is still refused.
  const missingTwo = structuredClone(run);
  missingTwo.caller.counters.received.packets -= 1;
  assert.throws(() => judge(missingTwo), /ua_receive_counter_mismatch/u);

  // A single unread packet stamped older than 5 ms before read is still refused.
  const stale = synthesize();
  const staleLast = stale.rtp.findLast(({ from }) => from === 16010);
  stale.rtp.push({
    ...staleLast,
    atUs: stale.caller.counters.before_us - 5_500,
    sequence: (staleLast.sequence + 1) & 0xffff,
    timestamp: (staleLast.timestamp + 160) >>> 0,
    payload: SILENCE,
  });
  stale.peer.statistics[0].txcount += 1;
  assert.throws(() => judge(stale), /ua_receive_counter_mismatch/u);
});

test("records that contradict each other on the return audio are inconsistent", () => {
  const run = synthesize({ reachesUa: false });
  run.uaReceivedWav = synthesize().uaReceivedWav;
  run.peer.playbacks = run.peer.playbacks.map((playback) => ({
    ...playback,
    marks: [],
  }));
  assert.equal(judge(run).verdicts.returnAudio, "inconsistent");
});

const bySequence = (low) => (packet) => (packet.sequence & 15) === low;
const scenario = (name) => SCENARIOS.find((entry) => entry.name === name);

/** Loses every packet that the rule of the loss scenario matches. */
function judgeLoss(run) {
  const total = run.rtp.length;
  run.rtp = run.rtp.filter((packet) => !bySequence(5)(packet));
  const received = (port, untilUs) =>
    run.rtp.filter(({ from, atUs }) => from === port && atUs <= untilUs).length;
  const { statistics } = run.peer;
  statistics[0].rxcount = received(16000, statistics[0].beforeUs);
  const { counters } = run.caller;
  counters.received.packets = received(16010, counters.before_us);
  return { impairedPackets: total - run.rtp.length, ...judge(run) };
}

test("planned loss is counted on both legs and blocks the cutoff", () => {
  const report = judgeLoss(synthesize());
  assert.equal(report.verdicts.cutoff, "blocked");
  const { caller, callee } = report.tracks;
  assert.deepEqual(
    [caller.lostPacketCount, callee.lostPacketCount, report.impairedPackets],
    [5, 5, 11],
  );
  assert.equal(caller.packetLossRate, 5 / 89);
  // The caller's last packet is one of the lost ones. No gap can show that,
  // only the UA's own count.
  assert.deepEqual(report.counters.sentButNotCaptured, {
    caller: 6,
    callee: 5,
  });
  checkImpairment(scenario("loss"), report);
  assert.throws(
    () => checkImpairment(scenario("barge-in"), report),
    /unplanned_loss/u,
  );
  assert.throws(
    () =>
      checkImpairment({ ...scenario("loss"), lostSequence: undefined }, report),
    /unplanned_loss/u,
  );
});

test("a packet lost after the PBX counters were read is not held against them", () => {
  const run = synthesize();
  // The PBX sends 84, 85 and 86 before the hangup, and 85 is lost.
  const last = run.rtp.findLast(({ from }) => from === 16010);
  for (let i = 1; i <= 3; i += 1) {
    run.rtp.push({
      ...last,
      atUs: last.atUs + i * FRAME_US,
      sequence: last.sequence + i,
      timestamp: last.timestamp + i * 160,
      payload: SILENCE,
    });
  }
  const report = judgeLoss(run);
  assert.equal(report.tracks.callee.lostPacketCount, 6);
  assert.equal(report.counters.sentButNotCaptured.callee, 5);
  checkImpairment(scenario("loss"), report);
  // One packet more or less than the gaps before that reading is a mismatch.
  for (const callee of [4, 8]) {
    const counters = {
      ...report.counters,
      sentButNotCaptured: { caller: 6, callee },
    };
    assert.throws(
      () => checkImpairment(scenario("loss"), { ...report, counters }),
      /unplanned_loss:callee/u,
    );
  }
});

test("planned reordering is counted on both legs and blocks the cutoff", () => {
  const run = synthesize();
  for (const packet of run.rtp.filter(bySequence(9))) packet.atUs += 50_000;
  const report = { impairedPackets: 1, ...judge(run) };
  assert.deepEqual(report.verdicts.reasons, ["reordered_packets_present"]);
  checkImpairment(scenario("reorder"), report);
  assert.throws(
    () => checkImpairment(scenario("barge-in"), report),
    /unexpected_reorder/u,
  );
});

test("a rule that matched nothing and an unmeasured delay are refused", () => {
  const report = { impairedPackets: 0, ...judge(synthesize()) };
  assert.throws(
    () => checkImpairment(scenario("no-return"), report),
    /impairment_did_not_match/u,
  );
  assert.throws(
    () =>
      checkImpairment(scenario("delay-jitter"), {
        ...report,
        impairedPackets: 1,
      }),
    /unexpected_delay:caller/u,
  );
});

test("a packet that was only late stays in the call, and one sent after the BYE does not", () => {
  const run = synthesize();
  const returned = run.rtp.filter(({ from }) => from === 16010);
  const byeUs = run.signalling.bye;
  returned.at(-3).atUs = byeUs + 5000;
  run.extra.push([
    byeUs + 9000,
    16010,
    16000,
    encodeRtpPacket({
      sequenceNumber: (returned.at(-1).sequence + 1) & 0xffff,
      timestamp: 0,
      ssrc: 22,
      payload: SILENCE,
    }),
  ]);
  const call = readCall(pcapOf(datagramsOf(run)));
  assert.equal(call.packets.length, 180);
  assert.equal(call.afterBye, 1);
});

test("the capture reader refuses damaged and foreign captures", () => {
  const base = datagramsOf(synthesize());
  const pcap = pcapOf(base);
  assert.throws(() => readCall(pcap.subarray(0, -1)), /truncated_pcap/u);
  const foreignHost = Buffer.from(pcap);
  foreignHost[24 + 42] = 10;
  assert.throws(() => readCall(foreignHost), /capture_left_loopback/u);
  const [invite] = base;
  const otherCall = Buffer.from(
    invite[3].toString().replace("call-1", "call-2"),
  );
  for (const [extra, message] of [
    [[invite[0], 15061, 15060, otherCall], /expected_one_sip_dialog/u],
    [[invite[0], 16000, 16012, SILENCE], /rtp_outside_negotiated_ports/u],
  ]) {
    assert.throws(() => readCall(pcapOf([...base, extra].sort())), message);
  }
  const early = base.map(([atUs, ...rest]) =>
    rest[0] === 16000 ? [START_US + 1, ...rest] : [atUs, ...rest],
  );
  assert.throws(
    () => readCall(pcapOf(early.sort((a, b) => a[0] - b[0]))),
    /rtp_before_answer/u,
  );
});

test("two processors may stamp packets up to 1 ms out of order, and no more", () => {
  const at = (...times) =>
    readUdpDatagrams(
      pcapOf(times.map((us) => [START_US + us, 1, 2, SILENCE])),
    ).map(({ atUs }) => atUs - START_US);
  assert.deepEqual(at(5000, 4000, 6000), [4000, 5000, 6000]);
  assert.throws(() => at(5000, 3999), /capture_clock_went_back/u);
});

test("every playback frame is audible, unclipped and unique", () => {
  const keys = ["a", "b"].flatMap((id) => playbackFrames(id, 200).map(pcmKey));
  assert.equal(new Set(keys).size, 400);
  const gate = createSpeechGate();
  assert.ok(
    playbackFrames("a", 200).every(
      (frame) =>
        gate.assess(frame).speechCandidate &&
        frame.every((byte) => (byte & 0x7f) !== 0 && (byte & 0x7f) !== 0x7f),
    ),
  );
});

test("the UA refuses a WAV with a wrong sample rate before it places a call", () => {
  const caller = fileURLToPath(new URL("scripted_caller.py", import.meta.url));
  const wav = fileURLToPath(
    new URL(
      "../../../fixtures/voice-audio-e2e/seeds/c02-confirm-kokoro.wav",
      import.meta.url,
    ),
  );
  const run = (steps) =>
    spawnSync(
      "python3",
      [
        "-B",
        "-c",
        [
          "import importlib.util, json, sys",
          "spec = importlib.util.spec_from_file_location('caller_script', sys.argv[1])",
          "module = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(module)",
          "script = module.Script(json.loads(sys.argv[2]))",
          "labels = []",
          "for heard in (0, 0, 1, 1, 0, 0):",
          "    labels.append(script.next()[0])",
          "    if heard: script.heard()",
          "print(json.dumps([labels, script.timed_out]))",
        ].join("\n"),
        caller,
        JSON.stringify(steps),
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
  // The corpus original is 22,050 Hz.
  const wrongRate = run([{ wav, label: "first" }]);
  assert.notEqual(wrongRate.status, 0);
  assert.match(wrongRate.stderr, /ValueError/u);

  const waits = run([{ silence: 1 }, { until_return: 2, timeout: 10 }]);
  assert.equal(waits.status, 0, waits.stderr);
  assert.deepEqual(JSON.parse(waits.stdout), [
    ["silence", "wait", "wait", "wait", "end", "end"],
    false,
  ]);
  const gaveUp = run([{ until_return: 2, timeout: 2 }]);
  assert.deepEqual(JSON.parse(gaveUp.stdout), [
    ["wait", "wait", "end", "end", "end", "end"],
    true,
  ]);
});

test("the isolated RTP runner checks the PBX package with verify_pbx.py before creating evidence", () => {
  const runner = readFileSync(
    new URL("run-isolated.sh", import.meta.url),
    "utf8",
  );
  // The package is checked by the shared verifier before the evidence
  // directory is created or the archive is unpacked. The runner keeps no
  // package digest of its own.
  const check =
    'pbx_package=$(python3 -B "$root/tests/e2e/voice-audio/asterisk/isolated/verify_pbx.py" "$package")';
  const mkdir = 'mkdir -m 700 -- "$evidence"';
  const save = 'printf \'%s\\n\' "$pbx_package" >"$evidence/pbx-package.json"';
  assert.equal(runner.split(check).length, 2);
  assert.equal(runner.split(mkdir).length, 2);
  assert.equal(runner.split(save).length, 2);
  assert.ok(runner.indexOf(check) < runner.indexOf(mkdir));
  assert.ok(runner.indexOf(mkdir) < runner.indexOf(save));
  assert.ok(runner.indexOf(check) < runner.indexOf("tar -xzf"));
  assert.doesNotMatch(
    runner,
    /PBX_PACKAGE_SHA256|sha256sum\s+--check|verify_capture|[0-9a-f]{64}/iu,
  );
  // The verifier reads the release-build lock, so uncommitted changes there
  // must block a run and containers must receive it in sparse-checkout.
  const [, lock] = /^LOCK = ROOT \/ "(.+)"$/mu.exec(
    readFileSync(
      new URL("../asterisk/isolated/verify_pbx.py", import.meta.url),
      "utf8",
    ),
  );
  const [, inputsBlock] = /^inputs=\(([\s\S]*?)^\)/mu.exec(runner);
  const inputsList = inputsBlock.trim().split(/\s+/u);
  assert.ok(
    inputsList.some((path) => lock === path || lock.startsWith(`${path}/`)),
    `${lock} is not in inputs`,
  );
  assert.match(
    runner,
    /git -C "\$root" status --porcelain -- "\$\{inputs\[@\]\}"/u,
  );
});

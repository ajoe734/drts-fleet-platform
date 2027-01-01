import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports, createRequire } from "node:module";
import { PassThrough } from "node:stream";
import { createUaCaller } from "../scenario/ua-caller.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, after } from "node:test";
import { fileURLToPath } from "node:url";
import { geocode } from "../faults/isolated/api-preload.mjs";
import { bookingGeoEnvironment, isolatedSystem } from "./isolated-wiring.mjs";
import {
  encodeWavPcm16,
  linear16SampleToUlaw,
  ulawToPcm16Le,
} from "../sip-to-llm-sim/audio-synth.mjs";
import { readCapture } from "../asterisk/isolated/capture.mjs";
import { encodeRtpPacket } from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import {
  readBookingCapture,
  readPairedRecording,
  confirmedBooking,
  bookingDisclosure,
  readRecordingEvidence,
  completeDtmf,
} from "./booking-consent.mjs";
// booking-consent
{
  // Reconstruct the measured timing of an isolated PJSUA2 call. Only synthetic bytes.
  const before = 134;
  const after = 99;
  const count = before + 10 + after;
  const carrier = 16000;
  const pbx = 16012;
  const callId = "synthetic@127.0.0.1";
  const start = 1_798_000_000_000_000;
  const eventAt = start + before * 20000;
  const tickUs = [
    0, 20387, 39819, 60154, 80482, 99996, 120474, 139844, 160159, 180509,
  ];

  function record({ atUs, from, to, payload }) {
    const b = Buffer.alloc(58);
    b.writeUInt32LE(Math.floor(atUs / 1e6), 0);
    b.writeUInt32LE(atUs % 1e6, 4);
    b.writeUInt32LE(42 + payload.length, 8);
    b.writeUInt32LE(42 + payload.length, 12);
    b.writeUInt16BE(0x0800, 28);
    b[30] = 0x45;
    b[39] = 17;
    b.writeUInt32BE(0x7f000001, 42);
    b.writeUInt32BE(0x7f000001, 46);
    b.writeUInt16BE(from, 50);
    b.writeUInt16BE(to, 52);
    b.writeUInt16BE(8 + payload.length, 54);
    return Buffer.concat([b, payload]);
  }
  function sdp(port, pt, answer) {
    return [
      "v=0",
      "c=IN IP4 127.0.0.1",
      "m=audio " + port + " RTP/AVP 0 " + pt,
      "a=rtpmap:0 PCMU/8000",
      "a=rtpmap:" + pt + " telephone-event/8000",
      "a=fmtp:" + pt + " 0-16",
      ...(answer ? ["a=ptime:20"] : []),
      "",
    ].join("\r\n");
  }
  function fixture(change = () => {}, pt = 120) {
    const ua = Array.from({ length: count }, (_, i) => {
      const j = i - before;
      const event = j >= 0 && j < 10;
      const payload = event
        ? Buffer.from([1, j < 7 ? 10 : 138, 0, 0])
        : Buffer.alloc(160, i < before ? 0x10 : 0x50);
      if (event) payload.writeUInt16BE(Math.min(8, j + 1) * 160, 2);
      const stamp = j < 0 ? j * 160 : event ? 0 : 1920 + (j - 10) * 160;
      return {
        atUs: eventAt + (event ? tickUs[j] : j === 10 ? 199919 : j * 20000),
        ssrc: 1111,
        sequenceNumber: (65530 + j) & 65535,
        timestamp: (0xffffff00 + stamp) >>> 0,
        marker: j === 0 || i === 0,
        payloadType: event ? pt : 0,
        payload,
      };
    });
    const back = Array.from({ length: 200 }, (_, i) => ({
      atUs: eventAt + 149845 + (i - 100) * 20000 - (i < 100 ? 371443 : 0),
      sequenceNumber: i + 100,
      timestamp: i * 160 + (i < 100 ? 0 : 2968),
      marker: i === 0 || i === 100,
      ssrc: 2222,
      payloadType: 0,
      payload: Buffer.alloc(160, i < 100 ? 0x20 : 0x60),
    }));
    const opts = {
      ua,
      back,
      offer: sdp(carrier, pt, false),
      answer: sdp(pbx, pt, true),
      reason: "",
      id: callId,
    };
    change(opts);
    const rows = [];
    function signal(atUs, method, response = false, body = "") {
      const line = response
        ? "SIP/2.0 200 OK"
        : method + " sip:19000@127.0.0.1 SIP/2.0";
      const payload = Buffer.from(
        [
          line,
          "Call-ID: " + (method === "BYE" ? opts.id : callId),
          "CSeq: " + (method === "BYE" ? 2 : 1) + " " + method,
          ...(method === "BYE" && opts.reason
            ? ["Reason: " + opts.reason]
            : []),
          "Content-Length: " + body.length,
          "",
          body,
        ].join("\r\n"),
      );
      rows.push({
        atUs,
        from: response ? 15060 : 15061,
        to: response ? 15061 : 15060,
        payload,
      });
    }
    signal(start - 60000, "INVITE", false, opts.offer);
    signal(start - 40000, "INVITE", true, opts.answer);
    signal(start - 20000, "ACK");
    for (const [packets, from, to] of [
      [ua, carrier, pbx],
      [back, pbx, carrier],
    ]) {
      for (const p of packets)
        rows.push({ atUs: p.atUs, from, to, payload: encodeRtpPacket(p) });
    }
    signal(start + count * 20000, "BYE");
    signal(start + count * 20000 + 9000, "BYE", true);
    const header = Buffer.alloc(24);
    header.writeUInt32LE(0xa1b2c3d4);
    header.writeUInt32LE(1, 20);
    return Buffer.concat([
      header,
      ...rows.sort((a, b) => a.atUs - b.atUs).map(record),
    ]);
  }

  test("booking retains both PCMU tracks across digit 1 and a marked 3128-tick return jump", () => {
    const bytes = fixture();
    const input = Buffer.from(bytes);
    assert.throws(() => readCapture(bytes), /unexpected_payload_type/u);
    const m = readBookingCapture(bytes);
    assert.deepEqual(bytes, input);
    assert.equal(m.callId, callId);
    assert.equal(m.hangupCause, 16);
    assert.deepEqual(m.event, {
      pt: 120,
      digit: "1",
      durationMs: 160,
      packets: 10,
      terminalReports: 3,
      firstUs: eventAt,
      lastUs: eventAt + 180509,
      timestampOffset: 160,
      resumeOffset: 1920,
      resumeMarker: false,
    });
    assert.deepEqual(m.caller, { before, after, packets: 233, lostPackets: 0 });
    assert.deepEqual(m.callee, { packets: 200, lostPackets: 0, pauses: 1 });
    assert.equal(m.uaToPbx.counters.eventSamples, 1920);
    assert.equal(m.pbxToUa.counters.pausedSamples, 2968);
    const wav = (...parts) =>
      Buffer.from(encodeWavPcm16(ulawToPcm16Le(Buffer.concat(parts))));
    assert.deepEqual(
      m.uaToPbx.wav,
      wav(
        Buffer.alloc(before * 160, 0x10),
        Buffer.alloc(1920, 255),
        Buffer.alloc(after * 160, 0x50),
      ),
    );
    assert.deepEqual(
      m.pbxToUa.wav,
      wav(
        Buffer.alloc(16000, 0x20),
        Buffer.alloc(2968, 255),
        Buffer.alloc(16000, 0x60),
      ),
    );
  });

  test("booking uses a negotiated dynamic type, including a different event range in the answer", () => {
    const bytes = fixture((o) => {
      o.answer = o.answer.replace("0-16", "0-15");
    }, 101);
    assert.equal(readBookingCapture(bytes).event.pt, 101);
  });

  const changeEvent =
    (i, change) =>
    ({ ua }) =>
      change(ua[before + i]);
  for (const [name, change, reason] of [
    ["missing digit", ({ ua }) => ua.splice(before, 10), "booking_sequence"],
    [
      "wrong digit",
      changeEvent(4, (p) => (p.payload[0] = 2)),
      "booking_event_digit",
    ],
    [
      "wrong payload type",
      changeEvent(4, (p) => (p.payloadType = 101)),
      "booking_event_shape",
    ],
    [
      "truncated event",
      changeEvent(2, (p) => (p.payload = p.payload.subarray(0, 3))),
      "booking_event_shape",
    ],
    [
      "wrong event volume",
      changeEvent(0, (p) => p.payload[1]++),
      "booking_event_digit",
    ],
    [
      "reserved bit",
      changeEvent(1, (p) => (p.payload[1] |= 64)),
      "booking_event_digit",
    ],
    [
      "wrong duration",
      changeEvent(8, (p) => p.payload[3]++),
      "booking_event_digit",
    ],
    [
      "early terminal",
      changeEvent(5, (p) => (p.payload[1] |= 128)),
      "booking_event_digit",
    ],
    [
      "missing terminal bit",
      changeEvent(9, (p) => (p.payload[1] &= 127)),
      "booking_event_digit",
    ],
    [
      "missing marker",
      changeEvent(0, (p) => (p.marker = false)),
      "booking_event_shape",
    ],
    [
      "new marker",
      changeEvent(2, (p) => (p.marker = true)),
      "booking_event_shape",
    ],
    [
      "duplicate sequence",
      changeEvent(3, (p) => p.sequenceNumber--),
      "booking_sequence",
    ],
    [
      "wrong clock",
      changeEvent(4, (p) => p.timestamp++),
      "booking_event_shape",
    ],
    ["changed stream", changeEvent(8, (p) => p.ssrc++), "booking_stream"],
    [
      "second digit",
      changeEvent(16, (p) => (p.payloadType = 120)),
      "booking_event_window",
    ],
    [
      "event delay",
      ({ ua }) => ua.slice(before + 7).forEach((p) => (p.atUs += 19800)),
      "booking_event_timing",
    ],
    [
      "wrong restart marker",
      changeEvent(10, (p) => (p.marker = true)),
      "booking_event_boundary",
    ],
    [
      "wrong restart time",
      changeEvent(10, (p) => p.timestamp--),
      "booking_event_boundary",
    ],
    [
      "wrong event offset",
      changeEvent(-1, (p) => p.timestamp--),
      "booking_event_boundary",
    ],
    ["gap before", ({ ua }) => ua.splice(1, 1), "booking_sequence"],
    ["gap inside", ({ ua }) => ua.splice(before + 5, 1), "booking_sequence"],
    ["gap after", ({ ua }) => ua.splice(before + 12, 1), "booking_sequence"],
    ["lost return", ({ back }) => back.splice(99, 1), "booking_sequence"],
    [
      "unmarked pause",
      ({ back }) => (back[100].marker = false),
      "timestamp_inconsistent",
    ],
    [
      "wrong direction",
      ({ back }) => (back[10].payloadType = 120),
      "unexpected_payload_type",
    ],
    [
      "missing return",
      ({ back }) => back.splice(0),
      "booking_missing_direction",
    ],
    [
      "audio after BYE",
      ({ ua }) => (ua.at(-1).atUs += 21000),
      "booking_dialog",
    ],
    [
      "malformed PCMU",
      ({ ua }) => (ua[3].payload = Buffer.alloc(159)),
      "invalid_payload",
    ],
    [
      "missing fmtp",
      (o) => (o.answer = o.answer.replace("a=fmtp:120", "unknown")),
      "booking_event_mapping",
    ],
    [
      "invalid rate",
      (o) => (o.offer = o.offer.replace("event/8000", "event/16000")),
      "booking_event_mapping",
    ],
    [
      "wrong SDP",
      (o) => (o.answer = sdp(pbx, 101, true)),
      "booking_event_negotiation",
    ],
    ["different Call-ID", (o) => (o.id = "other"), "expected_one_sip_dialog"],
    [
      "non-normal clearing",
      (o) => (o.reason = "Q.850;cause=17"),
      "booking_hangup",
    ],
  ]) {
    test("booking rejects " + name, () => {
      assert.throws(
        () => readBookingCapture(fixture(change)),
        (err) => err.message.includes(reason),
      );
    });
  }
}
// ua-consent
{
  const dir = mkdtempSync(join(tmpdir(), "consent-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = (b) => createHash("sha256").update(b).digest("hex");
  function heard(audio) {
    const wav = encodeWavPcm16(ulawToPcm16Le(audio));
    const sha256 = sha(wav);
    const path = join(dir, sha256 + ".wav");
    writeFileSync(path, wav);
    return { path, sha256, duration_ms: audio.length / 8 };
  }
  function fixture(hz, ms = 1000) {
    const audio = Buffer.from(
      Array.from({ length: ms * 8 }, (_, i) =>
        linear16SampleToUlaw(
          Math.round(8000 * Math.sin((i * hz * Math.PI) / 4000)),
        ),
      ),
    );
    return { clip: { audio, sha256: sha(audio) }, heard: heard(audio) };
  }
  // Insert a silent PCMU packet in the received audio only. Its WAV digest
  // must be valid so the waveform check is what prevents completion.
  function heardWithSilence({ clip }, afterFrames) {
    const frameBytes = 160; // 20 ms at 8 kHz
    const offset = afterFrames * frameBytes;
    const audio = Buffer.concat([
      clip.audio.subarray(0, offset),
      Buffer.alloc(frameBytes, 0xff),
      clip.audio.subarray(offset),
    ]);
    return heard(audio);
  }
  const first = fixture(520);
  const second = fixture(740);
  const firstCut = fixture(520, 980);
  const secondCut = fixture(740, 980);
  const callId = "test@compose",
    channelId = "leg-A",
    asteriskId = "pbx-a";
  const occurredAt = "2026-01-22T14:11:10.123Z";
  const leg = {
    asterisk_id: asteriskId,
    channel: { id: channelId, protocol_id: callId },
  };
  const expectedSignal = {
    digit: "1",
    durationMs: 160,
    noticeSpeechId: 1,
    expectedNoticeUlaw: first.clip.audio,
    expectedNoticeSha256: first.clip.sha256,
    pbxNoticeEndedAt: occurredAt,
    pbxPlaybackCompleted: true,
    callId,
  };
  function scenario() {
    const abort = new AbortController();
    const boundary = {
      channelId,
      asteriskId,
      sourceEventId: "asterisk-recording-notice:media-marker",
      audioSha256: first.clip.sha256,
      occurredAt,
    };
    const frames = [
      { type: "calling", callId },
      { type: "answered" },
      { type: "rtp", direction: "ua_to_pbx_rtp" },
      { type: "rtp", direction: "pbx_to_ua_rtp" },
      { type: "speech_started", id: 1, atMs: 1 },
      { type: "speech_ended", id: 1, atMs: 1700, audio: { ...first.heard } },
    ];
    const next = [
      { type: "speech_started", id: 2, atMs: 2110 },
      { type: "speech_ended", id: 2, atMs: 3810, audio: { ...second.heard } },
    ];
    const clock = {
      ...leg,
      type: "ChannelVarset",
      variable: "DRTS_RECORDING_NOTICE_CLOCK",
      value: "independent-nonce",
      timestamp: "2026-01-22T14:11:10.123+0000",
    };
    const events = [
      { type: "ChannelDtmfReceived", channel: { id: "past-run" } },
      { ...leg, type: "StasisStart" },
      clock,
    ];
    const tone = {
      ...leg,
      type: "ChannelDtmfReceived",
      digit: "1",
      duration_ms: 160,
      timestamp: "2026-01-22T14:11:11.083+0000",
    };
    const sent = {
      type: "dtmf_sent",
      digit: "1",
      durationMs: 160,
      callId,
      startedAtMs: 1800,
      atMs: 1801,
      afterSpeechId: 1,
    };
    const commands = [],
      receipts = [];
    const notice = { ...first.clip, read: async () => boundary };
    const disclosure = { ...second.clip };
    const ua = {
      sendNoticeConsent(options) {
        commands.push(options);
      },
      async dtmfSent() {
        receipts.push(sent);
        events.push(tone);
        frames.push(...next);
        return sent;
      },
      dtmfReceipts: () => receipts.slice(),
    };
    async function wait(check, code, limit) {
      assert.ok(limit > 0 && limit <= 12000);
      for (let i = 0; i < 24; i++) {
        const value = await check();
        if (value) return value;
      }
      throw Object.assign(new Error(code), { code });
    }
    const run = () =>
      completeDtmf({
        ua,
        callId,
        frames,
        wait,
        events,
        channelId,
        notice,
        disclosure,
        signal: abort.signal,
      });
    return {
      run,
      abort,
      boundary,
      frames,
      next,
      clock,
      events,
      tone,
      sent,
      commands,
      receipts,
      notice,
      disclosure,
      ua,
    };
  }
  test("delayed persisted boundary, one tone, complete disclosure and only aggregate fields", async () => {
    const s = scenario();
    let reads = 0;
    s.notice.read = async () => {
      assert.equal(s.commands.length, 0);
      return ++reads === 3 ? s.boundary : undefined;
    };
    const result = await s.run();
    assert.equal(reads, 3);
    assert.deepEqual(s.commands, [expectedSignal]);
    assert.deepEqual(result, {
      speechIds: [1, 2],
      digit: "1",
      durationMs: 160,
      pbxGapMs: 800,
      noticeSha256: first.clip.sha256,
      disclosureSha256: second.clip.sha256,
    });
    s.frames.push({ type: "speech_ended", id: 3 });
    assert.deepEqual(
      s.frames
        .filter(
          (f) => f.type === "speech_ended" && !result.speechIds.includes(f.id),
        )
        .map((f) => f.id),
      [3],
    );
  });
  test("both complete clips with the same 20ms silence at the end allow consent", async () => {
    const s = scenario();
    s.frames.at(-1).audio = heardWithSilence(first, 50);
    s.next[1].audio = heardWithSilence(second, 50);
    const result = await s.run();
    assert.deepEqual(s.commands, [expectedSignal]);
    assert.deepEqual(result.speechIds, [1, 2]);
  });
  const hang = () => new Promise(() => {});
  for (const [name, code, change] of [
    ["wrong call", "binding", (s) => (s.frames[0].callId = "other")],
    [
      "wrong ARI caller",
      "binding",
      (s) => (s.events[1].channel = { id: "other", protocol_id: callId }),
    ],
    [
      "wrong notice asset",
      "asset",
      (s) => (s.notice.sha256 = second.clip.sha256),
    ],
    [
      "reused disclosure asset",
      "asset",
      (s) => Object.assign(s.disclosure, first.clip),
    ],
    ["incomplete first speech", "notice_timeout", (s) => s.frames.pop()],
    [
      "wrong notice waveform",
      "notice_audio",
      (s) => (s.frames.at(-1).audio = second.heard),
    ],
    [
      "notice missing 20ms",
      "notice_audio",
      (s) => (s.frames.at(-1).audio = firstCut.heard),
    ],
    [
      "notice with 20ms of silence inserted after frame 1",
      "notice_audio",
      (s) => (s.frames.at(-1).audio = heardWithSilence(first, 1)),
    ],
    [
      "changed received WAV",
      "notice_audio",
      (s) => (s.frames.at(-1).audio.sha256 = second.heard.sha256),
    ],
    ["early PBX tone", "early_tone", (s) => s.events.push(s.tone)],
    ["early UA receipt", "early_tone", (s) => s.receipts.push(s.sent)],
    [
      "notice never persisted",
      "notice_timeout",
      (s) => (s.notice.read = async () => undefined),
    ],
    ["stalled DB", "notice_timeout", (s) => (s.notice.read = hang)],
    [
      "failed DB",
      "notice_read",
      (s) =>
        (s.notice.read = async () => {
          throw new Error("raw db detail");
        }),
    ],
    [
      "unrelated evidence",
      "notice_boundary",
      (s) => (s.boundary.sourceEventId = "other:123"),
    ],
    [
      "foreign channel",
      "notice_boundary",
      (s) => (s.boundary.channelId = "other"),
    ],
    [
      "foreign PBX",
      "notice_boundary",
      (s) => (s.boundary.asteriskId = "other"),
    ],
    [
      "different persisted audio",
      "notice_boundary",
      (s) => (s.boundary.audioSha256 = second.clip.sha256),
    ],
    [
      "mismatched ARI clock",
      "notice_boundary",
      (s) => (s.clock.timestamp = s.tone.timestamp),
    ],
    ["missing clock", "notice_boundary", (s) => s.events.pop()],
    ["missing UA", "interrupted", (s) => s.frames.push({ type: "closed" })],
    ["overlapping notice", "speech_order", (s) => s.frames.push(s.next[0])],
    [
      "tone while reading",
      "early_tone",
      (s) =>
        (s.notice.read = async () => {
          s.events.push(s.tone);
          return s.boundary;
        }),
    ],
  ]) {
    test("never sends on " + name, async () => {
      const s = scenario();
      change(s);
      await assert.rejects(s.run(), { code: "consent_" + code });
      assert.equal(s.commands.length, 0);
    });
  }
  test("cancel during read prevents sending", async () => {
    const s = scenario();
    s.notice.read = async () => {
      s.abort.abort();
      return s.boundary;
    };
    await assert.rejects(s.run(), { name: "AbortError" });
    assert.equal(s.commands.length, 0);
  });
  for (const [name, code, change] of [
    ["unacknowledged command", "ua_timeout", (s) => (s.ua.dtmfSent = hang)],
    [
      "UA rejected",
      "ua_receipt",
      (s) =>
        (s.ua.dtmfSent = async () => {
          throw new Error("raw ua detail");
        }),
    ],
    ["UA wrong digit", "ua_receipt", (s) => (s.sent.digit = "2")],
    ["UA wrong call", "ua_receipt", (s) => (s.sent.callId = "other")],
    ["UA wrong speech", "ua_receipt", (s) => (s.sent.afterSpeechId = 2)],
    ["UA timestamp overlaps", "ua_receipt", (s) => (s.sent.startedAtMs = 1700)],
    ["PBX missing", "disclosure_timeout", (s) => (s.tone.type = "irrelevant")],
    [
      "PBX wrong channel",
      "pbx_tone",
      (s) => (s.tone.channel = { id: "other" }),
    ],
    ["PBX wrong instance", "pbx_tone", (s) => (s.tone.asterisk_id = "other")],
    ["PBX wrong digit", "pbx_tone", (s) => (s.tone.digit = "2")],
    ["PBX duration mismatch", "pbx_tone", (s) => (s.tone.duration_ms = 100)],
    [
      "PBX tone starts at boundary",
      "pbx_tone",
      (s) => (s.tone.timestamp = "2026-01-22T14:11:10.283Z"),
    ],
    [
      "PBX repeated tone",
      "tone_count",
      (s) => {
        const receive = s.ua.dtmfSent;
        s.ua.dtmfSent = () => {
          s.events.push(s.tone);
          return receive();
        };
      },
    ],
    ["disclosure not received", "disclosure_timeout", (s) => s.next.pop()],
    [
      "disclosure too early",
      "disclosure_order",
      (s) => (s.next[0].atMs = 1900),
    ],
    [
      "disclosure missing 20ms",
      "disclosure_audio",
      (s) => (s.next[1].audio = secondCut.heard),
    ],
    [
      "disclosure with 20ms of silence inserted after frame 23",
      "disclosure_audio",
      (s) => (s.next[1].audio = heardWithSilence(second, 23)),
    ],
    [
      "replayed notice",
      "disclosure_audio",
      (s) => (s.next[1].audio = first.heard),
    ],
    [
      "additional prompt",
      "speech_order",
      (s) => s.next.push({ id: 3, type: "speech_started", atMs: 4100 }),
    ],
  ]) {
    test("refuses completion on " + name, async () => {
      const s = scenario();
      change(s);
      await assert.rejects(s.run(), { code: "consent_" + code });
      assert.deepEqual(s.commands, [expectedSignal]);
    });
  }

  // Drive the real JS wrapper over an in-process simulation of its Python I/O.
  // Only dial() sees the mock. No Python process, socket or PBX is started.
  test("GAP1 caller protocol carries the expected DTMF command and receipt", async (t) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const s = scenario();
    const frames = [];
    const ua = createUaCaller({
      directory: dir,
      playbackAssets: [],
      clock: { fromMonotonicUs: (us) => Math.floor(us / 1000) },
      onFrame: (f) => frames.push(f),
    });
    const send = (value) => child.stdout.write(JSON.stringify(value) + "\n");
    function report({ type, atMs, callId, id, direction, audio }) {
      send({
        type,
        at_us: (atMs ?? 0) * 1000,
        call_id: callId,
        id,
        direction,
        audio,
      });
    }
    const commands = [];
    child.stdin.on("data", (bytes) => {
      const msg = JSON.parse(bytes.toString());
      commands.push(msg);
      queueMicrotask(() => {
        send({
          ...msg,
          type: "dtmf_sent",
          call_id: callId,
          started_us: 1800000,
          at_us: 1801000,
        });
        s.events.push(s.tone);
        s.next.forEach(report);
      });
    });
    const mock = t.mock.method(childProcess, "spawn", () => child);
    try {
      syncBuiltinESMExports();
      ua.dial(callId);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    try {
      s.frames.forEach(report);
      const result = await completeDtmf({
        ua,
        callId,
        frames,
        events: s.events,
        channelId,
        notice: s.notice,
        disclosure: s.disclosure,
        signal: s.abort.signal,
        wait: async (check, code) => {
          for (let i = 0; i < 24; i++) {
            const value = await check();
            if (value) return value;
          }
          throw new Error(code);
        },
      });
      assert.deepEqual(result.speechIds, [1, 2]);
      assert.deepEqual(commands, [
        { type: "dtmf", digit: "1", duration_ms: 160, after_speech_id: 1 },
      ]);
      assert.deepEqual(ua.dtmfReceipts(), [s.sent]);
    } finally {
      child.stdin.end();
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 0);
    }
  });
}
// independent
{
  const { voicePbxRecordedDisclosureSchema: schema } = createRequire(
    resolve("apps/api/package.json"),
  )("@drts/contracts");
  const id = (n) => "db03e83c-2a64-4567-9f84-bae67a54288" + n;
  const fixture = {
    runId: id(1),
    providerAccountId: "spike-endpoint",
    scopeId: id(2),
    lineBindingId: id(3),
    routeProfileId: id(4),
    routeProfileVersion: 1,
  };
  const switchId = "switch";
  const channelId = "18900000.1";
  const ts = (s) => new Date(Date.UTC(2026, 11, 27, 0, 0, s)).toISOString();
  const policy = {
    enabled: true,
    noticeAudio: { sha256: "a".repeat(64), format: "ulaw", expectedDigit: "1" },
    pairedDisclosureAudio: { sha256: "b".repeat(64), format: "ulaw" },
    disclosureTextVersion: "v1",
    consentEvidenceRef: "sample",
  };
  const noticeId = "asterisk-recording-notice:" + id(7);
  const dtmfId = "asterisk-dtmf:" + "e".repeat(64);
  const played = {
    asteriskId: switchId,
    completionSource: "provider_playback",
    outcome: "completed",
    disclosureTextVersion: "v1",
  };
  const events = [
    [
      "recording_notice_delivered",
      noticeId,
      {
        ...played,
        audioSha256: policy.noticeAudio.sha256,
        audioFormat: "ulaw",
        expectedDigit: "1",
        playbackMarkerId: id(7),
        consentEvidenceRef: "sample",
      },
    ],
    [
      "recording_consent_received",
      dtmfId,
      {
        asteriskId: switchId,
        noticeSourceEventId: noticeId,
        digit: "1",
        durationMs: 120,
        timingSource: "provider",
        replay: false,
      },
    ],
    [
      "recording_disclosure_completed",
      "asterisk-recording-disclosure:" + id(8),
      {
        ...played,
        captureId: id(9),
        captureStartedAt: ts(2),
        audioSha256: policy.pairedDisclosureAudio.sha256,
        playbackMarkerId: id(8),
        consentSourceEventId: dtmfId,
        recordingWindow: {
          timingSource: "provider",
          timingPrecision: "exact",
          startMs: 100,
          endMs: 1000,
        },
      },
    ],
  ];

  // Exercise row validation separately. The actual joins, transaction IDs
  // and session state are exercised on migrated PostgreSQL by run-isolated.
  async function sample(count, edit = () => {}, channel = channelId) {
    const rows = events
      .slice(0, count)
      .map(([event_type, source_event_id, payload], i) => ({
        event_type,
        source_event_id,
        payload: structuredClone(payload),
        recording_policy: structuredClone(policy),
        voice_session_id: id(5),
        call_id: "crm",
        provider_call_id: channelId,
        leg_id: id(6),
        session_version: 10 + count,
        last_applied_control_sequence: 4 + count,
        bound: true,
        same_write: i + 1 === count,
        occurred_at: new Date(ts(i + 1)),
        sequence: String(5 + i),
      }));
    edit(rows);
    const database = {
      async query(_sql, args) {
        assert.deepEqual(args, [
          fixture.providerAccountId,
          channel,
          fixture.scopeId,
          fixture.lineBindingId,
          fixture.routeProfileId,
          fixture.routeProfileVersion,
          "voice_audio_" + fixture.runId.replaceAll("-", ""),
        ]);
        return { rows: channel === channelId ? rows : [] };
      },
    };
    return readRecordingEvidence(
      { database, runId: fixture.runId },
      fixture,
      channel,
    );
  }

  for (const count of [0, 1, 2, 3]) {
    test("visible prefix of " + count + " events", async () => {
      const { notice, consent, disclosure } = await sample(count);
      assert.equal(notice?.markerId, count >= 1 ? id(7) : undefined);
      assert.equal(consent?.digit, count >= 2 ? "1" : undefined);
      assert.equal(disclosure?.captureId, count >= 3 ? id(9) : undefined);
    });
  }
  test("unrelated channel cannot supply any stage", async () => {
    const result = await sample(3, undefined, "other");
    assert.deepEqual(result, {
      notice: undefined,
      consent: undefined,
      disclosure: undefined,
    });
  });
  test("independent query pins the exact pre-disclosure sequence and version", async () => {
    const { disclosure } = await sample(3);
    const body = JSON.stringify({
      carrierLegId: id(6),
      carrierChannelId: channelId,
      asteriskId: switchId,
      captureId: id(9),
      markerId: id(8),
      consentSourceEventId: dtmfId,
      audioSha256: "b".repeat(64),
      disclosureTextVersion: "v1",
      mediaEpoch: 0,
      controlSequence: 6,
      sessionVersion: 12,
      captureStartedAt: ts(2),
      playbackCompletedAt: ts(3),
      startMs: 100,
      endMs: 1000,
    });
    const data = {
      applied: true,
      deduped: false,
      gap: false,
      applied_through_sequence: 7,
      session: {
        voice_session_id: id(5),
        call_id: "crm",
        provider_call_id: channelId,
        last_applied_control_sequence: 7,
        session_version: 13,
      },
    };
    const wire = {
      method: "POST",
      path:
        "/api/callcenter/voice/sessions/" + id(5) + "/pbx-recorded-disclosure",
      body,
      reply: { statusCode: 201, body: JSON.stringify({ data }) },
    };
    assert.deepEqual(bookingDisclosure(wire, disclosure, schema), {
      applied: true,
      deduped: false,
      appliedThroughSequence: 7,
      sessionVersion: 13,
    });
  });
  for (const [name, edit] of Object.entries({
    stale: (r) => (r[2].same_write = false),
    advanced: (r) => (r[2].last_applied_control_sequence = 8),
    missing: (r) => r.splice(1, 1),
    duplicate: (r) => r.push(r[0]),
    wrong_leg: (r) => (r[1].leg_id = "other"),
    wrong_call: (r) => (r[2].call_id = "other"),
    wrong_session: (r) => (r[1].voice_session_id = id(8)),
    wrong_source_or_epoch: (r) => (r[2].bound = false),
    wrong_marker: (r) => (r[2].source_event_id = "other"),
    early_tone: (r) => (r[1].payload.durationMs = 1000),
    wrong_digit: (r) => (r[1].payload.digit = "0"),
    switch_changed: (r) => (r[2].payload.asteriskId = "other"),
    late_playback: (r) => (r[2].payload.recordingWindow.endMs = 1001),
    unapproved_asset: (r) =>
      (r[0].recording_policy.pairedDisclosureAudio.sha256 = "other"),
  })) {
    test("reject " + name, async () =>
      assert.rejects(sample(3, edit), /invalid_recording_evidence/),
    );
  }
}
// booking-disclosure
{
  const { voicePbxRecordedDisclosureSchema: schema } = createRequire(
    resolve("apps/api/package.json"),
  )("@drts/contracts");
  const id = (n) => "ab24672e-08a0-4fea-910d-5b3c5b845d5" + n;
  const binding = {
    carrierLegId: id(1),
    carrierChannelId: "dummy-channel",
    asteriskId: "dummy-switch",
    consentSourceEventId: "asterisk-dtmf:" + "c".repeat(64),
    captureId: id(2),
    markerId: id(3),
    audioSha256: "d".repeat(64),
    disclosureTextVersion: "fixture-v1",
    controlSequence: 5,
    sessionVersion: 8,
  };
  const expected = {
    ...binding,
    voiceSessionId: id(4),
    callId: id(5),
    captureStartedAt: "2026-12-25T00:00:00.000Z",
    playbackCompletedAt: "2026-12-25T00:00:01.000Z",
    startMs: 100,
    endMs: 1000,
  };
  const path =
    "/callcenter/voice/sessions/" + id(4) + "/pbx-recorded-disclosure";
  const request = {
    ...binding,
    mediaEpoch: 0,
    captureStartedAt: "2026-12-25T00:00:00.000Z",
    playbackCompletedAt: "2026-12-25T00:00:01.000Z",
    startMs: 100,
    endMs: 1000,
  };
  const session = {
    voice_session_id: id(4),
    call_id: id(5),
    provider_call_id: binding.carrierChannelId,
    session_version: 9,
    last_applied_control_sequence: 6,
  };
  const data = {
    session,
    applied: true,
    deduped: false,
    gap: false,
    applied_through_sequence: 6,
  };
  const wire = (value) => Buffer.from(JSON.stringify(value));
  function check(overrides = {}, pins = expected) {
    const exchange = {
      method: "POST",
      path,
      body: wire(request),
      reply: { statusCode: 201, body: wire({ data }) },
      ...overrides,
    };
    return bookingDisclosure(exchange, pins, schema);
  }
  const receipt = {
    applied: true,
    deduped: false,
    appliedThroughSequence: 6,
    sessionVersion: 9,
  };
  test("the real schema and both API paths accept a boundary-aligned paired disclosure", () => {
    assert.deepEqual(schema.parse(request), request);
    assert.deepEqual(check(), receipt);
    assert.deepEqual(check({ path: "/api" + path }), receipt);
  });
  test("a durable replay retains its flags and cannot masquerade as a new application", () => {
    const retry = { applied: false, deduped: true };
    const reply = {
      statusCode: 200,
      body: wire({ data: { ...data, ...retry } }),
    };
    assert.deepEqual(check({ reply }), { ...receipt, ...retry });
  });
  for (const key of Object.keys(expected)) {
    test("an absent or unrelated pin fails closed for " + key, () => {
      for (const value of [undefined, "unrelated"]) {
        assert.equal(check({}, { ...expected, [key]: value }), undefined);
      }
    });
  }
  test("wrong route, HTTP failures and malformed input produce no disclosure", () => {
    for (const change of [
      { method: "GET" },
      { path: path + "/" },
      { path: path.replace(id(4), id(6)) },
      { body: "{" },
      { reply: { statusCode: 200, body: "{" } },
      { reply: { statusCode: 201, body: wire({ data, error: {} }) } },
      ...[199, 300, 403, "200"].map((statusCode) => ({
        reply: { statusCode, body: wire({ data }) },
      })),
    ])
      assert.equal(check(change), undefined);
  });
  test("the contract, DTMF path and exact playback boundary are mandatory", () => {
    for (const edit of [
      { startMs: 1000 },
      { endMs: 1001 },
      { captureStartedAt: "not UTC" },
      { unknown: true },
      { mediaEpoch: 1 },
      { audioSha256: "short" },
      { markerId: "bad" },
      { captureId: "bad" },
      { consentSourceEventId: "voice-speech:abcdefgh" },
    ])
      assert.equal(
        check(
          { body: wire({ ...request, ...edit }) },
          { ...expected, ...edit },
        ),
        undefined,
      );
  });
  test("only the acknowledged control sequence, session and carrier qualify", () => {
    for (const edit of [
      { gap: true },
      { appliedThroughSequence: 10 },
      { session: { ...session, sessionVersion: 10 } },
      { applied: false },
      { deduped: true },
      { applied: 1 },
      { deduped: "true" },
      { applied_through_sequence: 7 },
      { applied_through_sequence: undefined, appliedThroughSequence: 6 },
      ...[
        { voice_session_id: id(6) },
        { call_id: id(6) },
        { provider_call_id: "wrong" },
        { session_version: 10 },
        { last_applied_control_sequence: 7 },
      ].map((delta) => ({ session: { ...session, ...delta } })),
    ])
      assert.equal(
        check({
          reply: {
            statusCode: 201,
            body: wire({ data: { ...data, ...edit } }),
          },
        }),
        undefined,
      );
  });
}

const digest = (value) => createHash("sha256").update(value).digest("hex");

// Only the storage boundary is a double. Seal the fixture through the
// Worker's own segment metadata and final manifest writers.
async function pairedFixture() {
  const modules = isolatedSystem.loadProduct().loadCallModules();
  const objects = [];
  const now = "2026-12-26T00:00:02.000Z";
  const store = new modules.ObjectStoreRecorderObjectStore({
    async putObjectVersion(key, body, metadata) {
      const versionId = "v" + objects.length;
      const headers = Object.fromEntries(
        Object.entries(metadata).map(([k, v]) => [
          "x-amz-meta-" + k.toLowerCase(),
          v,
        ]),
      );
      objects.push({
        key,
        body: Buffer.from(body),
        versionId,
        metadata: headers,
        storedAt: Date.parse(now),
      });
      return { versionId, storedAt: now };
    },
    async getObjectVersion(key, versionId) {
      const obj = objects.find(
        (o) => o.key === key && o.versionId === versionId,
      );
      const metadata = Object.fromEntries(
        Object.entries(obj.metadata).map(([k, v]) => [
          k.slice("x-amz-meta-".length),
          v,
        ]),
      );
      return { ...obj, metadata, storedAt: now };
    },
  });
  const scope = {
    brandId: "brand",
    callId: "call",
    legId: "leg",
    recordingId: digest(JSON.stringify(["session", "leg"])),
  };
  const audio = Buffer.alloc(8000, 49);
  const disclosure = {
    voiceSessionId: "session",
    carrierLegId: scope.legId,
    callId: scope.callId,
    captureId: "capture",
    captureStartedAt: "2026-12-26T00:00:00.000Z",
    audioSha256: digest(audio),
    startMs: 200,
    endMs: 1200,
  };
  const closure = {
    closedEventId: "end",
    endedAt: now,
    endMs: 2000,
    checkpointRefs: [],
  };
  const segments = [];
  for (const channel of ["inbound", "outbound"]) {
    const bytes = Buffer.alloc(32000);
    if (channel === "outbound")
      Buffer.from(ulawToPcm16Le(audio)).copy(bytes, 3200);
    const metadata = {
      ...scope,
      channel,
      source: "recording_fork",
      startMs: 0,
      endMs: closure.endMs,
      utcStart: disclosure.captureStartedAt,
      utcEnd: now,
      checksum: digest(bytes),
      byteLength: bytes.length,
    };
    const ref = await store.putRecordingImmutable(metadata, bytes);
    delete metadata.source;
    segments.push({ ...metadata, ...ref });
  }
  const manifestRef = await new modules.FinalRecordingManifests(
    new modules.ImmutableRecordingManifests(store),
    { resolve: async () => closure },
  ).seal("synthetic", scope, segments);
  const final = {
    scope,
    recordingId: scope.recordingId,
    manifestRef,
    coverage: {
      startMs: 0,
      endMs: 2000,
      channels: ["inbound", "outbound"],
      closedEventId: "end",
      endedAt: now,
    },
  };
  return {
    modules,
    objects,
    brandId: scope.brandId,
    disclosure,
    audio,
    recordingRefSha256: digest(manifestRef.objectKey),
    closureSha256: digest(
      JSON.stringify({
        voiceSessionId: "session",
        pbxCarrierLegId: "leg",
        endedAt: now,
        endMs: 2000,
      }),
    ),
    journal: [
      ...segments.map((payload) => ({ kind: "segment", scope, payload })),
      { kind: "closure", eventKey: "closure", scope, payload: closure },
      { kind: "finalized", eventKey: "finalized", scope, payload: final },
    ],
  };
}

test("B01 reads back the actual versions of both tracks, including the exact recorded disclosure", async () => {
  const { modules, ...fixture } = await pairedFixture();
  const proof = await readPairedRecording({ modules, ...fixture });
  assert.equal(proof.durationMs, 2000);
  assert.equal(proof.inboundSha256, digest(fixture.objects[0].body));
  assert.equal(proof.outboundSha256, digest(fixture.objects[1].body));
  assert.equal(proof.manifestSha256, digest(fixture.objects[2].body));
  for (const change of [
    (x) => x.objects.shift(),
    (x) => x.objects.splice(1, 1),
    (x) => (x.objects[1].versionId = "other"),
    (x) => (x.objects[0].body[1] ^= 1),
    (x) => (x.objects[1].metadata["x-amz-meta-legid"] = "other"),
    (x) => (x.objects[2].body[1] ^= 1),
    (x) => x.journal.splice(0, 1),
    (x) => x.journal.pop(),
    (x) => x.journal.push(x.journal.at(-1)),
    (x) => (x.journal[0].scope.legId = "other"),
    (x) => (x.disclosure.callId = "other"),
    (x) => (x.disclosure.voiceSessionId = "other"),
    (x) => x.disclosure.startMs++,
    (x) => x.journal.at(-1).payload.coverage.endMs--,
    (x) => (x.closureSha256 = digest("other")),
    (x) => (x.recordingRefSha256 = digest("other")),
  ]) {
    const copy = structuredClone(fixture);
    change(copy);
    await assert.rejects(
      readPairedRecording({ modules, ...copy }),
      undefined,
      String(change),
    );
  }
});

test("the isolated diagnostic needs all three steps on the same recording and one completed dispatch", async () => {
  // Take the counters from the query that writes them to the receipt. A
  // counter added there and not judged here refuses every booking.
  let before;
  await isolatedSystem
    .loadProduct()
    .loadCallModules()
    .effects({
      database: {
        query: async (sql) => {
          const names = [...sql.matchAll(/\) (\w+)(?=,|$)/gu)];
          before = Object.fromEntries(names.map(([, name]) => [name, 0]));
          return { rows: [before] };
        },
      },
    });
  const common = {
    call: digest("caller"),
    session: digest("session"),
    closure: digest("closure"),
    recordingRefSha256: digest("manifest"),
    paired: {
      durationMs: 2000,
      captureSha256: digest("capture"),
      manifestSha256: digest("manifest body"),
      versionSha256: digest("version"),
      inboundSha256: digest("in"),
      outboundSha256: digest("out"),
    },
    settlement: {
      recording: "completed",
      recording_error: null,
      order_bound: true,
      dispatch: "pending",
    },
  };
  const booking = {
    ...common,
    booking: "passed",
    decision: "confirm",
    receipt: "succeeded",
    receivedFrames: 100,
    uaToPbx: { lostPackets: 0 },
    pbxToUa: { lostPackets: 0 },
    before,
    command: digest("command"),
    work: digest("work"),
    order: digest("order"),
    confirmation: digest("confirmation"),
    consent: {
      speechIds: [1, 2],
      noticeSha256: digest("notice"),
      disclosureSha256: digest("disclosure"),
      digit: "1",
      durationMs: 160,
      pbxGapMs: 50,
    },
  };
  const dispatch = {
    ...structuredClone(common),
    result: { status: "passed" },
    settlement: {
      ...common.settlement,
      dispatch: "completed",
      dispatch_error: null,
    },
    effects: {
      ...before,
      orders: 1,
      jobs: 1,
      assignments: 1,
      tasks: 1,
      dispatch: 1,
      receipts: 1,
      consumed: 1,
    },
    offer: {
      work: "completed",
      receipt_sha256: booking.command,
      work_sha256: booking.work,
      order_sha256: booking.order,
      confirmation_sha256: booking.confirmation,
      job_sha256: digest("job"),
      task_sha256: digest("task"),
      assignment_sha256: digest("assignment"),
    },
  };
  assert.equal(confirmedBooking(booking, dispatch), true);
  for (const change of [
    (b) => delete b.consent,
    (b) => (b.consent.pbxGapMs = 0),
    (b) => (b.booking = "blocked"),
    (b) => b.before.orders++,
    (b) => delete b.paired,
    (b) => (b.settlement.recording = "leased"),
    (_, d) => (d.result.status = "blocked"),
    (_, d) => (d.settlement.dispatch = "pending"),
    (_, d) => (d.paired.versionSha256 = digest("other")),
    (_, d) => (d.recordingRefSha256 = digest("other")),
    (_, d) => (d.call = digest("other")),
    (_, d) => (d.offer.order_sha256 = digest("other")),
    (_, d) => (d.offer.receipt_sha256 = digest("other")),
    (_, d) => (d.offer.work_sha256 = digest("other")),
    (_, d) => d.effects.dispatch++,
    (_, d) => d.effects.jobs++,
    (_, d) => d.effects.change_receipts++,
    (_, d) => d.effects.cancel_receipts++,
    (_, d) => d.effects.identity_grants++,
    (_, d) => (d.effects.unjudged = 0),
    (b) => b.before.identity_grants++,
    (_, d) => delete d.offer.task_sha256,
  ]) {
    const pair = structuredClone([booking, dispatch]);
    change(...pair);
    assert.equal(confirmedBooking(...pair), false, String(change));
  }
});

test("B01 checks the complete address and landmark through the API location service", async () => {
  isolatedSystem.loadProduct();
  const env = bookingGeoEnvironment({
    pickup: { lat: 24.92, lng: 121.23 },
    dropoff: { lat: 24.93, lng: 121.24 },
  });
  const places = JSON.parse(env.VOICE_FAULT_PLACES);
  const queries = [];
  const fetcher = async (input) => {
    const url = new URL(input.url ?? input);
    assert.equal(
      url.origin + url.pathname,
      "https://maps.googleapis.com/maps/api/geocode/json",
    );
    queries.push(url.searchParams.get("place_id"));
    return Response.json(geocode(url.searchParams, places));
  };
  const api = new URL("../../../../apps/api/", import.meta.url);
  const requireApi = createRequire(new URL("package.json", api));
  const load = (name) =>
    requireApi("tsx/cjs/api").require(
      fileURLToPath(new URL("src/modules/geo/" + name + ".ts", api)),
      fileURLToPath(import.meta.url),
    );
  const { GoogleGeoProvider } = load("google-geo.provider");
  const { GeoProviderConfigService } = load("geo-provider-config.service");
  const { GeoService } = load("geo.service");
  const { VoiceLocationService } = load("voice-location.service");
  const geo = new GeoService(
    new GoogleGeoProvider(fetcher, env),
    new GeoProviderConfigService(env),
  );
  const voice = new VoiceLocationService(geo);

  const park = "南港軟體園區二期";
  for (const [field, description, clues, valid] of [
    ["pickup", "松壽路20號", undefined, true],
    ["pickup", "示例信義區松壽路20號", undefined, true],
    ["pickup", "20號", { road_names: ["松壽路"], locality: "信義區" }, true],
    ["dropoff", park, undefined, true],
    ["dropoff", park, { landmark: park, locality: "南港區" }, true],
    ["dropoff", "示例南港軟體園區二期", { landmark: park }, true],
    ["pickup", "松壽路20號之1"],
    ["pickup", "松壽路20號", { locality: "中壢區" }],
    ["pickup", "松壽路20號", { road_names: ["中山路"] }],
    ["dropoff", "南港軟體園區"],
    ["dropoff", "南港軟體園區一期"],
    ["dropoff", "南港軟體園區十二期"],
    ["dropoff", "南港軟體園區一期", { landmark: park }],
    ["dropoff", park, { landmark: "南港軟體園區一期" }],
    ["dropoff", park, { locality: "信義區" }],
  ]) {
    queries.length = 0;
    let state;
    const store = {
      async findLocationTaskByRef(ref) {
        assert.equal(ref, state.locationTaskRef);
        return state;
      },
      async upsertLocationTask(row) {
        assert.equal(row.expectedVersion, state?.resolutionVersion);
        state = {
          ...row,
          resolutionVersion: (state?.resolutionVersion ?? 0) + 1,
        };
        return state;
      },
    };
    const execute = (input) =>
      voice.executeConversationalResolve({
        voiceSessionId: "synthetic-B01",
        store,
        input: { field, ...input },
      });
    const { data } = await execute({ mode: "search", description, clues });
    assert.equal(data.candidates.length, Number(Boolean(valid)), description);
    if (!valid) {
      assert.equal(data.resolution_state, "collecting_clues");
      assert.deepEqual(queries, [null]);
      continue;
    }
    const selected = await execute({
      mode: "select",
      location_task_ref: data.location_task_ref,
      expected_resolution_version: data.resolution_version,
      candidate_ref: data.candidates[0].candidate_ref,
    });
    assert.equal(selected.outcome, "ok");
    const stop = await voice.revalidateCommitted({
      ...state.resolvedLocation,
      pickupPlan: state.pickupPlan,
    });
    const id = "audio-" + field;
    assert.equal(stop.address.placeId, id);
    assert.deepEqual(queries, [null, id, id]);
  }
});

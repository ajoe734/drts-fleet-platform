// The recording side of the harness, checked with the Worker's own ARI client,
// capture parser, S3 client, recorder and manifests. No call and no provider.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import ari from "../../../../../apps/voice-media-worker/src/pbx/ari-http-client.ts";
import finals from "../../../../../apps/voice-media-worker/src/recording/final-manifest.ts";
import immutable from "../../../../../apps/voice-media-worker/src/recording/immutable-manifest.ts";
import stores from "../../../../../apps/voice-media-worker/src/recording/object-store-recorder.ts";
import config from "../../../../../apps/voice-media-worker/src/recording/s3-object-store-client.config.ts";
import s3 from "../../../../../apps/voice-media-worker/src/recording/s3-object-store-client.ts";
import recorders from "../../../../../apps/voice-media-worker/src/recording/sealed-recorder.ts";
import { AriLoopbackProtocolCore } from "../../../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import { formatSafeStructuredLog } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  pcm16LeToUlaw,
  ulawToPcm16Le,
} from "../../sip-to-llm-sim/audio-synth.mjs";
import { digitTone, frameDigit, keyDetector } from "./keypad.mjs";
import { startObjectStore } from "./object-store.mjs";
import { startRecorder } from "./recorder.mjs";
import {
  consentToRecording,
  contains,
  describeRecording,
  noticeDigit,
  settle,
} from "./settlement.mjs";

const signal = () => AbortSignal.timeout(5_000);
const silence = Buffer.alloc(160, 0xff);
// Audible frames that differ from each other.
function tone(frames, hz) {
  const pcm = Buffer.alloc(frames * 320);
  for (let i = 0; i < frames * 160; i++)
    pcm.writeInt16LE(
      Math.round(Math.sin((i * hz * 2 * Math.PI) / 8000) * 9000),
      i * 2,
    );
  const bytes = Buffer.from(pcm16LeToUlaw(pcm));
  return Array.from({ length: frames }, (_, i) =>
    bytes.subarray(i * 160, (i + 1) * 160),
  );
}
const pcmOf = (ulaw) => Buffer.from(ulawToPcm16Le(ulaw));

test("a key is heard once, when it is released, and nothing else is a key", () => {
  const heard = [];
  const detect = keyDetector((key) => heard.push(key));
  for (const digit of "1234567890*#ABCD") {
    assert(digitTone(digit).every((frame) => frameDigit(frame) === digit));
    digitTone(digit).forEach(detect);
    detect(silence);
    assert.deepEqual(heard.splice(0), [{ digit, durationMs: 160 }]);
  }
  digitTone("1", 2).forEach(detect);
  detect(silence);
  for (const hz of [697, 1209, 440]) tone(20, hz).forEach(detect);
  // One key right after another.
  [...digitTone("1", 4), ...digitTone("2", 5), silence].forEach(detect);
  assert.deepEqual(heard, [
    { digit: "1", durationMs: 80 },
    { digit: "2", durationMs: 100 },
  ]);
  assert.equal(frameDigit(silence), undefined);
  for (const digit of ["", "12", "E"])
    assert.throws(() => digitTone(digit), /digit/);
});

// The PBX core of the call, with the Worker's own ARI client in front of the
// recorder. Time moves only when the test says so.
async function line(t, { members = 2 } = {}) {
  let ms = Date.UTC(2026, 11, 24);
  const core = new AriLoopbackProtocolCore({
    ariUsername: "unit",
    ariPassword: "unit",
    stasisAppName: "test",
    carrierEndpointName: "trunk",
  });
  const events = [];
  core.eventListeners.add((text) => events.push(JSON.parse(text)));
  const recorder = await startRecorder({
    bridge: { ariServer: { core } },
    now: () => ms,
  });
  t.after(() => recorder.close());
  const client = (ariPassword) =>
    new ari.AriHttpClient({
      baseUrl: recorder.httpBaseUrl,
      ariUsername: "unit",
      ariPassword,
    });
  const worker = client("unit");
  const { channelId } = core.triggerSyntheticInboundCall({ dnis: "19000" });
  await worker.answerChannel(channelId);
  const bridge = await worker.createBridge("bridge", "drts_paired");
  const media = await worker.createExternalMediaChannel({
    app: "test",
    format: "ulaw",
    data: "session",
    channelId: "media",
  });
  await worker.addChannelToBridge(bridge.id, channelId);
  if (members > 1) await worker.addChannelToBridge(bridge.id, media.id);
  const heard = [];
  const socket = { sendText() {}, sendBinary: (bytes) => heard.push(bytes) };
  const connectionId = media.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
  core.connectMediaSocket(connectionId, socket);
  return {
    core,
    recorder,
    worker,
    client,
    channelId,
    events,
    heard,
    media,
    // The packets the caller sent, and those the caller was sent.
    caller: (frames) => {
      for (const frame of frames) {
        socket.sendBinary(frame);
        ms += 20;
      }
    },
    system: (frames) => {
      for (const frame of frames) {
        recorder.sent(frame);
        ms += 20;
      }
    },
    pass: (elapsed) => (ms += elapsed),
    now: () => ms,
    hangUp() {
      // The core stamps its own clock, so give it this one.
      t.mock.timers.enable({ apis: ["Date"], now: ms });
      core.hangupSyntheticCall(channelId);
      t.mock.timers.reset();
      return events.at(-1).timestamp;
    },
  };
}

test("the worker's own client reads back exactly what crossed the call after its consent", async (t) => {
  const call = await line(t);
  const { worker, recorder, channelId } = call;
  await worker.verifyPairedRecordingBridge(
    "bridge",
    channelId,
    call.media.id,
    signal(),
  );
  const before = tone(3, 500);
  call.system(before);
  await worker.setChannelVariable(
    channelId,
    "DRTS_RECORDING_NOTICE_CLOCK",
    "mark",
    signal(),
  );
  const noticeEndedAt = call.now();
  assert.equal(recorder.state.noticeEndedAt, noticeEndedAt);
  const varset = call.events.at(-1);
  assert.equal(varset.type, "ChannelVarset");
  assert.equal(varset.variable, "DRTS_RECORDING_NOTICE_CLOCK");
  assert.equal(varset.value, "mark");
  assert.equal(varset.channel.id, channelId);
  call.caller([...digitTone(noticeDigit), silence]);
  const key = call.events.at(-1);
  assert.equal(key.type, "ChannelDtmfReceived");
  assert.equal(key.digit, noticeDigit);
  // The Worker takes the press, not the release, as the time of the key.
  assert(Date.parse(key.timestamp) - key.duration_ms >= noticeEndedAt);

  const captureId = randomUUID();
  await worker.armPairedRecording(channelId, captureId, signal());
  assert.equal(recorder.state.refused, null);
  const zero = call.now();
  const answer = tone(6, 700);
  const spoken = tone(4, 900);
  call.caller(answer);
  call.pass(200);
  call.system(spoken);
  // One key after the start is part of the call, not a second consent.
  const keys = recorder.state.digits.length;
  call.caller([...digitTone("1"), silence]);
  assert.equal(recorder.state.digits.length, keys);
  await assert.rejects(
    worker.readFinalPairedRecording(
      channelId,
      captureId,
      new Date(call.now()).toISOString(),
      signal(),
    ),
    { status: 404 },
  );
  call.pass(7);
  const endedAt = call.hangUp();
  call.system(tone(2, 300));
  const read = (from, id = captureId, at = endedAt) =>
    from.readFinalPairedRecording(channelId, id, at, signal());
  const final = await read(worker);
  const whole = Math.floor((Date.parse(endedAt) - zero) / 20) * 20;
  assert.equal(final.endMs, whole);
  assert.equal(final.utcStart, new Date(zero).toISOString());
  assert.equal(final.utcEnd, recorder.final.endedAt);
  assert(Date.parse(final.utcEnd) <= Date.parse(endedAt));
  assert.deepEqual(Buffer.from(final.inbound), recorder.final.inbound);
  assert.deepEqual(Buffer.from(final.outbound), recorder.final.outbound);
  const at = (track, from, frames) =>
    Buffer.from(track).subarray(from * 16, (from + frames * 20) * 16);
  assert.deepEqual(at(final.inbound, 0, 6), pcmOf(Buffer.concat(answer)));
  assert.deepEqual(at(final.outbound, 320, 4), pcmOf(Buffer.concat(spoken)));
  assert(at(final.outbound, 0, 16).every((byte) => byte === 0));
  assert.equal(contains(recorder.final.outbound, Buffer.concat(before)), false);
  // The Worker still received every packet of the caller, unchanged.
  assert.equal(call.heard.length, 9 + 6 + 9);
  await assert.rejects(read(call.client("other")), { status: 401 });
  await assert.rejects(read(worker, randomUUID()), { status: 404 });
  await assert.rejects(read(worker, captureId, new Date(0).toISOString()), {
    status: 409,
  });
});

test("nothing is recorded without its own consent, twice, or on another bridge", async (t) => {
  const unasked = await line(t);
  await unasked.worker.setChannelVariable(
    unasked.channelId,
    "DRTS_PAIRED_RECORDING()",
    randomUUID(),
    signal(),
  );
  assert.equal(unasked.recorder.capture, undefined);
  assert.equal(unasked.recorder.state.refused, "consent");
  const other = randomUUID();
  await unasked.worker.setChannelVariable(
    unasked.channelId,
    "DRTS_RECORDING_CONSENT",
    other,
    signal(),
  );
  await unasked.worker.setChannelVariable(
    unasked.channelId,
    "DRTS_PAIRED_RECORDING()",
    randomUUID(),
    signal(),
  );
  assert.equal(unasked.recorder.capture, undefined);

  const alone = await line(t, { members: 1 });
  await alone.worker.armPairedRecording(
    alone.channelId,
    randomUUID(),
    signal(),
  );
  assert.equal(alone.recorder.state.refused, "bridge");
  assert.equal(alone.recorder.capture, undefined);

  const twice = await line(t);
  const first = randomUUID();
  await twice.worker.armPairedRecording(twice.channelId, first, signal());
  await twice.worker.armPairedRecording(
    twice.channelId,
    randomUUID(),
    signal(),
  );
  assert.equal(twice.recorder.state.refused, "already_armed");
  assert.equal(twice.recorder.capture.captureId, first);
});

test("the caller presses the key only after the whole notice and the PBX's end of it", async () => {
  const notice = { bytes: Buffer.concat(tone(5, 600)) };
  const press = async ({ ended = true, heard = notice.bytes, drained }) => {
    const queue = [];
    const recorder = {
      state: { noticeEndedAt: ended ? 1 : null, refused: null, digits: [] },
      capture: undefined,
    };
    const push = queue.push.bind(queue);
    queue.push = (...frames) => {
      recorder.capture = {};
      return push(...frames);
    };
    const report = {};
    const result = await consentToRecording({
      rx: { since: () => heard },
      queue,
      playback: { drained },
      recorder,
      notice,
      report,
      signal: AbortSignal.timeout(300),
    }).then(
      () => "pressed",
      (error) => error.name,
    );
    return { result, stage: report.stage, digits: queue.map(frameDigit) };
  };
  assert.deepEqual(await press({ drained: true }), {
    result: "pressed",
    stage: "recording_consent",
    digits: Array(8).fill(noticeDigit),
  });
  for (const change of [
    { ended: false, drained: true },
    { drained: false },
    { drained: true, heard: notice.bytes.subarray(160) },
  ])
    assert.deepEqual(await press(change), {
      result: "AbortError",
      stage: "recording_notice",
      digits: [],
    });
  // The recorder refused what the Worker asked it to record.
  const refused = { noticeEndedAt: 1, refused: "consent", digits: [] };
  await assert.rejects(
    consentToRecording({
      rx: { since: () => notice.bytes },
      queue: [],
      playback: { drained: true },
      recorder: { state: refused },
      notice,
      report: {},
      signal: signal(),
    }),
    /recording_refused/,
  );
});

const scope = {
  brandId: "brand",
  callId: "call",
  recordingId: "recording",
  legId: "leg",
};
const notice = {
  bytes: Buffer.concat(tone(5, 600)),
  sha256: "c".repeat(64),
};
const answer = Buffer.concat([...tone(6, 700), silence]);
const readback = Buffer.concat(tone(9, 900));

// A finished call whose recording the Worker's own classes stored. Its two
// segments and the manifest are written as after a real hangup.
async function stored(t, { said = answer, played = readback } = {}) {
  const call = await line(t);
  await call.worker.armPairedRecording(call.channelId, randomUUID(), signal());
  const frames = (bytes) =>
    Array.from({ length: bytes.length / 160 }, (_, i) =>
      bytes.subarray(i * 160, (i + 1) * 160),
    );
  call.system(frames(played));
  call.caller(frames(said));
  call.hangUp();
  const { final } = call.recorder;
  // S3's own times would depend on the second in which this test runs. Every
  // read of an object gives the same time, even when the next second begins.
  const bucket = await startObjectStore({
    lastModified: (storedAt) => new Date(storedAt + 1000).toUTCString(),
  });
  t.after(() => bucket.close());
  const store = new stores.ObjectStoreRecorderObjectStore(
    new s3.S3ObjectStoreClient(
      config.resolveVoiceRecordingS3StorageConfig(bucket.environment),
    ),
  );
  const segments = [];
  for (const channel of ["inbound", "outbound"]) {
    const recorder = new recorders.SealedRecorder(
      {
        authorize: async () => ({
          source: "recording_fork",
          channels: [channel],
        }),
      },
      store,
    );
    segments.push(
      await recorder.seal("credential", {
        ...scope,
        channel,
        startMs: 0,
        endMs: final.endMs,
        utcStart: final.cursor.sampleZeroUtc,
        utcEnd: final.endedAt,
        bytes: final[channel],
      }),
    );
  }
  const ref = await new finals.FinalRecordingManifests(
    new immutable.ImmutableRecordingManifests(store),
    {
      resolve: async () => ({
        closedEventId: "closure",
        endedAt: final.endedAt,
        endMs: final.endMs,
        checkpointRefs: [],
      }),
    },
  ).seal("credential", scope, segments);
  return {
    recorder: call.recorder,
    objects: bucket.objects,
    evidenceRef: ref.objectKey,
  };
}

test("a receipt calls a recording verified only when the stored objects hold this call", async (t) => {
  const call = await stored(t);
  const row = describeRecording({ ...call, notice, answer, readback });
  const { final } = call.recorder;
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(row, {
    media_path: "ari_loopback",
    source: "test_harness_capture",
    asterisk_evidence: false,
    notice_sha256: notice.sha256,
    consent_keys: 0,
    captured_ms: 320,
    captured_sha256: sha256(final.raw),
    packets: { caller: 7, system: 9, caller_silence_filled_ms: 180 },
    stored_segments: 2,
    stored_matches_capture: true,
    manifest_sha256: sha256(call.objects.at(-1).body),
    manifest_lists_segments: true,
    answer_recorded: true,
    summary_recorded: true,
    notice_recorded: false,
    verified: true,
  });
  assert.equal(formatSafeStructuredLog(row), JSON.stringify(row));

  const verified = (change) =>
    describeRecording({ ...call, notice, answer, readback, ...change })
      .verified;
  const altered = (index, change) =>
    call.objects.map((object, i) =>
      i === index ? { ...object, ...change } : object,
    );
  const flipped = Buffer.from(call.objects[0].body);
  flipped[100] ^= 1;
  for (const change of [
    { objects: altered(0, { body: flipped }) },
    { objects: altered(1, { versionId: "other" }) },
    { objects: call.objects.slice(1) },
    { objects: call.objects.slice(0, 2) },
    { objects: [] },
    { evidenceRef: undefined },
    { evidenceRef: "other" },
    { answer: Buffer.concat(tone(6, 400)) },
    { answer: silence },
    { readback: Buffer.alloc(0) },
    // A recording that began before the consent holds the notice.
    { notice: { ...notice, bytes: readback } },
    { recorder: { state: { digits: [] } } },
  ])
    assert.equal(verified(change), false, JSON.stringify(Object.keys(change)));
  // The Worker stores both directions. One of them twice is not the call.
  const [first, second, ...rest] = call.objects;
  const swapped = [
    { ...first, body: second.body },
    { ...second, body: first.body },
    ...rest,
  ];
  assert.equal(verified({ objects: swapped }), false);
});

test("the booking is read back only after its recording, its binding and its dispatch", async (t) => {
  const call = await stored(t);
  const run = async (scenario, states, change = {}) => {
    const reads = [];
    const report = { scenario };
    const live = {
      mediaSession: "session",
      channel: "channel",
      readback,
      booking: { presented: "ticket", presentation: { pinned: true } },
    };
    const error = await settle({
      run: "run",
      fixture: "fixture",
      live,
      report,
      ...call,
      notice,
      answer,
      signal: signal(),
      timeoutMs: 600,
      store: {
        async readSettlement(_run, id) {
          assert.equal(id, "session");
          const state = states[Math.min(reads.length, states.length - 1)];
          reads.push(state);
          return {
            legId: "leg",
            evidenceRef:
              state.recording === "completed" ? call.evidenceRef : null,
            report: {
              recording: null,
              dispatch: null,
              order_bound: null,
              recording_attempts: 1,
              dispatch_attempts: 1,
              session_open: true,
              ...state,
            },
          };
        },
        readSlot: async (...args) => ({ slot: args }),
        offered: async (...args) => ({ offered: args }),
      },
      ...change,
    }).then(
      () => null,
      (reason) => reason.message || reason.name,
    );
    return { error, report, reads };
  };
  const pending = { recording: "pending", dispatch: "pending" };
  const finalized = { recording: "completed", dispatch: "pending" };
  const unbound = { recording: "completed", dispatch: "completed" };
  const done = { ...unbound, order_bound: true };
  const booked = await run("B01", [pending, finalized, unbound, done]);
  assert.equal(booked.error, null);
  assert.equal(booked.reads.length, 4);
  const { final } = call.recorder;
  assert.deepEqual(booked.report.booking.offered, [
    "run",
    "fixture",
    { slot: ["run", "fixture", "channel", "ticket"] },
    { pinned: true },
    {
      voiceSessionId: "session",
      pbxCarrierLegId: "leg",
      endedAt: final.endedAt,
      endMs: final.endMs,
    },
  ]);
  assert.equal(booked.report.recording.verified, true);
  assert.equal(booked.report.settlement.dispatch, "completed");
  assert(booked.report.settlement.waited_ms >= 0);

  // A refused call has nothing to dispatch, but it was recorded as well.
  const refused = await run("B01-reject", [
    pending,
    { recording: "completed", dispatch: null },
  ]);
  assert.equal(refused.error, null);
  assert.equal(refused.report.booking, undefined);
  assert.equal(refused.report.recording.verified, true);

  for (const [states, stall_code, message] of [
    [[pending], "recording_not_finalized"],
    [[{ ...pending, recording: null }], "recording_not_finalized"],
    [
      [{ ...pending, recording: "failed" }],
      "recording_not_finalized",
      "work_failed",
    ],
    [[finalized], "dispatch_not_completed"],
    [[unbound], "dispatch_not_completed"],
    [
      [{ ...finalized, dispatch: "failed" }],
      "dispatch_not_completed",
      "work_failed",
    ],
    [
      [{ ...finalized, dispatch: "dead_letter" }],
      "dispatch_not_completed",
      "work_failed",
    ],
  ]) {
    const { error, report } = await run("B01", states);
    assert(error);
    if (message) assert.equal(error, message);
    assert.equal(report.stall_code, stall_code);
    assert.equal(report.booking, undefined);
    assert.equal(report.recording.captured_ms, final.endMs);
  }
  // An earlier failure code is not replaced.
  const report = { scenario: "B01", stall_code: "earlier" };
  assert((await run("B01", [pending], { report })).error);
  assert.equal(report.stall_code, "earlier");
});

test("the bucket answers only its own two calls, for its own key", async (t) => {
  const bucket = await startObjectStore();
  t.after(() => bucket.close());
  const client = (environment) =>
    new s3.S3ObjectStoreClient(
      config.resolveVoiceRecordingS3StorageConfig(environment),
    );
  const base = bucket.environment.VOICE_RECORDING_S3_ENDPOINT;
  const store = new stores.ObjectStoreRecorderObjectStore(
    client(bucket.environment),
  );
  const bytes = Buffer.from(JSON.stringify({ kept: true }));
  const first = await store.putImmutable(scope, bytes);
  const second = await store.putImmutable(scope, bytes);
  assert.equal(bucket.objects.length, 2);
  assert.notEqual(first.objectVersion, second.objectVersion);
  // As in S3, the time of an object has no fraction of a second.
  assert.equal(Date.parse(first.durableAt) % 1000, 0);
  const foreign = new stores.ObjectStoreRecorderObjectStore(
    client({
      ...bucket.environment,
      VOICE_RECORDING_S3_ACCESS_KEY_ID: "someone-else",
    }),
  );
  await assert.rejects(foreign.putImmutable(scope, bytes));
  assert.equal(bucket.objects.length, 2);
  const status = async (path, options) =>
    (await fetch(base + path, options)).status;
  assert.equal(await status("/elsewhere/key"), 404);
  assert.equal(await status("/voice-recording/key"), 403);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeWebSocketAcceptKey,
  decodeWsFrames,
  encodeWsServerFrame,
} from "../../../tools/voice-d2-live-provider/loopback-ws.mjs";
import { AriLoopbackProtocolCore } from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import {
  classifyVoiceApiEndpoint,
  computeBoundaryDelayMs,
  createApiObserverCore,
  evaluateUpstreamShaMatch,
  projectToolExecutionObservation,
  projectToolExecutionRequest,
} from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import {
  computeUlawRms,
  getUtteranceProvenance,
  linear16SampleToUlaw,
  packetizeUlaw20ms,
  pcm16LeToUlaw,
  ulawSampleToLinear16,
} from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";
import { inspectCandidateSource } from "../../../tools/voice-d2-live-provider/static-inspector.mjs";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import { validateGcpTarget } from "../../../tools/voice-d2-live-provider/cli.mjs";
import { D2_CASE_IDS } from "../../../tools/voice-d2-live-provider/offline-contract.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

test("RFC 6455 loopback WebSocket accept key and frame codec handle masked and binary frames", () => {
  // RFC 6455 §1.3 standard test vector.
  assert.equal(
    computeWebSocketAcceptKey("dGhlIHNhbXBsZSBub25jZQ=="),
    "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
  );

  const serverText = encodeWsServerFrame(
    0x1,
    Buffer.from("MEDIA_START", "utf8"),
  );
  const decodedText = decodeWsFrames(serverText);
  assert.equal(decodedText.error, null);
  assert.equal(decodedText.frames.length, 1);
  assert.equal(decodedText.frames[0].payload.toString("utf8"), "MEDIA_START");

  // Build masked client frame for "FLUSH_MEDIA".
  const plain = Buffer.from("FLUSH_MEDIA", "utf8");
  const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const maskedPayload = Buffer.alloc(plain.length);
  for (let i = 0; i < plain.length; i += 1) {
    maskedPayload[i] = plain[i] ^ mask[i & 3];
  }
  const clientFrame = Buffer.concat([
    Buffer.from([0x81, 0x80 | plain.length]),
    mask,
    maskedPayload,
  ]);
  const decodedMasked = decodeWsFrames(clientFrame);
  assert.equal(decodedMasked.error, null);
  assert.equal(decodedMasked.frames[0].payload.toString("utf8"), "FLUSH_MEDIA");
});

test("AriLoopbackProtocolCore implements Asterisk 22.12.0 ARI + chan_websocket protocol purely in memory", async (t) => {
  const core = new AriLoopbackProtocolCore({
    ariUsername: "d2user",
    ariPassword: "d2secretpassword",
    stasisAppName: "drts-voice-d2",
    carrierEndpointName: "drts-d2-trunk",
  });
  const authHeader = `Basic ${Buffer.from("d2user:d2secretpassword").toString("base64")}`;

  assert.equal(
    core.handleAriHttpRequest({
      method: "GET",
      path: "/ari/asterisk/info",
      authHeader: "Basic invalid",
    }).status,
    401,
  );

  const info = core.handleAriHttpRequest({
    method: "GET",
    path: "/ari/asterisk/info",
    authHeader,
  });
  assert.equal(info.status, 200);
  assert.match(info.body.system.entity_id, /^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/);
  assert.match(info.body.config.name, /^drts-pbx-[0-9a-f]{10}$/);

  const events = [];
  core.eventListeners.add((msg) => events.push(JSON.parse(msg)));

  const { channelId } = core.triggerSyntheticInboundCall({
    dnis: "synthetic-dnis-001",
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "StasisStart");
  assert.ok(events[0].channel.name.startsWith("PJSIP/drts-d2-trunk-"));

  assert.equal(
    core.handleAriHttpRequest({
      method: "POST",
      path: `/ari/channels/${channelId}/answer`,
      authHeader,
    }).status,
    204,
  );
  assert.equal(
    core.handleAriHttpRequest({
      method: "POST",
      path: "/ari/bridges",
      query: { bridgeId: "bridge-sess-1", type: "mixing" },
      authHeader,
    }).status,
    200,
  );
  assert.equal(
    core.handleAriHttpRequest({
      method: "POST",
      path: "/ari/bridges/bridge-sess-1/addChannel",
      query: { channel: channelId },
      authHeader,
    }).status,
    204,
  );

  const emRes = core.handleAriHttpRequest({
    method: "POST",
    path: "/ari/channels/externalMedia",
    query: {
      app: "drts-voice-d2",
      format: "ulaw",
      encapsulation: "none",
      transport: "websocket",
      connection_type: "server",
      data: "sess-1",
    },
    authHeader,
  });
  assert.equal(emRes.status, 200);
  assert.ok(emRes.body.name.startsWith("WebSocket/"));
  const connId = emRes.body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
  assert.ok(connId);

  const greeting = core.buildMediaStartGreeting(connId);
  assert.equal(
    greeting,
    `MEDIA_START connection_id:${connId} channel:${emRes.body.name} channel_id:${emRes.body.id} format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`,
  );

  // STOP_MEDIA_BUFFERING must NOT echo MEDIA_BUFFERING_COMPLETED synchronously:
  // the ack is only delivered once any audio queued ahead of it has actually
  // drained (see handleWorkerMediaFrame()'s doc comment / VOICE-LOOPBACK-
  // PLAYBACK-MARKER-20261221). A dedicated test below exercises the full
  // timing matrix with a controllable clock; this test only checks the
  // immediately-adjacent audible-output and flush bookkeeping.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const marker = "11111111-2222-4333-8444-555555555555";
  const toneUlaw = new Uint8Array(160).fill(linear16SampleToUlaw(8000));
  const completedMarkers = [];
  core.on("media_buffering_completed", (e) =>
    completedMarkers.push(e.markerId),
  );

  assert.equal(core.handleWorkerMediaFrame(connId, toneUlaw), null);
  assert.equal(requestPlaybackMarker(core, connId, marker), null);
  assert.equal(completedMarkers.length, 0, "must not complete before draining");

  // One 160-byte/20ms ulaw frame is already queued ahead of the marker: one
  // tick to arm the drain, one more to drain that frame, before the ack.
  t.mock.timers.tick(20);
  assert.equal(completedMarkers.length, 0);
  t.mock.timers.tick(20);
  assert.equal(completedMarkers.length, 1);
  assert.equal(completedMarkers[0], marker);

  const summary = core.getMediaAudioSummary(connId);
  assert.equal(summary.outbound_bytes, 160);
  assert.equal(summary.outbound_audible, true);
  assert.equal(summary.buffering_markers_count, 1);

  // A flush AFTER the ack already delivered must not retroactively erase it.
  core.handleWorkerMediaFrame(connId, "FLUSH_MEDIA");
  assert.equal(core.getMediaAudioSummary(connId).flush_count, 1);
  assert.equal(core.getMediaAudioSummary(connId).buffering_markers_count, 1);
});

/**
 * VOICE-LOOPBACK-PLAYBACK-MARKER-20261221: MEDIA_BUFFERING_COMPLETED must
 * gate on actual simulated playback progress, never on receipt of
 * STOP_MEDIA_BUFFERING alone. Reproduces the reported paid-simulation
 * discrepancy (worker-recorded completion at 43.8s vs. caller-observed
 * completion at 69.0s, a ~25s gap) directly against handleWorkerMediaFrame(),
 * and exercises the full acceptance matrix (0/2/25s audio, two consecutive
 * segments, mid-drain FLUSH_MEDIA, and connection close) using node:test's
 * built-in controllable clock (`t.mock.timers`) -- no fixed `setTimeout`
 * sleep anywhere in this file.
 */
function openSyntheticLegForTiming(core, sessionId) {
  const authHeader = `Basic ${Buffer.from("d2user:d2secretpassword").toString("base64")}`;
  const emRes = core.handleAriHttpRequest({
    method: "POST",
    path: "/ari/channels/externalMedia",
    query: { app: "drts-voice-d2", format: "ulaw", data: sessionId },
    authHeader,
  });
  assert.equal(emRes.status, 200);
  return emRes.body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
}

/** The two commands the worker sends to learn when its audio has played. */
function requestPlaybackMarker(core, connId, marker) {
  assert.equal(
    core.handleWorkerMediaFrame(connId, "START_MEDIA_BUFFERING"),
    null,
  );
  return core.handleWorkerMediaFrame(connId, `STOP_MEDIA_BUFFERING ${marker}`);
}

function newTimingCore() {
  return new AriLoopbackProtocolCore({
    ariUsername: "d2user",
    ariPassword: "d2secretpassword",
    stasisAppName: "drts-voice-d2",
    carrierEndpointName: "drts-d2-trunk",
  });
}

function newExternalPacingTimingCore() {
  return new AriLoopbackProtocolCore({
    ariUsername: "d2user",
    ariPassword: "d2secretpassword",
    stasisAppName: "drts-voice-d2",
    carrierEndpointName: "drts-d2-trunk",
    externalPlaybackPacing: true,
  });
}

// Synthetic ulaw payload sized to exactly `seconds` of simulated playback
// under this core's advertised 160-byte/20ms (8 bytes/ms @ 8kHz 8-bit)
// optimal_frame_size/ptime contract (see buildMediaStartGreeting()).
function ulawFrameForSeconds(seconds) {
  return new Uint8Array(Math.round(seconds * 1000 * 8)).fill(0xff);
}

// Repeatedly advances node:test's mocked clock in small fixed steps until
// `predicate()` is true (or `maxMs` is exhausted), returning elapsed ms.
// Small, uniform steps avoid a documented experimental-MockTimers quirk
// where a single large `tick()` call that both fires a timer AND triggers a
// newly chained `setTimeout()` anchors that new timer's deadline to the
// tick's requested end time rather than the moment it logically fired,
// which can misreport a chained multi-hop wait (verified against Node
// v22.23.2 while building this fix); a small step keeps that anchoring
// error bounded to one step per hop instead of compounding it.
async function tickUntil(t, predicate, { stepMs = 20, maxMs = 30_000 } = {}) {
  let elapsed = 0;
  while (!predicate() && elapsed < maxMs) {
    t.mock.timers.tick(stepMs);
    elapsed += stepMs;
  }
  return elapsed;
}

test("STOP_MEDIA_BUFFERING without START_MEDIA_BUFFERING is refused at once and never completes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newTimingCore();
  const connId = openSyntheticLegForTiming(core, "sess-stop-only");
  const marker = "12121212-1111-4111-8111-111111111111";
  const stop = `STOP_MEDIA_BUFFERING ${marker}`;
  const start = "START_MEDIA_BUFFERING";
  const refused = (command, reason) => {
    const reply = core.handleWorkerMediaFrame(connId, command);
    assert.match(reply, /^ERROR channel_id:\S+ error_text:/);
    assert.ok(reply.endsWith(`${reason}\n`), reply);
  };
  const notActive =
    "STOP_MEDIA_BUFFERING can't be called when media buffering isn't active.";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(1));
  refused(stop, notActive);

  assert.equal(core.handleWorkerMediaFrame(connId, start), null);
  refused(
    start,
    "START_MEDIA_BUFFERING can't be called when media buffering is already active.",
  );
  // A flush turns buffering off as well.
  core.handleWorkerMediaFrame(connId, "FLUSH_MEDIA");
  refused(stop, notActive);
  t.mock.timers.tick(60_000);
  assert.deepEqual(completed, []);

  // One START allows exactly one STOP.
  assert.equal(requestPlaybackMarker(core, connId, marker), null);
  refused(stop, notActive);
  t.mock.timers.tick(20);
  assert.deepEqual(completed, [marker]);
});

test("STOP_MEDIA_BUFFERING with zero preceding audio still waits at least one tick, never a synchronous reply", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newTimingCore();
  const connId = openSyntheticLegForTiming(core, "sess-0s");
  const marker = "aaaaaaaa-1111-4111-8111-111111111111";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  assert.equal(requestPlaybackMarker(core, connId, marker), null);
  assert.equal(completed.length, 0, "must never reply synchronously");

  const elapsed = await tickUntil(t, () => completed.length > 0);
  assert.equal(completed.length, 1);
  assert.equal(completed[0], marker);
  assert.ok(elapsed <= 40, `expected a single ~20ms tick, got ${elapsed}ms`);
});

test("STOP_MEDIA_BUFFERING waits for ~2s of preceding queued audio to drain before replying", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newTimingCore();
  const connId = openSyntheticLegForTiming(core, "sess-2s");
  const marker = "bbbbbbbb-2222-4222-8222-222222222222";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(2));
  requestPlaybackMarker(core, connId, marker);

  const elapsed = await tickUntil(t, () => completed.length > 0);
  assert.equal(completed.length, 1);
  assert.ok(
    elapsed >= 1_980 && elapsed <= 2_100,
    `expected ~2020ms (20ms arm + 2000ms drain), got ${elapsed}ms`,
  );
});

test("STOP_MEDIA_BUFFERING waits for ~25s of preceding queued audio to drain before replying (reproduces the 43.8s vs 69.0s gap)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newTimingCore();
  const connId = openSyntheticLegForTiming(core, "sess-25s");
  const marker = "cccccccc-3333-4333-8333-333333333333";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  // Single 25s worker message + immediate STOP_MEDIA_BUFFERING, exactly the
  // sequence the paid B01-reject simulation exhibited: the old (buggy)
  // handleWorkerMediaFrame() echoed MEDIA_BUFFERING_COMPLETED synchronously
  // here, before any of the 25s had "played".
  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(25));
  assert.equal(
    requestPlaybackMarker(core, connId, marker),
    null,
    "must never be the synchronous return value",
  );
  assert.equal(completed.length, 0);

  const elapsed = await tickUntil(t, () => completed.length > 0, {
    stepMs: 20,
    maxMs: 30_000,
  });
  assert.equal(completed.length, 1);
  assert.ok(
    elapsed >= 24_900 && elapsed <= 25_200,
    `expected ~25020ms (20ms arm + 25000ms drain), got ${elapsed}ms`,
  );
});

test("two consecutive queued audio segments (2s + 3s) add up across messages before the marker drains", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newTimingCore();
  const connId = openSyntheticLegForTiming(core, "sess-two-segments");
  const marker = "dddddddd-4444-4444-8444-444444444444";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(2));
  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(3));
  requestPlaybackMarker(core, connId, marker);

  const elapsed = await tickUntil(t, () => completed.length > 0, {
    stepMs: 20,
    maxMs: 10_000,
  });
  assert.equal(completed.length, 1);
  assert.ok(
    elapsed >= 4_980 && elapsed <= 5_100,
    `expected ~5020ms (20ms arm + 2000ms + 3000ms drain), got ${elapsed}ms`,
  );
});

test("FLUSH_MEDIA mid-drain discards unplayed audio and any not-yet-delivered marker; it is never delivered later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newTimingCore();
  const connId = openSyntheticLegForTiming(core, "sess-mid-flush");
  const marker = "eeeeeeee-5555-4555-8555-555555555555";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(10));
  requestPlaybackMarker(core, connId, marker);
  // Let the drain arm and take one step into the still-unplayed 10s frame.
  t.mock.timers.tick(20);
  core.handleWorkerMediaFrame(connId, "FLUSH_MEDIA");

  // Advance far past where the marker would otherwise have fired.
  t.mock.timers.tick(60_000);
  assert.equal(completed.length, 0, "a flushed marker must never be delivered");
  assert.equal(core.getMediaAudioSummary(connId).buffering_markers_count, 0);
  assert.equal(core.getMediaAudioSummary(connId).flush_count, 1);
});

test("closing the media connection stops any pending marker and leaves no drain timer running", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newTimingCore();
  const connId = openSyntheticLegForTiming(core, "sess-disconnect");
  const marker = "ffffffff-6666-4666-8666-666666666666";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(5));
  requestPlaybackMarker(core, connId, marker);
  t.mock.timers.tick(20);

  core.closeMediaConnection(connId);

  // No pending timer should remain to fire, no matter how far the clock
  // advances, and no late reply may ever arrive after close.
  t.mock.timers.tick(60_000);
  assert.equal(completed.length, 0, "no reply after the connection closed");
});

/**
 * VOICE-LOOPBACK-PLAYBACK-MARKER-20261221 R1 retest: with
 * `externalPlaybackPacing: true`, `#advanceQueueOnce()` used to return
 * early the instant it shifted the one audio entry off the head, leaving
 * any ack that became the new head completely stranded -- it would only
 * ever fire on some *later* call that happened to find an ack at the head
 * BEFORE touching any audio, which a pacing harness that calls
 * `drainExternalPlaybackFrame()` once per finished media message has no
 * reason to ever make. These tests drive the queue purely through
 * `drainExternalPlaybackFrame()` (never the internal ptime timer, which is
 * disarmed under this mode) and assert on the real `sendText()` calls
 * reaching `core.mediaSockets`, not just the synchronous return value.
 */
function openExternalPacingLegForTiming(core, sessionId) {
  const connId = openSyntheticLegForTiming(core, sessionId);
  const sent = [];
  core.mediaSockets.set(connId, {
    closed: false,
    sendText: (text) => sent.push(text),
  });
  return { connId, sent };
}

test("externalPlaybackPacing: a marker queued directly behind one drained audio message fires on that same drain call, not a later one", () => {
  const core = newExternalPacingTimingCore();
  const { connId, sent } = openExternalPacingLegForTiming(core, "sess-ext-25s");
  const marker = "11111111-2222-4333-8444-555555555555";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(25));
  requestPlaybackMarker(core, connId, marker);
  assert.equal(completed.length, 0, "must not fire before its audio drains");

  assert.equal(core.drainExternalPlaybackFrame(connId), true);
  assert.deepEqual(completed, [marker]);
  assert.deepEqual(sent, [`MEDIA_BUFFERING_COMPLETED ${marker}`]);

  // A second, unrelated drain call (e.g. the harness confirming nothing
  // else outstanding) must not re-deliver or duplicate the marker.
  assert.equal(core.drainExternalPlaybackFrame(connId), true);
  assert.deepEqual(completed, [marker]);
  assert.deepEqual(sent, [`MEDIA_BUFFERING_COMPLETED ${marker}`]);
});

test("externalPlaybackPacing: two consecutive segments each notify once, in order, right after their own drain call", () => {
  const core = newExternalPacingTimingCore();
  const { connId, sent } = openExternalPacingLegForTiming(
    core,
    "sess-ext-two-segments",
  );
  const markerA = "22222222-2222-4333-8444-555555555555";
  const markerB = "33333333-2222-4333-8444-555555555555";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(2));
  requestPlaybackMarker(core, connId, markerA);
  core.drainExternalPlaybackFrame(connId);
  assert.deepEqual(
    completed,
    [markerA],
    "segment A's marker must fire on segment A's own drain call",
  );

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(3));
  requestPlaybackMarker(core, connId, markerB);
  core.drainExternalPlaybackFrame(connId);
  assert.deepEqual(completed, [markerA, markerB]);
  assert.deepEqual(sent, [
    `MEDIA_BUFFERING_COMPLETED ${markerA}`,
    `MEDIA_BUFFERING_COMPLETED ${markerB}`,
  ]);
});

/*
 * VOICE-LOOPBACK-PLAYBACK-MARKER-20261221 R3 retest: when STOP_MEDIA_BUFFERING
 * arrives under externalPlaybackPacing with nothing already queued ahead of
 * it, the ack must still wait for a future tick (mirroring dequeue_frame()
 * being driven off the channel's periodic timer, never a synchronous reply
 * within the same WS-message turn -- see handleWorkerMediaFrame()'s doc
 * comment, lines 373-378) rather than firing inline via #drainLeadingAcks().
 * Firing inline made it impossible for a FLUSH_MEDIA or close arriving in
 * that same turn (clock not yet advanced) to ever cancel it. These tests
 * drive the mocked clock explicitly and assert both sides: no cancellation
 * -> eventual delivery on the next tick, and FLUSH_MEDIA/close delivered
 * before that tick -> no delivery ever, even after ticking far past it.
 */
test("externalPlaybackPacing: a marker with nothing queued ahead waits for a future tick, never a synchronous reply, and needs no further drain call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newExternalPacingTimingCore();
  const { connId, sent } = openExternalPacingLegForTiming(
    core,
    "sess-ext-drain-before-stop",
  );
  const marker = "44444444-2222-4333-8444-555555555555";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(1));
  assert.equal(core.drainExternalPlaybackFrame(connId), true);
  assert.equal(completed.length, 0);

  assert.equal(
    requestPlaybackMarker(core, connId, marker),
    null,
    "must never be the synchronous return value",
  );
  assert.equal(
    completed.length,
    0,
    "must not fire inline within the same WS-message turn",
  );
  assert.deepEqual(sent, []);

  t.mock.timers.tick(20);
  assert.deepEqual(
    completed,
    [marker],
    "nothing is queued ahead of the marker, so it fires on the next tick without another drain call",
  );
  assert.deepEqual(sent, [`MEDIA_BUFFERING_COMPLETED ${marker}`]);
});

test("externalPlaybackPacing: STOP_MEDIA_BUFFERING with zero audio ever sent still fires on the next tick, without any drain call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newExternalPacingTimingCore();
  const { connId, sent } = openExternalPacingLegForTiming(
    core,
    "sess-ext-zero-audio",
  );
  const marker = "55555555-2222-4333-8444-555555555555";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  assert.equal(requestPlaybackMarker(core, connId, marker), null);
  assert.equal(
    completed.length,
    0,
    "must not fire inline within the same WS-message turn",
  );
  assert.deepEqual(sent, []);

  t.mock.timers.tick(20);
  assert.deepEqual(completed, [marker]);
  assert.deepEqual(sent, [`MEDIA_BUFFERING_COMPLETED ${marker}`]);
});

test("externalPlaybackPacing: FLUSH_MEDIA sent in the same turn as a no-audio-ahead STOP cancels the pending marker before its tick ever fires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newExternalPacingTimingCore();
  const { connId, sent } = openExternalPacingLegForTiming(
    core,
    "sess-ext-immediate-flush-after-drain",
  );
  const marker = "88888888-2222-4333-8444-555555555555";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(1));
  assert.equal(core.drainExternalPlaybackFrame(connId), true);
  assert.equal(completed.length, 0);

  requestPlaybackMarker(core, connId, marker);
  core.handleWorkerMediaFrame(connId, "FLUSH_MEDIA");
  assert.deepEqual(
    sent,
    [],
    "FLUSH_MEDIA in the same turn, clock not yet advanced, must cancel before any tick",
  );

  t.mock.timers.tick(20);
  assert.deepEqual(
    completed,
    [],
    "a flushed marker must never be delivered, even once its tick has passed",
  );
  assert.deepEqual(sent, []);
  assert.equal(core.getMediaAudioSummary(connId).buffering_markers_count, 0);
  assert.equal(core.getMediaAudioSummary(connId).flush_count, 1);
});

test("externalPlaybackPacing: FLUSH_MEDIA sent in the same turn as a zero-audio STOP cancels the pending marker before its tick ever fires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newExternalPacingTimingCore();
  const { connId, sent } = openExternalPacingLegForTiming(
    core,
    "sess-ext-immediate-flush-zero-audio",
  );
  const marker = "99999999-aaaa-4333-8444-555555555555";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  requestPlaybackMarker(core, connId, marker);
  core.handleWorkerMediaFrame(connId, "FLUSH_MEDIA");
  assert.deepEqual(sent, []);

  t.mock.timers.tick(20);
  assert.deepEqual(completed, []);
  assert.deepEqual(sent, []);
  assert.equal(core.getMediaAudioSummary(connId).buffering_markers_count, 0);
});

test("externalPlaybackPacing: closing the connection in the same turn as a no-audio-ahead STOP cancels the pending marker before its tick ever fires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const core = newExternalPacingTimingCore();
  const { connId, sent } = openExternalPacingLegForTiming(
    core,
    "sess-ext-immediate-close",
  );
  const marker = "bbbbbbbb-aaaa-4333-8444-555555555555";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  assert.equal(requestPlaybackMarker(core, connId, marker), null);
  core.closeMediaConnection(connId);
  assert.deepEqual(
    sent,
    [],
    "close() in the same turn, clock not yet advanced, must cancel before any tick",
  );

  // No pending timer should remain to fire, no matter how far the clock
  // advances, and no late reply may ever arrive after close.
  t.mock.timers.tick(60_000);
  assert.deepEqual(completed, [], "no reply may ever arrive after close");
  assert.deepEqual(sent, []);
});

test("externalPlaybackPacing: FLUSH_MEDIA discards unplayed audio and its pending marker; a later drain call never resurrects it", () => {
  const core = newExternalPacingTimingCore();
  const { connId, sent } = openExternalPacingLegForTiming(
    core,
    "sess-ext-mid-flush",
  );
  const marker = "66666666-2222-4333-8444-555555555555";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(10));
  requestPlaybackMarker(core, connId, marker);
  core.handleWorkerMediaFrame(connId, "FLUSH_MEDIA");

  assert.equal(core.drainExternalPlaybackFrame(connId), true);
  assert.equal(completed.length, 0, "a flushed marker must never be delivered");
  assert.deepEqual(sent, []);
  assert.equal(core.getMediaAudioSummary(connId).buffering_markers_count, 0);
  assert.equal(core.getMediaAudioSummary(connId).flush_count, 1);
});

test("externalPlaybackPacing: closing the connection stops any pending marker; neither a later STOP nor a later drain call delivers it", () => {
  const core = newExternalPacingTimingCore();
  const { connId, sent } = openExternalPacingLegForTiming(
    core,
    "sess-ext-disconnect",
  );
  const marker = "77777777-2222-4333-8444-555555555555";
  const completed = [];
  core.on("media_buffering_completed", (e) => completed.push(e.markerId));

  core.handleWorkerMediaFrame(connId, ulawFrameForSeconds(5));
  core.closeMediaConnection(connId);

  requestPlaybackMarker(core, connId, marker);
  assert.equal(
    core.drainExternalPlaybackFrame(connId),
    false,
    "a closed connection's drain hook must report it did nothing",
  );
  assert.equal(completed.length, 0, "no reply after the connection closed");
  assert.deepEqual(sent, []);
});

test("API observer proxy classifies endpoints, hashes IDs, enforces SHA match, and computes VA-R03/R05 boundary delays", () => {
  assert.equal(
    classifyVoiceApiEndpoint("POST", "/callcenter/voice/pbx/admissions").kind,
    "pbx_admission",
  );
  assert.equal(
    classifyVoiceApiEndpoint(
      "POST",
      "/callcenter/voice/sessions/s1/tool-executions",
    ).kind,
    "tool_execution",
  );

  const projected = projectToolExecutionObservation({
    requestBodyText: JSON.stringify({
      callId: "call-1",
      toolCall: { name: "get_booking", args: { phone: "0912345678" } },
    }),
    responseBodyText: JSON.stringify({
      outcome: "succeeded",
      receipt: { receiptId: "rcpt-123" },
    }),
    statusCode: 200,
    elapsedMs: 42,
    sessionId: "sess-1",
  });
  assert.equal(projected.tool_name, "get_booking");
  assert.equal(projected.has_receipt, true);
  assert.equal(JSON.stringify(projected).includes("0912345678"), false);
  assert.match(projected.call_id_sha256, /^[a-f0-9]{64}$/);

  assert.equal(
    computeBoundaryDelayMs(
      { mode: "va_r03_reverse_order" },
      { tool_name: "get_booking" },
    ) >= 400,
    true,
  );
  assert.equal(
    computeBoundaryDelayMs(
      { mode: "va_r03_reverse_order" },
      { tool_name: "search_service_knowledge" },
    ) >= 50,
    true,
  );

  const sha = "2ae74ce396874c9a9fb5306faddda313fc585a8c";
  assert.equal(
    evaluateUpstreamShaMatch({
      expectedCandidateSha: sha,
      observedHeaderSha: "0".repeat(40),
      requireExactMatch: true,
    }).ok,
    false,
  );
  assert.equal(
    validateGcpTarget({
      project_id: "nodal-alloy-503700-s3",
      region: "us-central1",
    }).ok,
    false,
  );
  assert.equal(
    validateGcpTarget({
      project_id: "drts-dev-devcc-20260825",
      region: "us-central1",
    }).ok,
    true,
  );
});

test("API observer proxy classifies a path the same with and without the /api prefix", () => {
  const session = "/callcenter/voice/sessions/s1";
  for (const [method, path, kind] of [
    ["POST", "/callcenter/voice/pbx/admissions", "pbx_admission"],
    ["POST", `${session}/tool-executions`, "tool_execution"],
    ["POST", `${session}/capabilities`, "capability_issue"],
    ["GET", session, "session_read"],
    [
      "POST",
      `${session}/confirmations/c1/readback-completed`,
      "confirmation_readback",
    ],
    ["GET", `${session}/dialogue-snapshot`, "dialogue_snapshot"],
    ["POST", `${session}/handoffs/h/pbx-dial-origin`, "handoff"],
    ["GET", "/health", "health"],
  ]) {
    const plain = classifyVoiceApiEndpoint(method, path);
    assert.equal(plain.kind, kind);
    assert.deepEqual(classifyVoiceApiEndpoint(method, `/api${path}`), plain);
    for (const other of [`/apix${path}`, `/api/api${path}`, `/v1${path}`]) {
      assert.equal(classifyVoiceApiEndpoint(method, other).kind, "other");
    }
  }
});

test("the observer counts only the controller's handoff POST routes", () => {
  const controller = readFileSync(
    resolve(
      REPO_ROOT,
      "apps/api/src/modules/voice-booking/voice-booking.controller.ts",
    ),
    "utf8",
  );
  const paths = Array.from(
    controller.matchAll(
      /@Post\(\s*"sessions\/:sessionId\/([^"]*handoff[^"]*)"\s*\)/g,
    ),
    ([, path]) => path.replace(":handoffId", "h"),
  );
  assert.equal(new Set(paths).size, 15);
  assert.equal(
    paths.filter((path) => path.startsWith("pbx-handoff-")).length,
    3,
  );
  assert.equal(
    paths.filter((path) => path.endsWith("/return-to-ai")).length,
    1,
  );
  for (const prefix of ["", "/api"]) {
    const session = `${prefix}/callcenter/voice/sessions/s%201`;
    const other = { kind: "other", session_id: null };
    for (const path of paths) {
      const endpoint = `${session}/${path}`;
      assert.deepEqual(
        classifyVoiceApiEndpoint("POST", endpoint),
        {
          kind: "handoff",
          session_id: "s 1",
        },
        path,
      );
      for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD"]) {
        assert.deepEqual(
          classifyVoiceApiEndpoint(method, endpoint),
          other,
          path,
        );
      }
      assert.deepEqual(
        classifyVoiceApiEndpoint("POST", endpoint.replace("s%201", "")),
        other,
        path,
      );
      for (const extra of ["/", "/extra", "-extra"]) {
        assert.deepEqual(
          classifyVoiceApiEndpoint("POST", endpoint + extra),
          other,
          path,
        );
      }
    }
    for (const invalid of [
      `${session}/handoffs`,
      `${session}/handoffs-any`,
      `${session}/handoffs/h`,
      `${session}/handoffs//pbx-drop`,
      `${session}/handoffs//return-to-ai`,
      `${session}/handoffs/h/pbx-unknown`,
      `${session}/handoffs/h/pbx-handoff-reservation`,
      `${session}/pbx-drop`,
      `${session}/pbx-handoff`,
      `${session}/pbx-handoff-future`,
      `${session}/return-to-ai`,
    ]) {
      assert.deepEqual(
        classifyVoiceApiEndpoint("POST", invalid),
        other,
        invalid,
      );
    }
  }
});

test("the observer projects registered tool names without caller arguments", () => {
  const { handler_matrix: tools } = inspectCandidateSource(REPO_ROOT).va_a02;
  assert.equal(new Set(tools.map(({ tool_name }) => tool_name)).size, 20);
  assert.ok(tools.some(({ tool_name }) => tool_name === "contact_driver"));
  for (const tool of [
    ...tools.map(({ tool_name }) => tool_name),
    "contact_driver_extra",
  ]) {
    const requestBodyText = JSON.stringify({
      toolCall: {
        name: tool,
        args: { booking_ref: "synthetic-booking", reason: "private-reason" },
      },
    });
    assert.deepEqual(projectToolExecutionRequest({ requestBodyText }), {
      kind: "tool_execution",
      tool_name: tool === "contact_driver_extra" ? "unknown" : tool,
    });
  }
});

test("API observer proxy records a refused admission's error code and nothing else of the answer", async () => {
  const sha = "a".repeat(40);
  const phone = "0912345678";
  const token = "synthetic-call-authority-token";
  const callId = "synthetic-provider-call";
  async function admit(status, bodyText) {
    const observed = [];
    const core = createApiObserverCore({
      upstreamBaseUrl: "https://upstream.example.invalid",
      expectedCandidateSha: sha,
      onObservation: (row) => observed.push(row),
      fetchImpl: async () =>
        new Response(bodyText, {
          status,
          headers: { "x-drts-candidate-sha": sha },
        }),
    });
    const response = await core.handleRequest({
      method: "POST",
      url: "/api/callcenter/voice/pbx/admissions",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ providerCallId: callId, dnis: phone }),
    });
    // The worker gets the API's own bytes, whatever was observed of them.
    assert.equal(response.statusCode, status);
    assert.deepEqual(response.body, Buffer.from(bodyText));
    assert.equal(observed.length, 1);
    const { elapsed_ms, provider_call_sha256, ...rest } = observed[0];
    assert.equal(typeof elapsed_ms, "number");
    assert.match(provider_call_sha256, /^[a-f0-9]{64}$/);
    return rest;
  }
  const refusedWith = (code) =>
    JSON.stringify(
      { error: { code, message: `拒絕 ${phone}`, details: { token, callId } } },
      null,
      2,
    );

  for (const [status, code] of [
    [403, "VOICE_PBX_INVALID_ACTOR"],
    [403, "VOICE_LINE_NOT_BOUND"],
    [403, "VOICE_SCOPE_DENIED"],
    [409, "VOICE_PBX_IDEMPOTENCY_KEY_MISMATCH"],
    [409, "VOICE_PBX_ROUTE_PROFILE_NOT_PUBLISHED"],
  ]) {
    assert.deepEqual(await admit(status, refusedWith(code)), {
      kind: "pbx_admission",
      status_code: status,
      error_code: code,
    });
  }

  for (const unsafe of [
    phone,
    `+886${phone.slice(1)}`,
    token,
    `VOICE_LINE_NOT_BOUND ${phone}`,
    "voice_line_not_bound",
    "A".repeat(65),
    "A",
    "",
    403,
    null,
    ["VOICE_LINE_NOT_BOUND"],
    undefined,
  ]) {
    assert.deepEqual(await admit(403, refusedWith(unsafe)), {
      kind: "pbx_admission",
      status_code: 403,
    });
  }
  for (const body of [
    "",
    "not json",
    "null",
    JSON.stringify({ error: "VOICE_LINE_NOT_BOUND" }),
    JSON.stringify({ error: null, message: "VOICE_LINE_NOT_BOUND" }),
  ]) {
    assert.deepEqual(await admit(403, body), {
      kind: "pbx_admission",
      status_code: 403,
    });
  }

  // An admitted call has no error to report.
  assert.deepEqual(
    Object.keys(
      await admit(
        201,
        JSON.stringify({
          data: { session_id: "synthetic-session" },
          error: { code: "VOICE_SCOPE_DENIED" },
        }),
      ),
    ),
    ["kind", "status_code", "admitted_session_sha256"],
  );
});

test("synthetic audio codec round-trips PCM16/u-law, detects silence vs tone, and enforces 20s cap", () => {
  const silence = new Uint8Array(160).fill(0xff);
  assert.ok(computeUlawRms(silence) < 0.005);

  const pcm = Buffer.alloc(320);
  for (let i = 0; i < 160; i += 1) {
    pcm.writeInt16LE(Math.round(Math.sin(i * 0.4) * 12000), i * 2);
  }
  const ulaw = pcm16LeToUlaw(pcm);
  assert.ok(computeUlawRms(ulaw) > 0.1);
  assert.ok(
    Math.abs(ulawSampleToLinear16(linear16SampleToUlaw(4000)) - 4000) < 300,
  );

  // 25 seconds of audio must be capped at 20s (1000 frames of 20ms).
  const oversized = new Uint8Array(8000 * 25).fill(0xff);
  assert.equal(packetizeUlaw20ms(oversized).length, 1000);
  assert.equal(getUtteranceProvenance("VA-A04").synthetic, true);
});

test("static inspector verifies actual repo candidate 20-tool catalog, VA-A01 sole entry, and VA-A05 A/B/C/D/E matrix", () => {
  const report = inspectCandidateSource(REPO_ROOT);
  assert.equal(report.va_a01.ok, true);
  assert.equal(report.va_a01.static_only_not_d2_pass, true);
  assert.equal(report.va_a01.legacy_business_router_detected, false);

  assert.equal(report.va_a02.ok, true);
  assert.equal(report.va_a02.tool_count, 20);
  assert.match(report.va_a02.tool_registry_sha256, /^[a-f0-9]{64}$/);
  assert.equal(report.va_a02.gemini_uses_shared_catalog, true);
  assert.equal(report.va_a02.openai_uses_shared_catalog, true);

  assert.equal(report.va_a05.ok, true);
  assert.equal(report.va_a05.memory_fallback_detected, false);
  assert.equal(report.va_a05.inventory_matrix.length, 5);
  assert.ok(report.migrations.candidate_migration_count > 0);
});

test("scenario evaluator enforces VA-R01 Gemini not_run, VA-R06 honest fail without runtime reconnect, and static-only non-pass", () => {
  const staticInspection = inspectCandidateSource(REPO_ROOT);

  const evaluated = evaluateAllCases({
    selectedCases: [...D2_CASE_IDS],
    dryRun: false,
    provider: "gemini_live",
    events: [
      // VA-R06: disconnect observed, runtime did NOT reconnect -> must FAIL, never fake pass.
      {
        case_id: "VA-R06",
        event_type: "provider_disconnected",
        elapsed_ms: 500,
      },
      // VA-A02: no provider_setup_acknowledged -> must stay not_run despite static OK.
    ],
    apiObservations: [],
    mediaAudioSummaries: {},
    staticInspection,
    negativeConfigCheck: { ok: true, ready_status_code: 503 },
  });

  assert.equal(evaluated["VA-R01"].status, "not_run");
  assert.equal(
    evaluated["VA-R01"].reason,
    "provider_protocol_has_no_arguments_delta",
  );
  assert.equal(evaluated["VA-R06"].status, "fail");
  assert.equal(
    evaluated["VA-R06"].reason,
    "runtime_did_not_reconnect_after_provider_disconnect",
  );
  assert.equal(evaluated["VA-A01"].status, "not_run");
  assert.equal(evaluated["VA-A02"].status, "not_run");
  assert.equal(evaluated["VA-A04"].status, "not_run");
  assert.equal(evaluated["VA-A05"].status, "not_run");
});

import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { upgradeLoopbackWebSocket } from "./loopback-ws.mjs";
import { computeUlawRms } from "./synthetic-audio.mjs";

const ASTERISK_ENTITY_ID = "02:42:ac:11:00:d2";
const ASTERISK_NODE_NAME = "drts-pbx-d200000001";
const STOP_MEDIA_BUFFERING_RE =
  /^STOP_MEDIA_BUFFERING ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;

/**
 * Pure protocol state machine emulating Asterisk 22.6.0 ARI REST + Events WS +
 * chan_websocket ExternalMedia leg on Cloud Run Job loopback.
 *
 * Boundary guarantee: replaces ONLY the telephony/audio leg. It NEVER signs
 * admission tokens, NEVER mints line capabilities, NEVER fabricates recording
 * consent, and NEVER injects tool calls or authoritative receipts.
 */
export class AriLoopbackProtocolCore extends EventEmitter {
  constructor({
    ariUsername,
    ariPassword,
    stasisAppName,
    carrierEndpointName,
    negotiatedFormat = "ulaw",
    ptimeMs = 20,
    optimalFrameSize = 160,
    externalPlaybackPacing = false,
  }) {
    super();
    this.ariUsername = ariUsername;
    this.ariPassword = ariPassword;
    this.stasisAppName = stasisAppName;
    this.carrierEndpointName = carrierEndpointName;
    this.negotiatedFormat = negotiatedFormat;
    this.ptimeMs = ptimeMs;
    this.optimalFrameSize = optimalFrameSize;
    // When true, this core never auto-schedules its own playback-queue
    // drain timer; a harness that owns its own real outbound pacing (see
    // `drainExternalPlaybackFrame()` below) must advance the queue itself.
    this.externalPlaybackPacing = externalPlaybackPacing;
    this.startedAt = new Date().toISOString();

    this.channelSeq = 0;
    this.channels = new Map();
    this.bridges = new Map();
    this.externalMediaByConnId = new Map();
    this.eventListeners = new Set();
    this.mediaSockets = new Map();
    this.observations = [];
  }

  checkBasicAuth(authHeader) {
    const expected = `Basic ${Buffer.from(
      `${this.ariUsername}:${this.ariPassword}`,
      "utf8",
    ).toString("base64")}`;
    return authHeader === expected;
  }

  checkWsApiKey(urlObj) {
    return (
      urlObj.searchParams.get("app") === this.stasisAppName &&
      urlObj.searchParams.get("api_key") ===
        `${this.ariUsername}:${this.ariPassword}`
    );
  }

  #record(kind, fields = {}) {
    const entry = { kind, at_ms: Date.now(), ...fields };
    this.observations.push(entry);
    this.emit("observation", entry);
  }

  emitAriEvent(event) {
    const payload = JSON.stringify(event);
    for (const send of this.eventListeners) {
      send(payload);
    }
  }

  /**
   * Simulates an inbound carrier call entering Stasis on the configured trunk
   * with an isolated synthetic DNIS. Worker's formal StasisCallController will
   * then call the real apps/api admission webhook.
   */
  triggerSyntheticInboundCall({
    dnis,
    ani = "synthetic-caller",
    fixtureChannelId,
  }) {
    this.channelSeq += 1;
    const channelId =
      fixtureChannelId ??
      `d2-carrier-${this.channelSeq}-${randomUUID().slice(0, 8)}`;
    if (this.channels.has(channelId))
      throw new Error("duplicate_fixture_channel");
    const channelName = `PJSIP/${this.carrierEndpointName}-${String(
      this.channelSeq,
    ).padStart(8, "0")}`;
    const createdAt = new Date().toISOString();
    const channel = {
      id: channelId,
      name: channelName,
      state: "Ring",
      creationtime: createdAt,
      answered: false,
      vars: {},
    };
    this.channels.set(channelId, channel);
    this.#record("carrier_stasis_start", { channel_id: channelId });
    this.emitAriEvent({
      type: "StasisStart",
      application: this.stasisAppName,
      asterisk_id: ASTERISK_ENTITY_ID,
      timestamp: createdAt,
      args: [dnis, ani],
      channel: {
        id: channel.id,
        name: channel.name,
        state: channel.state,
        creationtime: channel.creationtime,
      },
    });
    return { channelId, channelName };
  }

  hangupSyntheticCall(channelId) {
    const channel = this.channels.get(channelId);
    if (!channel) return;
    const endedAt = new Date().toISOString();
    this.channels.delete(channelId);
    this.#record("carrier_stasis_end", { channel_id: channelId });
    this.emitAriEvent({
      type: "StasisEnd",
      application: this.stasisAppName,
      asterisk_id: ASTERISK_ENTITY_ID,
      timestamp: endedAt,
      channel: {
        id: channel.id,
        name: channel.name,
        state: "Down",
        creationtime: channel.creationtime,
      },
    });
  }

  /**
   * Handles one ARI HTTP REST request synchronously/purely and returns
   * { status, body } for either HTTP transport or in-memory unit tests.
   */
  handleAriHttpRequest({ method, path, query = {}, authHeader }) {
    if (!this.checkBasicAuth(authHeader)) {
      return { status: 401, body: { message: "ari_unauthorized" } };
    }

    if (method === "GET" && path === "/ari/asterisk/info") {
      return {
        status: 200,
        body: {
          system: { entity_id: ASTERISK_ENTITY_ID },
          status: { startup_time: this.startedAt },
          config: { name: ASTERISK_NODE_NAME },
        },
      };
    }

    if (method === "POST" && path === "/ari/bridges") {
      const bridgeId = query.bridgeId || `bridge-${randomUUID()}`;
      const requestedType = query.type || "mixing";
      const bridge = {
        id: bridgeId,
        technology: "softmix",
        bridge_type: "mixing",
        requested_type: requestedType,
        channels: [],
      };
      this.bridges.set(bridgeId, bridge);
      this.#record("ari_bridge_created", { bridge_id: bridgeId });
      return { status: 200, body: bridge };
    }

    const bridgeGet = /^\/ari\/bridges\/([^/]+)$/.exec(path);
    if (method === "GET" && bridgeGet) {
      const bridgeId = decodeURIComponent(bridgeGet[1]);
      const bridge = this.bridges.get(bridgeId);
      if (!bridge)
        return { status: 404, body: { message: "bridge_not_found" } };
      return { status: 200, body: bridge };
    }
    if (method === "DELETE" && bridgeGet) {
      const bridgeId = decodeURIComponent(bridgeGet[1]);
      this.bridges.delete(bridgeId);
      this.#record("ari_bridge_destroyed", { bridge_id: bridgeId });
      return { status: 204, body: undefined };
    }

    const bridgeAdd = /^\/ari\/bridges\/([^/]+)\/addChannel$/.exec(path);
    if (method === "POST" && bridgeAdd) {
      const bridgeId = decodeURIComponent(bridgeAdd[1]);
      const bridge = this.bridges.get(bridgeId);
      if (!bridge)
        return { status: 404, body: { message: "bridge_not_found" } };
      const ch = query.channel;
      if (ch && !bridge.channels.includes(ch)) bridge.channels.push(ch);
      this.#record("ari_bridge_add_channel", { bridge_id: bridgeId });
      return { status: 204, body: undefined };
    }

    const bridgeRemove = /^\/ari\/bridges\/([^/]+)\/removeChannel$/.exec(path);
    if (method === "POST" && bridgeRemove) {
      const bridgeId = decodeURIComponent(bridgeRemove[1]);
      const bridge = this.bridges.get(bridgeId);
      if (!bridge)
        return { status: 404, body: { message: "bridge_not_found" } };
      bridge.channels = bridge.channels.filter((c) => c !== query.channel);
      return { status: 204, body: undefined };
    }

    if (method === "POST" && path === "/ari/channels/externalMedia") {
      this.channelSeq += 1;
      const emChannelId =
        query.channelId ||
        `d2-em-${this.channelSeq}-${randomUUID().slice(0, 8)}`;
      const connectionId = `d2-conn-${randomUUID()}`;
      const emChannelName = `WebSocket/${connectionId}-${this.channelSeq}`;
      const sessionId = query.data || "";
      const format = query.format || this.negotiatedFormat;
      const createdAt = new Date().toISOString();
      const emRecord = {
        id: emChannelId,
        name: emChannelName,
        state: "Up",
        creationtime: createdAt,
        connectionId,
        sessionId,
        format,
        outboundBytes: 0,
        outboundFrames: 0,
        outboundNonSilentFrames: 0,
        outboundHash: createHash("sha256"),
        flushCount: 0,
        bufferingCompletedMarkers: [],
        // FIFO of pending playback-completion bookkeeping, mirroring
        // Asterisk 22.6.0 chan_websocket's single `frame_queue`: audio
        // entries (`{ kind: "audio", durationMs }`, one per worker binary
        // message) and control-ack entries (`{ kind: "ack", markerId,
        // text }`, one per STOP_MEDIA_BUFFERING) share one ordered list, so
        // a completion ack can never be delivered ahead of audio that was
        // enqueued before it. See `#advanceQueueOnce()` below.
        playbackQueue: [],
        drainTimer: null,
        closed: false,
      };
      this.channels.set(emChannelId, emRecord);
      this.externalMediaByConnId.set(connectionId, emRecord);
      this.#record("ari_external_media_created", {
        connection_id: connectionId,
        format,
      });

      // Emit matching ExternalMedia StasisStart carrying the sessionId correlator.
      queueMicrotask(() => {
        this.emitAriEvent({
          type: "StasisStart",
          application: this.stasisAppName,
          asterisk_id: ASTERISK_ENTITY_ID,
          timestamp: createdAt,
          args: [sessionId],
          channel: {
            id: emChannelId,
            name: emChannelName,
            state: "Up",
            creationtime: createdAt,
          },
        });
      });

      return {
        status: 200,
        body: {
          id: emChannelId,
          name: emChannelName,
          state: "Up",
          creationtime: createdAt,
          channelvars: {
            MEDIA_WEBSOCKET_CONNECTION_ID: connectionId,
          },
        },
      };
    }

    const answerMatch = /^\/ari\/channels\/([^/]+)\/answer$/.exec(path);
    if (method === "POST" && answerMatch) {
      const channelId = decodeURIComponent(answerMatch[1]);
      const ch = this.channels.get(channelId);
      if (!ch) return { status: 404, body: { message: "channel_not_found" } };
      ch.answered = true;
      ch.state = "Up";
      this.#record("ari_channel_answered", { channel_id: channelId });
      return { status: 204, body: undefined };
    }

    const varMatch = /^\/ari\/channels\/([^/]+)\/variable$/.exec(path);
    if (varMatch) {
      const channelId = decodeURIComponent(varMatch[1]);
      const ch = this.channels.get(channelId);
      if (!ch) return { status: 404, body: { message: "channel_not_found" } };
      if (method === "POST" && query.variable) {
        ch.vars[query.variable] = query.value ?? "";
        return { status: 204, body: undefined };
      }
      if (method === "GET" && query.variable) {
        return { status: 200, body: { value: ch.vars[query.variable] ?? "" } };
      }
    }

    const chanMatch = /^\/ari\/channels\/([^/]+)$/.exec(path);
    if (chanMatch) {
      const channelId = decodeURIComponent(chanMatch[1]);
      const ch = this.channels.get(channelId);
      if (method === "GET") {
        if (!ch) return { status: 404, body: { message: "channel_not_found" } };
        return {
          status: 200,
          body: {
            id: ch.id,
            name: ch.name,
            state: ch.state,
            creationtime: ch.creationtime,
          },
        };
      }
      if (method === "DELETE") {
        this.channels.delete(channelId);
        this.#record("ari_channel_hungup", { channel_id: channelId });
        return { status: 204, body: undefined };
      }
    }

    return { status: 404, body: { message: "ari_route_not_found" } };
  }

  /**
   * Builds the exact Asterisk 22.6.0 chan_websocket MEDIA_START greeting for a
   * confirmed ExternalMedia connection.
   */
  buildMediaStartGreeting(connectionId) {
    const rec = this.externalMediaByConnId.get(connectionId);
    if (!rec) return null;
    return `MEDIA_START connection_id:${connectionId} channel:${rec.name} format:${rec.format} optimal_frame_size:${this.optimalFrameSize} ptime:${this.ptimeMs}`;
  }

  /**
   * Processes one text or binary frame sent by the worker over ExternalMedia WS.
   *
   * Playback-completion timing is pinned to Asterisk 22.6.0 `chan_websocket`
   * (`channels/chan_websocket.c` at tag `22.6.0`) and
   * https://docs.asterisk.org/Configuration/Channel-Drivers/WebSocket/ :
   *
   * - `STOP_MEDIA_BUFFERING <id>` does NOT reply immediately. Asterisk's
   *   `process_text_message()` only appends a `MEDIA_BUFFERING_COMPLETED`
   *   control frame to the TAIL of the single `frame_queue` FIFO that also
   *   holds every previously-queued audio frame (`queue_option_frame()`);
   *   the reply is written only once that control frame reaches the HEAD of
   *   the queue in `dequeue_frame()`, i.e. after all audio enqueued ahead of
   *   it has already been handed to the core. The docs describe the same
   *   trigger: "sent when bulk media has finished being framed, timed and
   *   sent to the Asterisk core" -- hand-off to the core, not confirmed
   *   caller-audible playback (not confirmed in docs/pinned source for the
   *   stronger claim).
   * - `dequeue_frame()` drains every leading control frame "for free" (a
   *   control frame "MUST not use up a media timeslot") and then returns at
   *   MOST one audio frame per call; that call is itself only driven by the
   *   channel's periodic timer (`set_channel_timer()`, rate derived from
   *   ptime), so even a marker with nothing queued ahead of it still waits
   *   for the next tick, never for a synchronous reply.
   * - `FLUSH_MEDIA` clears the ENTIRE `frame_queue` under lock, discarding
   *   every still-queued audio frame AND any control/ack frame queued
   *   before it (a pending `MEDIA_BUFFERING_COMPLETED` ack is dropped, never
   *   sent -- docs: "No MEDIA_BUFFERING_COMPLETED notification will be sent
   *   in this case").
   * - On channel/socket teardown, no further writes are attempted and
   *   nothing queued is flushed out; the queue is simply freed.
   *
   * This simulation reproduces that FIFO/gating contract at message
   * granularity (one `playbackQueue` entry per worker WS message, not per
   * 20ms sub-frame): cumulative queued-audio duration is additive either
   * way, so marker delay is unaffected by that granularity choice. Two
   * simplifications are intentionally NOT claimed as pinned-source fact:
   * the real channel timer free-runs continuously with a phase independent
   * of any given enqueue instant (we instead lazily arm a timer only while
   * work is pending, waiting one `ptimeMs` tick before the first drain
   * attempt); and `PAUSE_MEDIA`/`CONTINUE_MEDIA` are out of this module's
   * scope and are not modeled.
   *
   * Returns any text reply frame to send back SYNCHRONOUSLY (reserved for
   * frame kinds that have no queued-playback dependency); `null` otherwise
   * -- `MEDIA_BUFFERING_COMPLETED` is instead delivered asynchronously via
   * `this.mediaSockets` / the `"media_buffering_completed"` event once it
   * reaches the head of `playbackQueue` (see `#advanceQueueOnce()`).
   */
  handleWorkerMediaFrame(connectionId, frame) {
    const rec = this.externalMediaByConnId.get(connectionId);
    if (!rec) return null;

    if (typeof frame === "string") {
      const trimmed = frame.trim();
      if (trimmed === "FLUSH_MEDIA") {
        rec.flushCount += 1;
        if (rec.drainTimer) {
          clearTimeout(rec.drainTimer);
          rec.drainTimer = null;
        }
        // Discards queued audio AND any not-yet-delivered ack, matching
        // chan_websocket's full frame_queue wipe (see doc comment above).
        rec.playbackQueue = [];
        this.#record("external_media_flush", {
          connection_id: connectionId,
          flush_count: rec.flushCount,
        });
        return null;
      }
      const stopMatch = STOP_MEDIA_BUFFERING_RE.exec(trimmed);
      if (stopMatch) {
        const markerId = stopMatch[1];
        rec.playbackQueue.push({
          kind: "ack",
          markerId,
          text: `MEDIA_BUFFERING_COMPLETED ${markerId}`,
        });
        this.#record("external_media_buffering_requested", {
          connection_id: connectionId,
        });
        if (this.externalPlaybackPacing) {
          // Control frames are drained "for free" (no timeslot) per the
          // pinned semantics above; an external-pacing harness only
          // supplies real timing for AUDIO hand-off
          // (`drainExternalPlaybackFrame()`), so a marker that already has
          // nothing queued ahead of it must fire now instead of waiting
          // for a future drain call the harness has no reason to make.
          if (!rec.closed) this.#drainLeadingAcks(rec, connectionId);
        } else {
          this.#maybeStartDrain(rec, connectionId);
        }
        return null;
      }
      if (trimmed === "HANGUP") {
        this.#record("external_media_hangup", { connection_id: connectionId });
        return null;
      }
      return null;
    }

    // Binary outbound audio frame from worker/provider -> synthetic caller leg.
    // Byte-level accounting stays synchronous (other harnesses, e.g.
    // tests/d2/voice-customer-service/live-observation-wiring.test.mjs,
    // read getMediaAudioSummary()/"outbound_audio" immediately after this
    // call); only the playback-completion marker's reply timing is gated.
    const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
    rec.outboundBytes += bytes.byteLength;
    rec.outboundFrames += 1;
    rec.outboundHash.update(bytes);
    const rms = computeUlawRms(bytes);
    if (rms >= 0.01) {
      rec.outboundNonSilentFrames += 1;
    }
    this.emit("outbound_audio", {
      connectionId,
      sessionId: rec.sessionId,
      bytes: bytes.byteLength,
      rms,
    });

    // bytesPerMs follows the same optimal_frame_size/ptime contract this
    // core already advertises in buildMediaStartGreeting() (160 bytes /
    // 20ms ulaw => 8 bytes/ms == 8000 bytes/sec @ 8kHz 8-bit).
    const bytesPerMs = this.optimalFrameSize / this.ptimeMs;
    rec.playbackQueue.push({
      kind: "audio",
      durationMs: bytes.byteLength / bytesPerMs,
    });
    this.#maybeStartDrain(rec, connectionId);
    return null;
  }

  /**
   * Drains every leading `"ack"` entry (free, no timeslot) and then pops at
   * most one `"audio"` entry, mirroring dequeue_frame()'s per-tick contract.
   * Returns the popped audio entry (for the caller to time the next tick),
   * or `null` if the queue is now empty.
   */
  #advanceQueueOnce(rec, connectionId) {
    this.#drainLeadingAcks(rec, connectionId);
    if (rec.playbackQueue.length === 0) return null;
    return rec.playbackQueue.shift();
  }

  /**
   * Shifts off every contiguous `"ack"` entry currently at the HEAD of the
   * queue, delivering each one. Control frames never consume a timeslot
   * (see the pinned-semantics doc comment on `handleWorkerMediaFrame()`),
   * so this is safe to call eagerly from multiple call sites -- it is a
   * no-op whenever the head is an `"audio"` entry or the queue is empty.
   */
  #drainLeadingAcks(rec, connectionId) {
    while (rec.playbackQueue.length > 0 && rec.playbackQueue[0].kind === "ack") {
      const entry = rec.playbackQueue.shift();
      this.#deliverBufferingCompleted(connectionId, rec, entry);
    }
  }

  #deliverBufferingCompleted(connectionId, rec, entry) {
    rec.bufferingCompletedMarkers.push(entry.markerId);
    this.#record("external_media_buffering_completed", {
      connection_id: connectionId,
    });
    const ws = this.mediaSockets.get(connectionId);
    if (ws && !ws.closed) ws.sendText(entry.text);
    this.emit("media_buffering_completed", {
      connectionId,
      markerId: entry.markerId,
    });
  }

  /**
   * Arms the next internal drain tick if nothing is scheduled yet. No-op
   * when `externalPlaybackPacing` is set -- a harness that owns its own
   * real outbound pacing must drive the queue itself via
   * `drainExternalPlaybackFrame()`.
   */
  #maybeStartDrain(rec, connectionId) {
    if (this.externalPlaybackPacing) return;
    if (rec.drainTimer || rec.closed) return;
    rec.drainTimer = setTimeout(
      () => this.#drainNextInternal(rec, connectionId),
      this.ptimeMs,
    );
  }

  #drainNextInternal(rec, connectionId) {
    rec.drainTimer = null;
    if (rec.closed) return;
    const audioEntry = this.#advanceQueueOnce(rec, connectionId);
    if (!audioEntry) return;
    rec.drainTimer = setTimeout(
      () => this.#drainNextInternal(rec, connectionId),
      audioEntry.durationMs,
    );
  }

  /**
   * Pluggable hook for a harness that holds its OWN real outbound playback
   * pacing instead of this core's ptime-based estimate. Only active when
   * the core was constructed with `externalPlaybackPacing: true`;
   * otherwise a no-op (the internal timer already owns the queue).
   *
   * Call once per worker media message you have actually finished sending
   * onward (not once per RTP sub-packet) to advance the same FIFO this
   * core uses internally, so STOP_MEDIA_BUFFERING's ack stays gated on the
   * harness's own real pacing rather than drifting against it.
   *
   * Harness inventory for this task (VOICE-LOOPBACK-PLAYBACK-MARKER-20261221):
   * every in-tree importer of this file was checked for its own playback
   * queue/pacing (`grep -rl "ari-loopback-leg" --include=*.mjs`):
   * tools/voice-d2-live-provider/job-runner.mjs (production entry, only
   * calls startAriLoopbackServer -- unaffected); this file's own test
   * (tests/d2/voice-customer-service/loopback-and-scenarios.test.mjs);
   * tests/d2/voice-customer-service/live-observation-wiring.test.mjs (reads
   * audio-accounting synchronously, never sends STOP_MEDIA_BUFFERING --
   * unaffected, see handleWorkerMediaFrame()'s doc comment); and
   * tests/e2e/voice-audio/sip-to-llm-sim/pbx-sip-ari-bridge.mjs, which
   * forwards RTP packets synchronously with NO pacing of its own today
   * (see its `handleWorkerMediaFrame` override around the
   * `encodeRtpPacket`/`rtpSock.send` loop) -- it does not currently hold a
   * playback queue either.
   *
   * `tests/e2e/voice-audio/provider/full-booking` -- named by this task's
   * acceptance criteria as the harness that might hold its own playback
   * queue -- does not exist in this worktree/dev (`git ls-tree -r
   * origin/dev` has no such path). Per
   * docs/03-runbooks/project-supervisor-continuation-20261220.md's C04
   * entry, that harness is introduced by PR #4054, which is still only on
   * the separate `codex/voice-e2e-live-provider-001-dev-4` branch awaiting
   * absorption into dev; PR #4070 and PR #4080 are two already-merged-to-
   * dev follow-up fixes for that same not-yet-absorbed branch (confirmed
   * via `git merge-base --is-ancestor <sha> origin/dev`), neither of which
   * adds the full-booking harness itself. Its actual queue-ownership shape
   * could therefore not be inspected from here (not confirmed; out of this
   * task's write_scopes to fetch or modify).
   * DEV-4 touch point, if/when that harness (or pbx-sip-ari-bridge.mjs)
   * adds real inter-packet RTP pacing: construct this core via
   * `startAriLoopbackServer({ externalPlaybackPacing: true, ... })` and
   * call `ariServer.core.drainExternalPlaybackFrame(connectionId)` once it
   * has finished pacing each worker media message's RTP packets, instead
   * of relying on this file's internal ptimeMs/optimalFrameSize estimate.
   */
  drainExternalPlaybackFrame(connectionId) {
    if (!this.externalPlaybackPacing) return false;
    const rec = this.externalMediaByConnId.get(connectionId);
    if (!rec || rec.closed) return false;
    this.#advanceQueueOnce(rec, connectionId);
    // The audio frame this call confirms as played is now gone from the
    // head; any marker that was queued directly behind it (nothing left
    // ahead of it) is free and must fire now, not on some later call this
    // harness has no reason to make (it only calls back in per real
    // audio-message hand-off, never once per queued marker).
    this.#drainLeadingAcks(rec, connectionId);
    return true;
  }

  /**
   * Tears down one ExternalMedia connection's playback-queue state: no
   * further MEDIA_BUFFERING_COMPLETED is ever delivered and no timer is
   * left pending, matching chan_websocket's teardown (no writes attempted
   * on a closed channel/socket; the queue is simply freed).
   */
  closeMediaConnection(connectionId) {
    const rec = this.externalMediaByConnId.get(connectionId);
    if (!rec) return;
    rec.closed = true;
    if (rec.drainTimer) {
      clearTimeout(rec.drainTimer);
      rec.drainTimer = null;
    }
    rec.playbackQueue = [];
  }

  getMediaAudioSummary(connectionId) {
    const rec = this.externalMediaByConnId.get(connectionId);
    if (!rec) return null;
    return {
      connection_id: connectionId,
      format: rec.format,
      outbound_bytes: rec.outboundBytes,
      outbound_frames: rec.outboundFrames,
      outbound_non_silent_frames: rec.outboundNonSilentFrames,
      outbound_audible: rec.outboundNonSilentFrames > 0,
      outbound_sha256: rec.outboundHash.copy().digest("hex"),
      flush_count: rec.flushCount,
      buffering_markers_count: rec.bufferingCompletedMarkers.length,
    };
  }
}

/**
 * Starts the loopback-only (127.0.0.1) ARI HTTP + WS server inside the Cloud Run Job.
 * Must NEVER be started on the local developer VM per AGENTS.md.
 */
export async function startAriLoopbackServer(config) {
  const core = new AriLoopbackProtocolCore(config);

  const server = createServer((req, res) => {
    const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    const query = Object.fromEntries(urlObj.searchParams.entries());
    const result = core.handleAriHttpRequest({
      method: req.method ?? "GET",
      path: urlObj.pathname,
      query,
      authHeader: req.headers.authorization,
    });
    res.statusCode = result.status;
    if (result.body !== undefined) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result.body));
    } else {
      res.end();
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    if (urlObj.pathname === "/ari/events") {
      if (!core.checkWsApiKey(urlObj)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      const ws = upgradeLoopbackWebSocket(req, socket, head);
      if (!ws) return;
      const sender = (payload) => ws.sendText(payload);
      core.eventListeners.add(sender);
      core.emit("ari_ws_connected");
      ws.on("close", () => core.eventListeners.delete(sender));
      return;
    }

    const mediaMatch = /^\/media\/([^/]+)$/.exec(urlObj.pathname);
    if (mediaMatch) {
      const connectionId = decodeURIComponent(mediaMatch[1]);
      const greeting = core.buildMediaStartGreeting(connectionId);
      if (!greeting) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      const ws = upgradeLoopbackWebSocket(req, socket, head);
      if (!ws) return;
      core.mediaSockets.set(connectionId, ws);
      ws.sendText(greeting);
      core.emit("media_ws_connected", {
        connectionId,
        sessionId: core.externalMediaByConnId.get(connectionId).sessionId,
      });
      ws.on("message", (frame) => {
        const reply = core.handleWorkerMediaFrame(connectionId, frame);
        if (reply) ws.sendText(reply);
      });
      ws.on("close", () => {
        core.mediaSockets.delete(connectionId);
        core.closeMediaConnection(connectionId);
      });
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    core,
    port,
    httpBaseUrl: `http://127.0.0.1:${port}`,
    wsBaseUrl: `ws://127.0.0.1:${port}`,
    async sendSyntheticAudioFrames(connectionId, frames, intervalMs = 20) {
      const ws = core.mediaSockets.get(connectionId);
      if (!ws) throw new Error("media_ws_not_connected");
      for (const frame of frames) {
        if (ws.closed) break;
        ws.sendBinary(frame);
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    },
    async close() {
      for (const ws of core.mediaSockets.values()) ws.close(1000);
      core.mediaSockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

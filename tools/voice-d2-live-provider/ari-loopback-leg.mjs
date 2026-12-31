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
 * Pure protocol state machine emulating Asterisk 22.12.0 ARI REST + Events WS +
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
    // Every channel/bridge id this core has held, keyed as it appears in a
    // request path. Outlives the resource, so a late request still resolves.
    this.knownIdByPathSegment = new Map();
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

  /**
   * Records a refused request by fixed category only. The path is never kept;
   * it is used to look up an id this core already holds, so the refusal can be
   * tied to its call.
   */
  recordRefusedRequest(category, path) {
    const segment = /^\/ari\/(?:channels|bridges)\/([^/]+)/.exec(path)?.[1];
    const resourceId = this.knownIdByPathSegment.get(segment);
    this.#record("ari_request_refused", {
      category,
      ...(resourceId ? { resource_id: resourceId } : {}),
    });
  }

  /** Registers the worker's media WebSocket for one ExternalMedia leg. */
  connectMediaSocket(connectionId, ws) {
    const { sessionId } = this.externalMediaByConnId.get(connectionId);
    this.mediaSockets.set(connectionId, ws);
    this.#record("external_media_ws_connected", {
      connection_id: connectionId,
    });
    this.emit("media_ws_connected", { connectionId, sessionId });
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
    this.knownIdByPathSegment.set(encodeURIComponent(channelId), channelId);
    this.#record("carrier_stasis_start", {
      channel_id: channelId,
      delivered: this.eventListeners.size > 0,
    });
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
      this.recordRefusedRequest("unauthorized", path);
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
      this.knownIdByPathSegment.set(encodeURIComponent(bridgeId), bridgeId);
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
      this.#record("ari_bridge_add_channel", {
        bridge_id: bridgeId,
        channel_id: ch,
      });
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
        // Asterisk 22.12.0 chan_websocket's single `frame_queue`: audio
        // entries (`{ kind: "audio", durationMs, frame }`, one per worker binary
        // message) and control-ack entries (`{ kind: "ack", markerId,
        // text }`, one per STOP_MEDIA_BUFFERING) share one ordered list, so
        // a completion ack can never be delivered ahead of audio that was
        // enqueued before it. See `#advanceQueueOnce()` below.
        playbackQueue: [],
        // The audio message this core's own timer dequeued last, and when.
        // Its time may be over. See `getPlayback()`.
        playing: null,
        quietSinceMs: -Infinity, // No playback yet. Setup has its own wait.
        // `bulk_media_in_progress`: set by START_MEDIA_BUFFERING, cleared by
        // STOP_MEDIA_BUFFERING and FLUSH_MEDIA.
        mediaBuffering: false,
        drainTimer: null,
        closed: false,
      };
      this.channels.set(emChannelId, emRecord);
      this.knownIdByPathSegment.set(
        encodeURIComponent(emChannelId),
        emChannelId,
      );
      this.externalMediaByConnId.set(connectionId, emRecord);
      this.#record("ari_external_media_created", {
        connection_id: connectionId,
        channel_id: emChannelId,
        session_id: sessionId,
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

    this.recordRefusedRequest("unsupported_route", path);
    return { status: 404, body: { message: "ari_route_not_found" } };
  }

  /**
   * Builds the MEDIA_START greeting of a confirmed ExternalMedia connection
   * with the fields, order and value forms of Asterisk 22.12.0
   * (`_create_event_MEDIA_START`, chan_websocket.c L253-L263). A ulaw/alaw leg
   * without dialstring options is neither passthrough nor unbuffered.
   */
  buildMediaStartGreeting(connectionId) {
    const rec = this.externalMediaByConnId.get(connectionId);
    if (!rec) return null;
    return `MEDIA_START connection_id:${connectionId} channel:${rec.name} channel_id:${rec.id} format:${rec.format} optimal_frame_size:${this.optimalFrameSize} ptime:${this.ptimeMs} passthrough:false unbuffered:false`;
  }

  /**
   * Processes one text or binary frame sent by the worker over ExternalMedia WS.
   *
   * Playback-completion timing is pinned to Asterisk 22.12.0 `chan_websocket`
   * (`channels/chan_websocket.c` at tag `22.12.0`, cited by line below) and
   * https://docs.asterisk.org/Configuration/Channel-Drivers/WebSocket/ :
   *
   * - `STOP_MEDIA_BUFFERING <id>` is accepted only after
   *   `START_MEDIA_BUFFERING`. Otherwise the reply is an `ERROR` event, sent at
   *   once, and no completion is queued (L825-L828). A second
   *   `START_MEDIA_BUFFERING` is refused the same way (L799-L802).
   *   `STOP_MEDIA_BUFFERING` and `FLUSH_MEDIA` both turn buffering off (L834,
   *   L885).
   * - NOT reproduced: the queue limit. The PBX ignores audio while 1,000
   *   frames are waiting and sends MEDIA_XOFF at 900 (L144-L146, L686-L689,
   *   L1028-L1032). This simulation queues everything, so a pass here does not
   *   prove that a long readback reaches the caller whole.
   * - An accepted `STOP_MEDIA_BUFFERING <id>` does NOT reply immediately.
   *   Asterisk's `handle_command()` only appends a `MEDIA_BUFFERING_COMPLETED`
   *   control frame to the TAIL of the single `frame_queue` FIFO that also
   *   holds every previously-queued audio frame (`queue_option_frame()`,
   *   L843-L847, L716); the reply is written only once that control frame
   *   reaches the HEAD of the queue in `dequeue_frame()` (L532-L560), i.e.
   *   after all audio enqueued ahead of it has already been handed to the
   *   core. The docs describe the same trigger: "when bulk media has
   *   finished being framed, timed and sent to the Asterisk core" -- hand-off
   *   to the core, not confirmed caller-audible playback (not confirmed in
   *   docs/pinned source for the stronger claim).
   * - `dequeue_frame()` drains every leading control frame "for free" (a
   *   control frame "MUST not use up a media timeslot", L528-L560) and then
   *   returns at MOST one audio frame per call; on a leg that is not
   *   unbuffered that call is itself only driven by the channel's periodic
   *   timer (`webchan_read()` L638-L649; `set_channel_timer()` L1555-L1574,
   *   rate derived from ptime), so even a marker with nothing queued ahead of
   *   it still waits for the next tick, never for a synchronous reply.
   * - `FLUSH_MEDIA` clears the ENTIRE `frame_queue` under lock (L880-L888),
   *   discarding every still-queued audio frame AND any control/ack frame
   *   queued before it (a pending `MEDIA_BUFFERING_COMPLETED` ack is dropped,
   *   never sent -- docs: "No MEDIA_BUFFERING_COMPLETED notification will be
   *   sent in this case").
   * - On channel/socket teardown, no further writes are attempted and
   *   nothing queued is flushed out; the queue is simply freed
   *   (`webchan_hangup()` L1869-L1890, `websocket_destructor()` L1393-L1403).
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
   * replies that have no queued-playback dependency, i.e. `ERROR`); `null`
   * otherwise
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
        rec.playing = null;
        rec.quietSinceMs = performance.now();
        rec.mediaBuffering = false;
        this.#record("external_media_flush", {
          connection_id: connectionId,
          flush_count: rec.flushCount,
        });
        return null;
      }
      if (trimmed === "START_MEDIA_BUFFERING") {
        if (rec.mediaBuffering) {
          return this.#bufferingError(
            rec,
            "START_MEDIA_BUFFERING can't be called when media buffering is already active.",
          );
        }
        rec.mediaBuffering = true;
        return null;
      }
      const stopMatch = STOP_MEDIA_BUFFERING_RE.exec(trimmed);
      if (stopMatch) {
        if (!rec.mediaBuffering) {
          return this.#bufferingError(
            rec,
            "STOP_MEDIA_BUFFERING can't be called when media buffering isn't active.",
          );
        }
        rec.mediaBuffering = false;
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
          // Control frames are drained "for free" (no timeslot), but
          // delivery is still gated on a FUTURE call reaching the queue
          // head (`dequeue_frame()` is only ever invoked off the
          // channel's periodic timer -- see the pinned-semantics doc
          // comment above, lines 373-378). Firing inline here, within the
          // very same WS-message turn that queued the ack, would make it
          // impossible for a FLUSH_MEDIA or close arriving immediately
          // after (still inside that turn, before any tick) to ever
          // cancel it -- exactly the gap this guards against. An
          // external-pacing harness supplies real timing only for AUDIO
          // hand-off (`drainExternalPlaybackFrame()`), never for a
          // control-only tick, so when nothing is queued ahead of this
          // ack arm a minimal one-shot timer in its place; FLUSH_MEDIA
          // and closeMediaConnection() already clear `rec.drainTimer` and
          // wipe the queue (see those branches), which cancels this the
          // same way they cancel the built-in ptime timer below.
          if (
            !rec.closed &&
            !rec.drainTimer &&
            rec.playbackQueue[0]?.kind === "ack"
          ) {
            rec.drainTimer = setTimeout(() => {
              rec.drainTimer = null;
              if (!rec.closed) this.#drainLeadingAcks(rec, connectionId);
            }, 0);
          }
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
    rec.quietSinceMs = null;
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
      frame: bytes,
    });
    this.#maybeStartDrain(rec, connectionId);
    return null;
  }

  /** The plain-text `ERROR` event of `_create_event_ERROR` (L402-L435). Both
   * buffering messages end in a line feed (L800, L826). */
  #bufferingError(rec, text) {
    this.#record("external_media_buffering_refused", {
      connection_id: rec.connectionId,
    });
    return `ERROR channel_id:${rec.id} error_text:${text}\n`;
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
   *
   * Also clears `rec.drainTimer` whenever it actually drains something:
   * under external pacing, `handleWorkerMediaFrame()`'s STOP branch may
   * have armed that timer to deliver this exact ack asynchronously, but
   * `drainExternalPlaybackFrame()` can reach the same ack first (its own
   * real audio hand-off already exposed it). Clearing here prevents that
   * now-redundant timer from firing later on an already-drained queue.
   */
  #drainLeadingAcks(rec, connectionId) {
    while (
      rec.playbackQueue.length > 0 &&
      rec.playbackQueue[0].kind === "ack"
    ) {
      if (rec.drainTimer) {
        clearTimeout(rec.drainTimer);
        rec.drainTimer = null;
      }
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
    // This tick follows the last message's byte-derived duration. A burst
    // remains busy across every queue entry, including silent audio.
    if (!audioEntry && rec.playing) rec.quietSinceMs = performance.now();
    rec.playing = audioEntry && {
      frame: audioEntry.frame,
      startedAtMs: Date.now(),
    };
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
   * origin/dev` confirms no such path). Per
   * docs/03-runbooks/project-supervisor-continuation-20261220.md's C04
   * entry it is introduced by PR #4054, pinned at commit
   * `4fc871a1e3c40bbefd21b188d0788f83d5dda277` on the separate
   * `codex/voice-e2e-live-provider-001-dev-4` branch, still awaiting
   * absorption into dev; PR #4070 and PR #4080 are two already-merged-to-
   * dev follow-up fixes for that same not-yet-absorbed branch (confirmed
   * via `git merge-base --is-ancestor <sha> origin/dev`), neither of which
   * adds the full-booking harness itself.
   *
   * That pinned commit WAS read directly (`git show
   * 4fc871a1e3c40bbefd21b188d0788f83d5dda277:<path>`, read-only, no
   * checkout/fetch into this worktree and no write outside this task's
   * `write_scopes`): `git grep -n "pbx-sip-ari-bridge|ariLoopback" <sha> --
   * tests/e2e/voice-audio/provider/full-booking/*` only matches
   * `full-booking/README.md`'s prose and `full-booking/runtime.mjs:8`'s
   * `import { startSipAriBridge } from
   * "../../sip-to-llm-sim/pbx-sip-ari-bridge.mjs"`; `full-booking/media.mjs`,
   * `caller.mjs`, `conversation.mjs`, `provider-observation.mjs` and
   * `provider-trace.mjs` have zero references to `ari-loopback`,
   * `playbackQueue`, `drainExternalPlaybackFrame`, `externalPlaybackPacing`
   * or `handleWorkerMediaFrame`. `full-booking/runtime.mjs` calls
   * `startSipAriBridge(config)` with no pacing option and does no RTP work
   * itself (confirmed by grepping that whole file for
   * `sendBinary|pacing|setInterval|setTimeout`, which only turns up two
   * unrelated test/process-timeout `setTimeout` calls). `pbx-sip-ari-
   * bridge.mjs` at that SAME pinned commit is byte-identical
   * (`diff -u <(git show <sha>:tests/e2e/voice-audio/sip-to-llm-sim/pbx-sip-ari-bridge.mjs) <(git show origin/dev:same-path)`
   * produced no output) to the copy already inventoried two paragraphs
   * above, and its `startSipAriBridge()` constructs this core via
   * `startAriLoopbackServer({ ariUsername, ariPassword, stasisAppName,
   * carrierEndpointName, dnis })` -- no `externalPlaybackPacing` key.
   *
   * That pinned commit's `full-booking/media.mjs` DOES hold an independent
   * playback-*progress* clock on the receiving end -- it is just not named
   * after, or aware of, this core's `playbackQueue`. `capture()`
   * (media.mjs:105-141) accumulates `playedAt = Math.max(performance.now(),
   * playedAt) + rtp.payload.length / 8` on every RTP packet appended to it
   * and exposes `drained` as `performance.now() >= playedAt`; `dial()`
   * (media.mjs:162-166,201-204) constructs `rx = capture()` and feeds it
   * every RTP packet the simulated caller UA's own socket actually
   * receives. (media.mjs:209-224's `queue` is a *different*, outbound-from-
   * caller array drained by the caller's own real 20ms RTP clock -- the
   * caller's synthetic speech toward the bridge -- the opposite direction
   * from `rx`, and not relevant here.) `runtime.mjs:378,465-481` builds the
   * bridge and passes `dial()`'s `rx` straight into `conversation.mjs`'s
   * `converse()`, whose turn loop (`conversation.mjs:71-78`) blocks on
   * `queue.length || !rx.drained || rx.count !== bridge.getOutboundStats()
   * .callRtpForwarded` before considering any turn, and (`:91-109,117`)
   * additionally requires this core's own `buffering_markers_count` (read
   * via `core.getMediaAudioSummary(live.connection)`) before accepting an
   * `awaiting_answer` turn. So full-booking gates the simulated caller's
   * ability to respond on BOTH this core's marker count AND its own
   * independent `rx` virtual-playback clock -- never on
   * `drainExternalPlaybackFrame()`, which (per the grep above) it does not
   * call.
   *
   * Revised conclusion: the earlier paragraph's "no playback queue of its
   * own" still holds literally -- pbx-sip-ari-bridge.mjs's RTP-forwarding
   * loop has no pacing or queue, and no full-booking file holds anything
   * named `playbackQueue` -- but it is incomplete: `rx` above IS the thing
   * that actually decides when the simulated caller may answer, and it is
   * driven purely by whichever RTP bytes pbx-sip-ari-bridge.mjs happens to
   * forward, with no notion of `FLUSH_MEDIA` at all.
   *
   * Why the two clocks only agree when there is no FLUSH: pbx-sip-ari-
   * bridge.mjs's `handleWorkerMediaFrame` override (inventoried above,
   * lines 156-181) forwards every RTP sub-packet of a worker binary frame
   * synchronously, in one tight loop, the instant this core's own
   * `handleWorkerMediaFrame` call returns -- it does not pace delivery to
   * real wall-clock time. full-booking's `rx` nonetheless models virtual
   * real-time playback by accumulating nominal duration (`payload.length /
   * 8` ms) onto `playedAt` regardless of how fast those bytes actually
   * arrived. In the common case this tracks the same total nominal
   * duration this core's own ptime-based queue (`#maybeStartDrain`/
   * `#drainNextInternal`) uses to time `MEDIA_BUFFERING_COMPLETED`, so the
   * two stay roughly aligned.
   *
   * Under a mid-stream `FLUSH_MEDIA` (the scenario this task's R1/R3 fixed)
   * they diverge: say t=0 a worker message delivers 25s of audio, t=1s
   * `FLUSH_MEDIA` arrives, then a new 2s segment plus
   * `STOP_MEDIA_BUFFERING`. This core correctly cancels the flushed
   * segment's queued-but-not-yet-acked audio and starts fresh for the new
   * segment (measured: a new marker at ~3020ms, both built-in and
   * external-pacing modes). But pbx-sip-ari-bridge.mjs has ALREADY
   * forwarded every RTP sub-packet of the flushed 25s segment onto the
   * caller's UDP socket before `FLUSH_MEDIA`'s text control frame is even
   * processed (the RTP forward only runs, synchronously, inside the binary-
   * frame call that preceded it). full-booking's `rx` has therefore already
   * accumulated `playedAt` out to that flushed segment's full nominal
   * duration, with no FLUSH concept to unwind it -- so
   * `conversation.mjs`'s `!rx.drained` gate stays blocked for at least
   * ~27s even though this core's marker count already advanced for the new
   * segment around t=3s. The bridge side having already finished
   * forwarding everything does NOT mean the caller side's wait has
   * cleared.
   *
   * DEV-4 touch point, revised: this divergence lives entirely in pbx-sip-
   * ari-bridge.mjs's RTP-forwarding loop and full-booking/media.mjs's `rx`,
   * both outside this task's `write_scopes`; nothing in this file can fix
   * it. The hook below (construct via `externalPlaybackPacing: true`, call
   * `drainExternalPlaybackFrame(connectionId)` once per worker message,
   * after that message's own RTP sub-packets have actually finished being
   * paced out) is still the right interface if DEV-4 wants the two clocks
   * to agree under FLUSH -- but using it meaningfully first requires pbx-
   * sip-ari-bridge.mjs to stop forwarding each worker message's RTP sub-
   * packets synchronously/instantly and instead pace them out over real
   * time (e.g. one sub-packet per ptime tick), AND to cancel a message's
   * own not-yet-sent sub-packets when a `FLUSH_MEDIA` (or close) arrives
   * before pacing finishes -- symmetric to this core's own
   * `#drainLeadingAcks`/`closeMediaConnection` cancellation of its own not-
   * yet-acked queue entries, but implemented on pbx-sip-ari-bridge.mjs's
   * side, since it owns the RTP socket and has no queue or timer of its
   * own today to cancel (confirmed above). Calling
   * `drainExternalPlaybackFrame()` before that pacing exists would be
   * premature: the bridge has already forwarded everything synchronously,
   * so the call would just drain this core's whole queue instantly, same
   * as not calling it at all.
   *
   * DEV-4 touch point, if/when pbx-sip-ari-bridge.mjs (or a future
   * full-booking-owned replacement) adds real inter-packet RTP pacing:
   * construct this core via `startAriLoopbackServer({
   * externalPlaybackPacing: true, ... })` and call
   * `ariServer.core.drainExternalPlaybackFrame(connectionId)` once per
   * worker media message, right after that message's own RTP sub-packets
   * have all actually been paced out -- never once per RTP sub-packet,
   * and never synchronously inside the same call that still owns
   * un-paced audio -- instead of relying on this file's internal
   * ptimeMs/optimalFrameSize estimate; that call's granularity already
   * matches this core's `playbackQueue` entries (one per worker WS
   * message, see the pinned-semantics doc comment on
   * `handleWorkerMediaFrame()`), so no further adapter is needed on this
   * side.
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
    rec.playing = null;
  }

  /**
   * What the worker's audio on this connection has come to: `playing` is the
   * message that was dequeued last, with the time that happened, and `queued`
   * are those nobody has heard yet. Each is dequeued by a timer that starts
   * only once the one before it was, so its time cannot be told from when it
   * arrived. Under `externalPlaybackPacing` only the harness knows what is
   * played, so `playing` stays null.
   */
  getPlayback(connectionId) {
    const rec = this.externalMediaByConnId.get(connectionId);
    return {
      playing: rec?.playing ?? null,
      queued: (rec?.playbackQueue ?? [])
        .filter(({ kind }) => kind === "audio")
        .map(({ frame }) => frame),
    };
  }

  /** Internal pacing only. A queued message has not finished playing. */
  isPlaybackQuiet(connectionId, quietMs) {
    const rec = this.externalMediaByConnId.get(connectionId);
    return Boolean(
      rec &&
      !rec.closed &&
      !this.externalPlaybackPacing &&
      rec.quietSinceMs !== null &&
      performance.now() - rec.quietSinceMs >= quietMs,
    );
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
        core.recordRefusedRequest("unauthorized", urlObj.pathname);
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
      ws.sendText(greeting);
      core.connectMediaSocket(connectionId, ws);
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

    core.recordRefusedRequest("unsupported_route", urlObj.pathname);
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

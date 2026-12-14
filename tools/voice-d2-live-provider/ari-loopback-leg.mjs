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
  }) {
    super();
    this.ariUsername = ariUsername;
    this.ariPassword = ariPassword;
    this.stasisAppName = stasisAppName;
    this.carrierEndpointName = carrierEndpointName;
    this.negotiatedFormat = negotiatedFormat;
    this.ptimeMs = ptimeMs;
    this.optimalFrameSize = optimalFrameSize;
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
   * Returns any text reply frame to send back (e.g., MEDIA_BUFFERING_COMPLETED).
   */
  handleWorkerMediaFrame(connectionId, frame) {
    const rec = this.externalMediaByConnId.get(connectionId);
    if (!rec) return null;

    if (typeof frame === "string") {
      const trimmed = frame.trim();
      if (trimmed === "FLUSH_MEDIA") {
        rec.flushCount += 1;
        this.#record("external_media_flush", {
          connection_id: connectionId,
          flush_count: rec.flushCount,
        });
        return null;
      }
      const stopMatch = STOP_MEDIA_BUFFERING_RE.exec(trimmed);
      if (stopMatch) {
        const markerId = stopMatch[1];
        rec.bufferingCompletedMarkers.push(markerId);
        this.#record("external_media_buffering_completed", {
          connection_id: connectionId,
        });
        return `MEDIA_BUFFERING_COMPLETED ${markerId}`;
      }
      if (trimmed === "HANGUP") {
        this.#record("external_media_hangup", { connection_id: connectionId });
        return null;
      }
      return null;
    }

    // Binary outbound audio frame from worker/provider -> synthetic caller leg.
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
    return null;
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
      ws.on("close", () => core.mediaSockets.delete(connectionId));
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

// The recording side of the loopback PBX. It answers the ARI calls the
// Worker's own recording path makes and stores only audio that really crossed
// this call: packets the bridge received from the caller, and packets it sent
// to the caller at the paced time. It is not Asterisk, and a receipt must
// never count it as Asterisk evidence.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { ulawToPcm16Le } from "../../sip-to-llm-sim/audio-synth.mjs";
import { keyDetector } from "./keypad.mjs";

const FRAME = 160;
const SAMPLES_PER_MS = 8;
// Packets within three frames of the previous one follow it directly, as in a
// jitter buffer. After a longer pause the leg keeps its own time.
const JITTER = 3 * FRAME;
const CAPTURE = "DRTS_PAIRED_RECORDING()";
const CONSENT = "DRTS_RECORDING_CONSENT";
const NOTICE_CLOCK = "DRTS_RECORDING_NOTICE_CLOCK";

// One direction on the shared sample clock. Silence where nothing was sent.
function track() {
  const parts = [];
  let end = 0;
  let silence = 0;
  return {
    add(payload, at) {
      const start = at - end > JITTER ? at : end;
      silence += start - end;
      parts.push({ start, payload: Buffer.from(payload) });
      end = start + payload.length;
    },
    render(samples) {
      const bytes = Buffer.alloc(samples, 0xff);
      for (const { start, payload } of parts)
        if (start < samples) payload.copy(bytes, start);
      return Buffer.from(ulawToPcm16Le(bytes));
    },
    get packets() {
      return parts.length;
    },
    get silentMs() {
      return Math.round(silence / SAMPLES_PER_MS);
    },
  };
}

function interleave(inbound, outbound) {
  const bytes = Buffer.alloc(inbound.length * 2);
  for (let i = 0; i < inbound.length; i += 2) {
    inbound.copy(bytes, i * 2, i, i + 2);
    outbound.copy(bytes, i * 2 + 2, i, i + 2);
  }
  return bytes;
}

export async function startRecorder({ bridge, now = Date.now }) {
  const { core } = bridge.ariServer;
  const authHeader =
    "Basic " +
    Buffer.from(`${core.ariUsername}:${core.ariPassword}`).toString("base64");
  const asteriskId = core.handleAriHttpRequest({
    method: "GET",
    path: "/ari/asterisk/info",
    authHeader,
  }).body.system.entity_id;
  const state = { noticeEndedAt: null, digits: [], refused: null };
  let capture;
  let carrier;

  function emit(type, channel, fields) {
    core.emitAriEvent({
      type,
      application: core.stasisAppName,
      asterisk_id: asteriskId,
      timestamp: new Date(now()).toISOString(),
      channel: {
        id: channel.id,
        name: channel.name,
        state: channel.state,
        creationtime: channel.creationtime,
      },
      ...fields,
    });
  }

  // The provider module starts a capture only for the consent just granted to
  // it, once, and only on a bridge with this caller and one media leg.
  function arm(channel, captureId) {
    const granted = channel.vars[CONSENT];
    delete channel.vars[CONSENT];
    const shared = [...core.bridges.values()].filter(({ channels }) =>
      channels.includes(channel.id),
    );
    const members = shared[0]?.channels ?? [];
    const media = [...core.externalMediaByConnId.values()].map(({ id }) => id);
    if (capture) state.refused = "already_armed";
    else if (granted !== captureId) state.refused = "consent";
    else if (
      shared.length !== 1 ||
      members.length !== 2 ||
      !members.some((id) => media.includes(id))
    )
      state.refused = "bridge";
    else
      capture = {
        captureId,
        channelId: channel.id,
        zero: now(),
        inbound: track(),
        outbound: track(),
      };
  }

  function finish(stasisEndAt) {
    const frames = Math.floor((Date.parse(stasisEndAt) - capture.zero) / 20);
    if (frames < 1) return;
    const samples = frames * FRAME;
    const inbound = capture.inbound.render(samples);
    const outbound = capture.outbound.render(samples);
    const raw = interleave(inbound, outbound);
    const endMs = samples / SAMPLES_PER_MS;
    capture.final = {
      inbound,
      outbound,
      raw,
      endMs,
      endedAt: new Date(capture.zero + endMs).toISOString(),
      // Both legs are complete: no packet on either loopback socket was lost,
      // or the call fails on its RTP sequence numbers.
      cursor: {
        captureId: capture.captureId,
        carrierChannelId: capture.channelId,
        rateHz: 8000,
        sampleZeroUtc: new Date(capture.zero).toISOString(),
        committedSamples: samples,
        prefixSha256: createHash("sha256").update(raw).digest("hex"),
        gapFree: true,
        terminal: true,
        terminalCutoff: { carrierEndSample: samples, stasisEndAt },
      },
    };
  }

  // The caller has one keypad question, before the capture starts.
  const detect = keyDetector(({ digit, durationMs }) => {
    const channel = core.channels.get(carrier);
    if (capture || !channel) return;
    state.digits.push({ at: now(), durationMs });
    emit("ChannelDtmfReceived", channel, { digit, duration_ms: durationMs });
  });
  const receive = (leg, payload) => {
    if (capture && !capture.final)
      capture[leg].add(payload, (now() - capture.zero) * SAMPLES_PER_MS);
  };
  const listener = (text) => {
    const event = JSON.parse(text);
    if (
      event.type === "StasisStart" &&
      !event.channel.name.startsWith("WebSocket/")
    )
      carrier ??= event.channel.id;
    if (event.type === "StasisEnd" && event.channel.id === capture?.channelId)
      finish(event.timestamp);
  };
  core.eventListeners.add(listener);
  // The bridge passes every packet it receives from the caller to this socket.
  core.on("media_ws_connected", ({ connectionId }) => {
    const socket = core.mediaSockets.get(connectionId);
    const send = socket.sendBinary.bind(socket);
    socket.sendBinary = (payload) => {
      detect(payload);
      receive("inbound", payload);
      return send(payload);
    };
  });

  function handle(request) {
    const { method, path, query } = request;
    const name = /^\/ari\/recordings\/stored\/([^/]+)\/file$/.exec(path)?.[1];
    if (name !== undefined && core.checkBasicAuth(request.authHeader)) {
      const final = method === "GET" ? capture?.final : undefined;
      if (final && name === `${capture.captureId}-final`)
        return { status: 200, file: Buffer.from(JSON.stringify(final.cursor)) };
      if (final && name === capture.captureId)
        return { status: 200, file: final.raw };
      return { status: 404, body: { message: "Recording not found" } };
    }
    const result = core.handleAriHttpRequest(request);
    const target = /^\/ari\/channels\/([^/]+)\/variable$/.exec(path)?.[1];
    if (method === "POST" && target && result.status === 204) {
      const channel = core.channels.get(decodeURIComponent(target));
      const { variable, value = "" } = query;
      if (variable === CAPTURE) arm(channel, value);
      else {
        emit("ChannelVarset", channel, { variable, value });
        if (variable === NOTICE_CLOCK) state.noticeEndedAt ??= now();
      }
    }
    return result;
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const { status, body, file } = handle({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      authHeader: req.headers.authorization,
    });
    if (file)
      res.writeHead(status, { "content-length": file.length }).end(file);
    else if (body === undefined) res.writeHead(status).end();
    else
      res
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    httpBaseUrl: `http://127.0.0.1:${server.address().port}`,
    state,
    sent: (payload) => receive("outbound", payload),
    get capture() {
      return capture;
    },
    get final() {
      return capture?.final;
    },
    close() {
      core.eventListeners.delete(listener);
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  AriHttpClient,
  PbxGateway,
  VoiceApiClient,
  attachPbxHandoffWorker,
  createNativePbxWebSocketFactory,
} from "./formal-worker.mjs";
import {
  CALLER_STAYS_MS,
  LATE_AI,
  SEAT_TONE,
  bridgeMembers,
  tone,
} from "./seat-audio.mjs";

// VA-H08 against a real isolated seat UA, as scripts for isolated-call.mjs.
//
// - `seatCall` dials the seat with one originate request. The formal gateway
//   does not dial this way. It shows that the seat UA and the observation in
//   call-source.mjs work, and nothing about the product's handoff.
// - `formalHandoff` runs the formal PbxGateway and attachPbxHandoffWorker. They
//   admit the call, bridge it, and move the caller to the seat. The script only
//   starts the seat UA, asks for the handoff as the caller would, and reports
//   how far the Worker's own code got. After the media ACK it lets the AI, the
//   caller and the seat say one thing each, and one of the parties hangs up.
//   seat-audio.mjs judges from the recordings and the capture what was heard.
//
// The Voice API replies are stand-ins. They answer what the Worker sends and
// start nothing: there is no path in this file that makes a `pbx-media-ack`,
// and a made-up one would be an injected success. A seat UA is never a human
// agent.

const HANDOFF = "stand-in-handoff";
const SEAT = "seat"; // The endpoint that run-isolated.sh configures.
const RING_SECONDS = 4;
const TOKEN = "stand-in-token";
const STEPS = [
  "origin_recorded",
  "dial_accepted",
  "seat_rang",
  "seat_answered",
  "seat_bridge_prepared",
  "media_ack",
];

function within(promise, ms, what) {
  const { promise: late, reject } = Promise.withResolvers();
  const timer = setTimeout(() => reject(new Error(`No ${what}`)), ms).unref();
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** @param directory Where the seat keeps what it heard. Without it, nothing. */
function startSeat(clock, directory) {
  const script = fileURLToPath(new URL("seat_ua.py", import.meta.url));
  const child = spawn(
    "python3",
    ["-B", script, ...(directory ? [directory] : [])],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const frames = [];
  const waiting = [];
  const exited = new Promise((resolve) =>
    // PJLIB also logs there while it starts, so keep it for a failure only.
    child.on("close", (code) =>
      resolve({ code, ...(code !== 0 && { stderr }) }),
    ),
  );
  createInterface({ input: child.stdout }).on("line", (text) => {
    const { at_us: atUs, started_us: startedUs, ...frame } = JSON.parse(text);
    frames.push({
      ...frame,
      ...(startedUs && { startedAtMs: clock.fromMonotonicUs(startedUs) }),
      atMs: clock.fromMonotonicUs(atUs),
    });
    for (const { type, resolve } of waiting)
      if (type === frame.type) resolve(frame);
  });
  return {
    frames,
    seen: (type) => frames.some((frame) => frame.type === type),
    async until(type, ms = 10_000) {
      if (this.seen(type)) return;
      const { promise, resolve } = Promise.withResolvers();
      waiting.push({ type, resolve });
      await within(promise, ms, `"${type}" from the seat UA`);
    },
    answer: () => child.stdin.write("answer\n"),
    play: ({ hz, ms }) => child.stdin.write(`play ${hz} ${ms}\n`),
    hangup: () => child.stdin.write("hangup\n"),
    close() {
      child.stdin.end();
      return within(exited, 10_000, "exit of the seat UA");
    },
  };
}

function script(expectedOutcome, dial) {
  let call;
  let seat;
  let dialing;
  let ari;
  let api;
  let reservation;
  const agentChannelId = randomUUID();
  const accepted = [];
  const replies = {
    "pbx-handoff-reservation": () => ({
      reservation: {
        handoffId: HANDOFF,
        voiceSessionId: call.sessionId,
        carrierChannelId: call.carrierId,
        agentId: "stand-in-agent",
        endpointName: SEAT,
        expectedBridgeAttempt: 1,
        expectedSessionVersion: 1,
        leaseEpoch: 1,
      },
    }),
    "pbx-dial-origin": () => ({ recorded: true }),
    "pbx-dial-failure": () => ({ status: "unanswered" }),
  };

  const self = {
    prompts: { utt_h08_01: 450 },
    handoff: {
      queueId: "stand-in-queue",
      ringTimeoutMs: RING_SECONDS * 1000,
    },
    verify: { handoff: { expectedOutcome } },
    async ready(peer, _api, context) {
      call = context;
      ari = new AriHttpClient({
        ...call.ariConfig,
        async fetchImpl(url, init) {
          const response = await fetch(url, init);
          const { pathname } = new URL(String(url));
          if (response.ok) accepted.push(`${init.method} ${pathname}`);
          return response;
        },
      });
      api = new VoiceApiClient(
        {
          baseUrl: "http://voice-api.stand-in/api",
          fetchImpl(url, init) {
            const route = new URL(String(url)).pathname.split("/").at(-1);
            if (!replies[route]) throw new Error(`No stand-in for ${route}`);
            return call.voiceApi(url, { ...init, reply: replies[route]() });
          },
        },
        { getToken: async () => TOKEN },
      );
      seat = startSeat(call.clock);
      await seat.until("listening");
      peer.say(450, 900);
    },
    callerSpoke() {
      dialing ??= transfer();
      dialing.catch(() => {}); // `finish` reports it.
    },
    /** After the case stopped: hang up the seat and tell what was seen. */
    async finish() {
      const result = await dialing;
      await ari.hangupChannel(agentChannelId).catch(() => {});
      if (seat.seen("ringing")) await seat.until("ended");
      return {
        ...result,
        agent_channel_id: agentChannelId,
        exit: await seat.close(),
        frames: seat.frames,
      };
    },
  };

  async function transfer() {
    const signal = AbortSignal.timeout(30_000);
    await call.tool("request_handoff", { handoff_ref: HANDOFF });
    ({ reservation } = await api.reservePbxHandoff(
      call.sessionId,
      TOKEN,
      call.carrierId,
      signal,
      agentChannelId,
    ));
    const recordOrigin = async (origin) => {
      const proof = {
        carrierChannelId: call.carrierId,
        agentChannelId: origin.id,
        endpointName: reservation.endpointName,
        channelName: origin.name,
        channelCreatedAt: origin.creationtime,
      };
      return (await api.recordPbxDialOrigin(reservation, TOKEN, proof, signal))
        .recorded;
    };
    return dial({
      signal,
      recordOrigin,
      agentChannelId,
      accepted,
      call,
      seat,
      ari,
      api,
      reservation,
    });
  }
  return self;
}

/** What the seat and its caller do: "connected", "no_answer" or "withdrawn". */
export const seatCall = (outcome) =>
  script(outcome, async (line) => {
    const { ari, api, call, seat, signal, reservation, agentChannelId } = line;
    const origin = await ari.originateHandoffChannel(
      {
        channelId: agentChannelId,
        endpoint: `PJSIP/${reservation.endpointName}`,
        app: call.app,
        appArgs: ["drts-handoff", call.sessionId, agentChannelId],
        originator: call.carrierId,
        timeoutSeconds: RING_SECONDS,
      },
      signal,
    );
    await line.recordOrigin(origin);
    await seat.until("ringing");
    if (outcome === "connected") {
      seat.answer();
      await seat.until("answered");
    } else if (outcome === "withdrawn") {
      await call.tool("cancel_handoff", {
        handoff_ref: HANDOFF,
        status: "cancelled",
      });
      await ari.hangupChannel(agentChannelId);
    } else {
      await seat.until("ended");
      await api.reportPbxDialFailure(reservation, TOKEN, "no_answer", signal);
    }
    return { dial: "single_originate" };
  });

// ---- The formal handoff ------------------------------------------------------

const CARRIER_ENDPOINT = "spike-endpoint"; // The caller's PJSIP endpoint.
const AGENT = "stand-in-agent";
const WORKER_RING_SECONDS = 20; // The Worker's own ring time for a seat.
const CAPABILITY = /^Bearer stand-in-capability-(\d+)$/u;
const SETTLE_MS = 800; // For the jitter buffers, and the UA's 700 ms of quiet.
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(condition, ms) {
  const deadline = AbortSignal.timeout(ms);
  while (!condition() && !deadline.aborted) await pause(50);
}

/** The real network edges. A test passes its own for the same three. */
export const nativeBoundary = () => ({
  fetch: (url, init) => fetch(url, init),
  webSocket: createNativePbxWebSocketFactory(),
  startSeat,
});

const refused = (status = 409) => ({
  status,
  reply: { error: { code: "VOICE_STAND_IN_REFUSED" } },
});

/**
 * Voice API stand-in for what processHandoff, PbxGateway and the admission
 * port send. It follows the session's lease epoch and refuses a request whose
 * capability, attempt or proof does not fit, as the API would. It answers
 * requests and starts none: `pbx-media-ack` is only ever a reply here.
 */
function standInVoiceApi(sessionId, handoffId) {
  const session = { owner: "ai", dialog: "ai_speaking", lease: 1, version: 4 };
  const requests = [];
  const failures = [];
  const unexpected = [];
  const state = {
    requested: false,
    reservation: null,
    origin: null,
    completion: null,
    leased: false,
  };
  const sessionView = () => ({
    voiceSessionId: sessionId,
    controlOwner: session.owner,
    dialogState: session.dialog,
    mediaState: "active",
    leaseEpoch: session.lease,
    routeProfileVersion: 7,
    resourceScopeId: "stand-in-scope",
    sessionVersion: session.version,
  });

  function answer(method, path, headers, body) {
    const seg = path.split("/").map(decodeURIComponent);
    const lease = Number(
      CAPABILITY.exec(headers.get("x-drts-voice-capability") ?? "")?.[1],
    );
    const current = lease === session.lease;
    if (!/^Bearer \S+$/u.test(headers.get("authorization") ?? ""))
      return ["unauthenticated", refused(401)];
    if (method === "POST" && path === "pbx/admissions") {
      return [
        "admissions",
        {
          reply: {
            sessionId,
            callAuthorityToken: "stand-in-call-authority",
            epoch: 1,
            expiresIn: 60,
            lineBindingId: "stand-in-line",
            brandId: "stand-in-brand",
            lineCapability: { token: "stand-in-line-capability" },
            recordingEligible: false,
            availableVerificationMethods: [],
          },
        },
      ];
    }
    if (method === "POST" && path === "capabilities") {
      const scopes = body?.scopes?.join();
      return [
        "capabilities",
        body?.voiceSessionId === sessionId &&
        body.leaseEpoch === session.lease &&
        scopes === "session_execute"
          ? { reply: { token: `stand-in-capability-${session.lease}` } }
          : refused(),
      ];
    }
    if (seg[0] !== "sessions" || seg[1] !== sessionId) return [null, null];
    if (method === "GET" && seg.length === 2)
      return ["session", { reply: { session: sessionView() }, status: 200 }];
    if (seg[2] === "pbx-handoff-reservation") {
      const { reservation } = state;
      if (!current || !state.requested || session.dialog !== "handoff_wait")
        return ["pbx-handoff-reservation", refused()];
      if (reservation || failures.length > 0)
        return ["pbx-handoff-reservation", { reply: { reservation: null } }];
      state.reservation = {
        handoffId,
        voiceSessionId: sessionId,
        carrierChannelId: body?.carrierChannelId,
        agentChannelId: body?.agentChannelId,
        agentId: AGENT,
        endpointName: SEAT,
        expectedBridgeAttempt: 1,
        expectedSessionVersion: session.version,
        leaseEpoch: session.lease,
      };
      return [
        "pbx-handoff-reservation",
        { reply: { reservation: state.reservation } },
      ];
    }
    if (seg[2] === "pbx-handoff-recovery")
      return [seg[2], current ? { reply: { binding: null } } : refused()];
    if (seg[2] !== "handoffs" || seg[3] !== handoffId || !state.reservation)
      return [null, null];
    const { reservation } = state;
    const action = seg.slice(4).join("/");
    const proof = body?.proof;
    const sameAttempt =
      body?.agentId === reservation.agentId &&
      body?.expectedBridgeAttempt === reservation.expectedBridgeAttempt;
    if (action === "pbx-dial-origin") {
      const fits =
        current &&
        sameAttempt &&
        body.expectedSessionVersion === reservation.expectedSessionVersion &&
        proof?.carrierChannelId === reservation.carrierChannelId &&
        proof?.agentChannelId === reservation.agentChannelId &&
        proof?.endpointName === SEAT;
      if (fits) state.origin = proof;
      return [action, fits ? { reply: { recorded: true } } : refused()];
    }
    if (action === "pbx-dial-failure") {
      const fits = current && state.origin && body?.agentId === AGENT;
      if (fits) failures.push(body.reason);
      return [action, fits ? { reply: { status: "unanswered" } } : refused()];
    }
    if (action === "pbx-takeover") {
      if (!current || body?.agentId !== AGENT || session.owner !== "ai")
        return [action, refused()];
      Object.assign(session, {
        owner: "coordinator",
        dialog: "handoff_pending",
        lease: session.lease + 1,
        version: session.version + 1,
      });
      return [
        action,
        {
          reply: {
            reboundLeaseEpoch: session.lease,
            session: {
              leaseEpoch: session.lease,
              sessionVersion: session.version,
            },
            handoff: { bridgeAttempts: 1, reboundLeaseEpoch: session.lease },
          },
        },
      ];
    }
    const bound =
      current &&
      state.origin &&
      sameAttempt &&
      proof?.carrierChannelId === reservation.carrierChannelId &&
      proof?.agentChannelId === state.origin.agentChannelId &&
      proof?.endpointName === SEAT &&
      Boolean(proof?.relayChannelId) &&
      Boolean(proof?.bridgeId);
    if (action === "pbx-completion-prepare") {
      const fits =
        bound &&
        session.owner === "coordinator" &&
        body.expectedSessionVersion === session.version;
      if (fits) state.leased = true;
      return [action, fits ? { reply: { prepared: true } } : refused()];
    }
    if (action === "pbx-completion") {
      const fits =
        bound &&
        state.leased &&
        session.owner === "coordinator" &&
        body.expectedSessionVersion === session.version;
      if (!fits) return [action, refused()];
      Object.assign(session, {
        owner: "human",
        dialog: "human_controlled",
        lease: session.lease + 1,
        version: session.version + 1,
      });
      state.completion = proof;
      return [
        action,
        {
          reply: { sessionVersion: session.version, leaseEpoch: session.lease },
        },
      ];
    }
    const owned =
      current &&
      session.owner === "human" &&
      state.completion &&
      body?.agentId === AGENT &&
      body?.expectedBridgeAttempt === 1;
    if (action === "pbx-owner/verify") {
      const fits =
        owned &&
        body.carrierChannelId === reservation.carrierChannelId &&
        JSON.stringify(proof) === JSON.stringify(state.completion);
      return [
        action,
        fits ? { reply: { sessionVersion: session.version } } : refused(),
      ];
    }
    if (action === "pbx-drop") {
      // The caller hung up after the transfer. Only the owner reports it.
      const fits =
        owned &&
        ["agent", "caller"].includes(body.leg) &&
        JSON.stringify(proof) === JSON.stringify(state.completion);
      return [
        action,
        fits
          ? {
              reply: {
                redispatched: body.leg === "agent",
                sessionClosed: body.leg === "caller",
              },
            }
          : refused(),
      ];
    }
    if (action === "pbx-media-ack") {
      const fits =
        current &&
        session.owner === "human" &&
        state.completion &&
        Object.keys(body ?? {}).join() === "mediaAckVersion" &&
        body.mediaAckVersion === 1;
      return [
        action,
        fits
          ? {
              reply: {
                session: {
                  voiceSessionId: sessionId,
                  leaseEpoch: session.lease,
                  sessionVersion: session.version,
                },
                handoff: {
                  handoffId,
                  handoffStatus: "connected",
                  bridgeAttempts: 1,
                  assignedAgentId: AGENT,
                },
              },
            }
          : refused(),
      ];
    }
    return [null, null];
  }

  return {
    session,
    requests,
    state,
    failures,
    unexpected,
    /** The caller's own `request_handoff` tool result moved the session. */
    handoffRequested() {
      state.requested = true;
      session.dialog = "handoff_wait";
    },
    handle(url, init) {
      const method = init?.method ?? "GET";
      const path = new URL(String(url)).pathname.replace(
        /^.*\/callcenter\/voice\//u,
        "",
      );
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const [action, result] = answer(
        method,
        path,
        new Headers(init?.headers),
        body,
      );
      if (!result) {
        unexpected.push(`${method} ${path}`);
        throw new Error(`No stand-in for ${method} ${path}`);
      }
      const status = result.status ?? 201;
      requests.push({ action, method, path, status, body });
      return { ...result, status };
    },
  };
}

/** A real PBX socket whose frames the observer sees before the Worker does. */
function observedSocket(socket, onMessage, onOpen) {
  return {
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
    addEventListener(type, listener) {
      socket.addEventListener(type, (event) => {
        if (type === "open") onOpen?.();
        if (type === "message" && typeof event.data === "string")
          onMessage?.(event.data);
        listener(event);
      });
    },
  };
}

/** @param first Who hangs up after the talk: "caller" or "seat". */
export function formalHandoff(
  boundary = nativeBoundary(),
  { first = "caller" } = {},
) {
  let call;
  let seat;
  let gateway;
  let detachWorker;
  let dialing;
  // Its own for each call, so no evidence of another call can fit this one.
  const handoffId = `${HANDOFF}-${randomUUID()}`;
  const standIn = { api: null };
  const ari = []; // Every request of the Worker's own ARI client.
  const sockets = []; // Every WebSocket the Worker opened.
  const events = []; // Raw ARI messages of the Worker's one event connection.
  const gatewayErrors = [];
  // What the caller said and heard after the ACK. The case has stopped by then,
  // so this is kept apart from what the case played and heard.
  const afterwards = { stretches: new Map(), played: [], heard: [] };
  let talkClip;
  let callerLeftAtMs = null;

  const answeredBy = (action) =>
    standIn.api.requests.some(
      (request) => request.action === action && request.status < 300,
    );
  const agentChannelId = () => standIn.api?.state.origin?.agentChannelId;
  const acknowledged = () => call?.seen("handoff_media_ack") ?? false;
  const drops = () =>
    standIn.api.requests
      .filter(({ action }) => action === "pbx-drop")
      .map(({ body, status }) => ({ leg: body.leg, accepted: status < 300 }));
  const created = () => {
    const query = (path, name) =>
      new URL(`http://x${path}`).searchParams.get(name);
    return ari
      .filter(
        ({ method, path, status }) =>
          method === "POST" &&
          status < 300 &&
          /\/ari\/(bridges|channels\/(create|externalMedia))/u.test(path),
      )
      .map(({ path }) =>
        path.startsWith("/ari/bridges")
          ? `bridge:${query(path, "bridgeId")}`
          : `channel:${query(path, "channelId")}`,
      )
      .filter((resource) => !resource.endsWith(":null"));
  };

  function facts() {
    const api = standIn.api;
    const agent = agentChannelId();
    const reached = new Set();
    if (answeredBy("pbx-dial-origin")) reached.add("origin_recorded");
    if (
      ari.some(
        ({ method, path, status }) =>
          method === "POST" &&
          status < 300 &&
          path.split("?")[0] === `/ari/channels/${agent}/dial`,
      )
    )
      reached.add("dial_accepted");
    if (seat.seen("ringing")) reached.add("seat_rang");
    if (seat.seen("answered")) reached.add("seat_answered");
    if (answeredBy("pbx-completion-prepare"))
      reached.add("seat_bridge_prepared");
    if (answeredBy("pbx-media-ack") && call.seen("handoff_media_ack"))
      reached.add("media_ack");
    return {
      dial: "formal",
      dial_status: reached.has("seat_answered")
        ? "answered"
        : (api.failures.at(-1) ?? null),
      reached: STEPS.filter((step) => reached.has(step)),
      missing: STEPS.find((step) => !reached.has(step)) ?? null,
      agent_channel_id: agent ?? null,
      ari_event_connections: sockets.filter(
        (url) => new URL(url).pathname === "/ari/events",
      ).length,
      media_connections: sockets.filter((url) =>
        new URL(url).pathname.startsWith("/media/"),
      ).length,
      unexpected_requests: api.unexpected,
      gateway_errors: gatewayErrors,
    };
  }

  async function createPeer(options) {
    const { app, ariConfig, wsBaseUrl, sessionId, clock } = options;
    seat = boundary.startSeat(clock, options.directory);
    await seat.until("listening");
    // The seat answers when it rings, as a person at a desk phone would.
    seat.until("ringing", 60_000).then(
      () => seat.answer(),
      () => {}, // Never called. The steps say so.
    );
    standIn.api = standInVoiceApi(sessionId, handoffId);
    const api = new VoiceApiClient(
      {
        baseUrl: "http://voice-api.stand-in/api",
        fetchImpl: (url, init) =>
          options.voiceApi(url, { ...init, ...standIn.api.handle(url, init) }),
      },
      { getToken: async () => TOKEN },
    );
    const ariClient = new AriHttpClient({
      ...ariConfig,
      async fetchImpl(url, init) {
        const response = await boundary.fetch(url, init);
        ari.push({
          method: init?.method ?? "GET",
          path: `${new URL(String(url)).pathname}${new URL(String(url)).search}`,
          status: response.status,
        });
        return response;
      },
    });
    const admissionPort = {
      async admitCall(admission) {
        const result = await api.admitPbxCall(admission);
        return {
          sessionId: result.sessionId,
          callAuthorityToken: result.callAuthorityToken,
          lineCapability: result.lineCapability,
          recordingEligible: result.recordingEligible === true,
          availableVerificationMethods: result.availableVerificationMethods,
        };
      },
    };

    const opened = Promise.withResolvers();
    const admitted = Promise.withResolvers();
    const mediaReady = Promise.withResolvers();
    const left = Promise.withResolvers();
    let carrierId;
    const connect = (url) => {
      sockets.push(url);
      const socket = boundary.webSocket(url);
      if (!new URL(url).pathname.endsWith("/events")) return socket;
      // The only event connection of this application name: the Worker's. The
      // observer reads its raw messages instead of opening a second one.
      return observedSocket(
        socket,
        (message) => {
          events.push(message);
          options.onEvent(message);
          const event = JSON.parse(message);
          if (event.type === "StasisEnd" && event.channel?.id === carrierId) {
            callerLeftAtMs ??= clock.now();
            left.resolve();
          }
        },
        () => opened.resolve(),
      );
    };
    gateway = new PbxGateway(
      {
        stasisAppName: app,
        carrierEndpointName: CARRIER_ENDPOINT,
        negotiatedFormat: "ulaw",
        handoffAgentEndpointName: SEAT,
        ariHttpBaseUrl: ariConfig.baseUrl,
        ariWsBaseUrl: wsBaseUrl,
        ariUsername: ariConfig.ariUsername,
        ariPassword: ariConfig.ariPassword,
      },
      ariClient,
      admissionPort,
      connect,
      connect,
      undefined,
      api,
    );
    gateway.on("ari_stream.error", (error) =>
      gatewayErrors.push(String(error)),
    );
    gateway.on("call.admitted", ({ channelId }) => {
      carrierId = channelId;
      admitted.resolve(channelId);
    });
    gateway.on("media.ready", () => mediaReady.resolve());
    gateway.on("audio.inbound", ({ chunk }) => options.hear({ data: chunk }));
    detachWorker = attachPbxHandoffWorker(gateway, api);
    gateway.start();
    await within(opened.promise, 10_000, "ARI event connection of the Worker");

    return {
      async answer() {
        const channel = await within(admitted.promise, 20_000, "admitted call");
        await within(mediaReady.promise, 10_000, "media of the Worker");
        return { carrierId: channel, left: left.promise };
      },
      async say(hz, ms) {
        await within(mediaReady.promise, 10_000, "media of the Worker");
        gateway.sendAudio(sessionId, options.tone(hz, ms));
      },
      async release() {
        detachWorker?.();
        gateway.stop();
      },
    };
  }

  /**
   * One after the other, so that each sound on a line has one possible source.
   * A step that does not happen is left for the judgement to find.
   */
  async function talk(ua, clip) {
    const { clock, sessionId } = call;
    talkClip = clip.sha256;
    // AI audio that is late: it takes the way of the prompt that the caller did
    // hear before the handoff. Nobody else speaks until it would be over.
    const late = {
      ...LATE_AI,
      requestedAtMs: clock.now(),
      transmitted: 0,
      discarded: 0,
    };
    gateway.sendAudio(
      sessionId,
      tone(LATE_AI.hz, LATE_AI.ms),
      () => late.transmitted++,
      () => late.discarded++,
    );
    await pause(LATE_AI.ms + SETTLE_MS);
    late.quietUntilMs = clock.now();
    ua.play({ transcoded_sha256: clip.sha256, overlays: [] });
    await eventually(() => afterwards.played.length > 0, clip.ms + 5000);
    await pause(SETTLE_MS);
    // Something heard before the seat speaks must not cut the seat's turn.
    const before = afterwards.heard.length;
    seat.play(SEAT_TONE);
    await seat.until("played", SEAT_TONE.ms + 5000).catch(() => {});
    await eventually(() => afterwards.heard.length > before, 3 * SETTLE_MS);
    return late;
  }

  /** The caller says and does nothing while the Worker deals with it. */
  async function seatLeaves() {
    seat.hangup();
    await seat.until("ended");
    const { atMs } = seat.frames.find(({ type }) => type === "ended");
    await eventually(() => drops().length > 0, 8000);
    await pause(atMs + CALLER_STAYS_MS + SETTLE_MS - call.clock.now());
  }

  const self = {
    first,
    prompts: { utt_h08_01: 450 },
    handoff: {
      queueId: "stand-in-queue",
      ringTimeoutMs: WORKER_RING_SECONDS * 1000,
    },
    verify: { handoff: { expectedOutcome: "connected" } },
    createPeer,
    async ready(peer, _api, context) {
      call = context;
      await peer.say(450, 900);
    },
    callerSpoke() {
      // What the caller's request does: the tool result moves the session. The
      // Worker finds it on its next poll and does everything after that.
      dialing ??= call
        .tool("request_handoff", { handoff_ref: handoffId })
        .then(() => standIn.api.handoffRequested());
      dialing.catch(() => {}); // `finish` reports it.
    },
    /** Takes a frame of the caller UA that is about the time after the ACK. */
    overheard(frame) {
      const { stretches, played, heard } = afterwards;
      if (frame.type === "played" && frame.sha256 === talkClip) {
        const { sha256, startedAtMs, atMs } = frame;
        played.push({ sha256, startedAtMs, endedAtMs: atMs });
        return true;
      }
      if (frame.type === "speech_started" && acknowledged())
        stretches.set(frame.id, frame.atMs);
      const startedAtMs = stretches.get(frame.id);
      if (startedAtMs === undefined) return false;
      if (frame.type === "speech_ended")
        heard.push({ ...frame.audio, startedAtMs, endedAtMs: frame.atMs });
      return true;
    },
    /**
     * After the case stopped. The Worker still owns every resource.
     * @param clip `{ sha256, ms }` of a corpus clip for the caller to say.
     * Without it nobody talks and nobody but the caller hangs up.
     */
    async finish(ua, clip) {
      await dialing;
      if (!acknowledged() || !clip) return facts();
      const late = await talk(ua, clip);
      if (first === "seat") await seatLeaves();
      const talked = {
        late_ai: late,
        caller_played: afterwards.played,
        caller_heard: afterwards.heard,
        caller_still_there: !call.seen("sip_bye"),
      };
      return { ...facts(), talk: talked };
    },
    /** After the caller hung up: the Worker's cleanup, then the seat's end. */
    async closed(seen) {
      const deadline = AbortSignal.timeout(10_000);
      // The script has no ARI client: every request here is the Worker's. The
      // relay channel ends with its media socket, which the Worker closes first,
      // so the PBX can answer the DELETE of it with a 404.
      const cleanup = () => {
        const replied = (accepts) => {
          const ids = ari
            .filter(
              ({ method, status }) => method === "DELETE" && accepts(status),
            )
            .map(({ path }) => path.split("?")[0].split("/").at(-1));
          return (resource) => ids.includes(resource.split(":")[1]);
        };
        const deleted = replied((status) => status < 300);
        const missing = replied((status) => status === 404);
        const all = created();
        const rest = all.filter((resource) => !deleted(resource));
        return {
          created: all,
          deleted_by_worker: all.filter(deleted),
          already_gone: rest.filter(missing),
          left_behind: rest.filter((resource) => !missing(resource)),
        };
      };
      while (cleanup().left_behind.length > 0 && !deadline.aborted)
        await pause(50);
      if (seen.talk) {
        await eventually(() => drops().length > 0, 8000);
        await pause(SETTLE_MS); // Long enough to see a second report.
      }
      if (seat.seen("ringing")) await seat.until("ended").catch(() => {});
      return {
        ...seen,
        drops: drops(),
        cleanup: cleanup(),
        exit: await seat.close(),
        frames: seat.frames,
      };
    },
    /** What the Worker's own requests and ARI messages say about the attempt. */
    attempt() {
      const completion = standIn.api.requests.find(
        ({ action, status }) => action === "pbx-completion" && status < 300,
      );
      return {
        completion: completion && {
          handoffId: decodeURIComponent(completion.path.split("/").at(-2)),
          bridgeAttempt: completion.body.expectedBridgeAttempt,
          agentId: completion.body.agentId,
          proof: completion.body.proof,
        },
        callerChannelId: call.carrierId,
        members: bridgeMembers(events),
        callerLeftAtMs,
      };
    },
  };
  return self;
}

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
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
  AI_TONE,
  CALLER_STAYS_MS,
  LATE_AI,
  SEAT_TONE,
  bridgeMembers,
  decodeUlaw,
  isLoud,
  keepRecording,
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
//   With a `path` the same script lets the handoff fail in one place: the seat
//   does not pick up, the relay's media link breaks, or the caller withdraws.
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
  const waiting = new Set();
  const seen = (type, nth = 1) =>
    frames.filter((frame) => frame.type === type).length >= nth;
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
    for (const { type, nth, resolve } of waiting)
      if (seen(type, nth)) resolve();
  });
  return {
    frames,
    seen,
    /** @param nth The same frame of the seat's second call is the second one. */
    async until(type, ms = 10_000, nth = 1) {
      if (seen(type, nth)) return;
      const { promise, resolve } = Promise.withResolvers();
      waiting.add({ type, nth, resolve });
      await within(promise, ms, `"${type}" from the seat UA`);
    },
    /** @param tone `{ hz, ms }` to say as soon as the call has audio. */
    answer: (tone) =>
      child.stdin.write(tone ? `answer ${tone.hz} ${tone.ms}\n` : "answer\n"),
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
const CALLER_LEG = "stand-in-caller-leg"; // The API's own name for the caller.
const WORKER_RING_SECONDS = 20; // The Worker's own ring time for a seat.
const CAPABILITY = /^Bearer stand-in-capability-(\d+)$/u;
const SETTLE_MS = 800; // For the jitter buffers, and the UA's 700 ms of quiet.
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(condition, ms) {
  const deadline = AbortSignal.timeout(ms);
  while (!condition() && !deadline.aborted) await pause(50);
}

/**
 * Where a formal handoff goes. `answersAfterMs` has one entry for each time the
 * seat rings: how long it takes to pick up, or `null` when nobody does.
 */
const PATHS = {
  connected: { answersAfterMs: [0] },
  // Nobody picks up, so the ring time of the Worker decides.
  no_answer: {
    answersAfterMs: [null],
    expectedOutcome: "no_answer",
    caseStepMs: 25_000,
  },
  // The same, and then the seat is called again and picks up.
  second_attempt: {
    answersAfterMs: [null, 2000],
    expectedOutcome: "no_answer", // Of the first attempt, where the case stops.
    caseStepMs: 25_000,
  },
  // VA-H07. The AI and the seat both speak, so a leak in either direction and
  // AI audio that outlives the takeover would be heard. Then the AI is back.
  relay_lost: {
    answersAfterMs: [1000],
    seatSpeaksAtOnce: true,
    aiSpeaksMs: 4000,
    caseStepMs: 8000,
  },
  // The caller withdraws while the seat rings. Nobody picks up.
  withdrawn: {
    answersAfterMs: [null],
    withdrawnAfterMs: 2000,
    expectedOutcome: "withdrawn",
  },
  // The same, and somebody picks up at once a call that is no longer wanted. The
  // Worker looks every second from the reservation on, which is just before the
  // seat rings. Half way between two looks it cannot know of the withdrawal yet.
  withdrawn_answered: {
    answersAfterMs: [null],
    answersWithdrawal: true,
    seatSpeaksAtOnce: true,
    withdrawnAfterMs: 2500,
    expectedOutcome: "withdrawn",
  },
};

/** The real network edges. A test passes its own for the same three. */
export const nativeBoundary = () => ({
  fetch: (url, init) => fetch(url, init),
  webSocket: createNativePbxWebSocketFactory(),
  startSeat,
});

// What the API tells callers and operators about a handoff is worked out by two
// functions of its own. They are read from its source, like formal-wire.mjs.
const { deriveHandoffStatus, resolvePublicHandoffStatus } = await (async () => {
  const functions = [
    ["callcenter/voice-handoff-queue.repository.ts", "deriveHandoffStatus"],
    ["voice-booking/voice-handoff.service.ts", "resolvePublicHandoffStatus"],
  ].map(([file, name]) => {
    const url = new URL(
      `../../../../apps/api/src/modules/${file}`,
      import.meta.url,
    );
    const source = readFileSync(url, "utf8");
    const from = source.indexOf(`export function ${name}(`);
    const to = source.indexOf("\n}\n", from);
    if (from < 0 || to < 0) throw new Error(`The API's ${name} has moved`);
    return source.slice(from, to + 3);
  });
  const code = stripTypeScriptTypes(functions.join("\n"));
  return import(`data:text/javascript,${encodeURIComponent(code)}`);
})();

const refused = (status = 409) => ({
  status,
  reply: { error: { code: "VOICE_STAND_IN_REFUSED" } },
});
const same = (first, second) =>
  JSON.stringify(first) === JSON.stringify(second);

/**
 * Voice API stand-in for what processHandoff, PbxGateway and the admission
 * port send. It keeps one session and one queue item, moves them the way
 * voice-handoff.service.ts and voice-handoff-queue.service.ts do, and refuses a
 * request whose lease, attempt or proof does not fit. It answers requests and
 * starts none: `pbx-media-ack` is only ever a reply here.
 */
export function standInVoiceApi(sessionId, handoffId, now = () => 0) {
  const session = {
    owner: "ai",
    dialog: "ai_speaking",
    mode: "active",
    lease: 1,
    version: 4,
  };
  const item = {
    status: "none",
    handoffStatus: null,
    agent: null,
    attempts: 0,
    lastError: null,
    mediaAckAt: null,
    reboundLease: null, // Of a takeover from the AI, which can be given back.
  };
  const attempts = []; // Each reservation, with the proofs that it collected.
  const statuses = []; // What the API would tell others, whenever it changes.
  const requests = [];
  const failures = [];
  const unexpected = [];

  function move(status, changes = {}) {
    Object.assign(
      item,
      { status, handoffStatus: deriveHandoffStatus(status) },
      changes,
    );
    const published = resolvePublicHandoffStatus(item, {
      controlOwner: session.owner,
    });
    if (statuses.at(-1)?.status !== published)
      statuses.push({ atMs: now(), status: published });
  }
  const pass = (changes) =>
    Object.assign(session, { version: session.version + 1 }, changes);
  /** `returnToWaitingAi`: a takeover failed before its media was confirmed. */
  const backToAi = () =>
    pass({
      owner: "ai",
      dialog: "handoff_wait",
      mode: "handoff_wait",
      lease: session.lease + 1,
    });
  const waits = () =>
    (session.owner === "ai" && session.dialog === "handoff_wait") ||
    (session.owner === "coordinator" && session.dialog === "handoff_pending");
  const sessionView = () => ({
    voiceSessionId: sessionId,
    controlOwner: session.owner,
    dialogState: session.dialog,
    conversationMode: session.mode,
    mediaState: session.dialog === "closed" ? "ended" : "active",
    leaseEpoch: session.lease,
    routeProfileVersion: 7,
    resourceScopeId: "stand-in-scope",
    sessionVersion: session.version,
  });

  /** The attempt that a later poll of the Worker can find and give up. */
  function leftBehind() {
    const attempt = attempts.at(-1);
    const binding = {
      voiceSessionId: sessionId,
      handoffId,
      agentId: item.agent,
      expectedBridgeAttempt: item.attempts,
      leaseEpoch: session.lease,
    };
    if (item.status === "connected" && session.owner === "human")
      return {
        ...binding,
        state: "connected",
        sessionVersion: session.version,
        proof: attempt.completion,
      };
    if (item.status !== "bridging" || !waits() || !attempt.origin) return null;
    return attempt.prepared
      ? { ...binding, state: "prepared", ...attempt.prepared }
      : {
          ...binding,
          state: "originated",
          sessionVersion: attempt.reservation.expectedSessionVersion,
          proof: attempt.origin,
        };
  }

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
            carrierLegId: CALLER_LEG,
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
      if (!current) return [seg[2], refused()];
      // Nobody has claimed it, or an attempt is still on its way.
      if (item.status !== "assigned")
        return [seg[2], { reply: { reservation: null } }];
      if (!waits()) return [seg[2], refused()];
      item.attempts++;
      const reservation = {
        handoffId,
        voiceSessionId: sessionId,
        carrierChannelId: body?.carrierChannelId,
        agentChannelId: body?.agentChannelId,
        agentId: item.agent,
        endpointName: SEAT,
        expectedBridgeAttempt: item.attempts,
        expectedSessionVersion: session.version,
        leaseEpoch: session.lease,
      };
      attempts.push({
        number: item.attempts,
        reservation,
        origin: null,
        prepared: null,
        completion: null,
      });
      move("bridging", { lastError: null });
      return [seg[2], { reply: { reservation } }];
    }
    if (seg[2] === "pbx-handoff-recovery")
      return [
        seg[2],
        current ? { reply: { binding: leftBehind() } } : refused(),
      ];
    if (seg[2] === "pbx-handoff-carrier-close") {
      if (!current || body?.carrierLegId !== CALLER_LEG)
        return [seg[2], refused()];
      if (["none", "cancelled", "caller_dropped"].includes(item.status))
        return [seg[2], { reply: { sessionClosed: false } }];
      if (!waits()) return [seg[2], refused()];
      pass({ dialog: "closed", mode: "closed" });
      move("caller_dropped");
      return [seg[2], { reply: { sessionClosed: true } }];
    }
    const attempt = attempts.at(-1);
    if (seg[2] !== "handoffs" || seg[3] !== handoffId || !attempt)
      return [null, null];
    const { reservation } = attempt;
    const action = seg.slice(4).join("/");
    const proof = body?.proof;
    const sameAttempt =
      item.agent !== null &&
      body?.agentId === item.agent &&
      body?.expectedBridgeAttempt === item.attempts;
    if (action === "pbx-dial-origin") {
      const fits =
        current &&
        sameAttempt &&
        item.status === "bridging" &&
        waits() &&
        body.expectedSessionVersion === reservation.expectedSessionVersion &&
        proof?.carrierChannelId === reservation.carrierChannelId &&
        proof?.agentChannelId === reservation.agentChannelId &&
        proof?.endpointName === SEAT;
      if (fits) attempt.origin = proof;
      return [action, fits ? { reply: { recorded: true } } : refused()];
    }
    if (action === "pbx-dial-failure") {
      const error = `pbx_dial:${body?.reason}`;
      // The API takes the same report again without a second effect, and a
      // prepared bridge can only be given up with its own proof.
      const { originated } = body ?? {};
      const fits =
        current &&
        sameAttempt &&
        waits() &&
        body.carrierChannelId === reservation.carrierChannelId &&
        // One that a later poll found is named by what was recorded of it.
        (!originated ||
          (body.reason === "agent_ended" &&
            same(originated.proof, attempt.origin) &&
            originated.sessionVersion ===
              reservation.expectedSessionVersion)) &&
        (item.status === "bridging" ||
          (item.status === "unanswered" && item.lastError === error)) &&
        (attempt.prepared
          ? body.reason === "agent_ended" &&
            same(body.prepared, attempt.prepared)
          : !body.prepared);
      if (fits) {
        failures.push(body.reason);
        const takenOver =
          item.status === "bridging" && item.reboundLease === session.lease;
        if (takenOver) backToAi();
        move("unanswered", {
          lastError: error,
          ...(takenOver && { handoffStatus: "recovering" }),
        });
      }
      return [action, fits ? { reply: { status: "unanswered" } } : refused()];
    }
    if (action === "pbx-takeover") {
      if (
        !current ||
        !body?.agentId ||
        session.dialog === "closed" ||
        ["none", "cancelled", "caller_dropped", "unanswered"].includes(
          item.status,
        ) ||
        (item.status === "bridging" && item.agent !== body.agentId)
      )
        return [action, refused()];
      if (item.status !== "bridging") item.attempts++;
      pass({
        owner: "coordinator",
        dialog: "handoff_pending",
        mode: "connecting",
        lease: session.lease + 1,
      });
      move("bridging", {
        agent: body.agentId,
        handoffStatus: "connecting",
        reboundLease: session.lease,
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
            handoff: {
              bridgeAttempts: item.attempts,
              reboundLeaseEpoch: session.lease,
            },
          },
        },
      ];
    }
    const bound =
      current &&
      attempt.origin &&
      attempt.number === item.attempts &&
      sameAttempt &&
      proof?.carrierChannelId === reservation.carrierChannelId &&
      proof?.agentChannelId === attempt.origin.agentChannelId &&
      proof?.endpointName === SEAT &&
      Boolean(proof?.relayChannelId) &&
      Boolean(proof?.bridgeId);
    const completes =
      bound &&
      item.status === "bridging" &&
      session.owner === "coordinator" &&
      body.expectedSessionVersion === session.version;
    if (action === "pbx-completion-prepare") {
      if (completes)
        attempt.prepared = { proof, sessionVersion: session.version };
      return [action, completes ? { reply: { prepared: true } } : refused()];
    }
    if (action === "pbx-completion") {
      if (!completes || !same(attempt.prepared?.proof, proof))
        return [action, refused()];
      pass({
        owner: "human",
        dialog: "human_controlled",
        lease: session.lease + 1,
      });
      attempt.completion = proof;
      move("connected");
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
      item.status === "connected" &&
      sameAttempt &&
      same(proof, attempt.completion);
    if (action === "pbx-owner/verify") {
      const fits =
        owned && body.carrierChannelId === reservation.carrierChannelId;
      return [
        action,
        fits ? { reply: { sessionVersion: session.version } } : refused(),
      ];
    }
    if (action === "pbx-drop") {
      // One side left after the completion. Only the owner reports it.
      if (!owned || !["agent", "caller"].includes(body.leg))
        return [action, refused()];
      const agentLeft = body.leg === "agent";
      if (agentLeft) {
        // The caller waits for the next operator, with the AI if this one was
        // never heard. The completion moved the lease once since the takeover.
        const neverHeard =
          !item.mediaAckAt && item.reboundLease === session.lease - 1;
        if (neverHeard) backToAi();
        else
          pass({
            owner: "coordinator",
            dialog: "handoff_pending",
            lease: session.lease + 1,
          });
        move("queued", {
          agent: null,
          mediaAckAt: null,
          lastError: "agent_drop:callee_hangup",
          ...(neverHeard && { handoffStatus: "recovering" }),
        });
      } else {
        pass({ dialog: "closed", mode: "closed" });
        move("caller_dropped");
      }
      return [
        action,
        { reply: { redispatched: agentLeft, sessionClosed: !agentLeft } },
      ];
    }
    if (action === "pbx-media-ack") {
      const fits =
        current &&
        session.owner === "human" &&
        Object.keys(body ?? {}).join() === "mediaAckVersion" &&
        body.mediaAckVersion === 1;
      if (fits) {
        pass({ mode: "human" });
        move("connected", { mediaAckAt: new Date().toISOString() });
      }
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
                  bridgeAttempts: item.attempts,
                  assignedAgentId: item.agent,
                },
              },
            }
          : refused(),
      ];
    }
    return [null, null];
  }

  /** An operator claims the caller who waits. Without one nothing is dialed. */
  function claim() {
    move("queued", { agent: null });
    move("assigned", { agent: AGENT });
  }

  return {
    session,
    item,
    attempts,
    statuses,
    requests,
    failures,
    unexpected,
    claim,
    /** The caller's own `request_handoff` tool result moved the session. */
    handoffRequested() {
      pass({ dialog: "handoff_wait", mode: "handoff_wait" });
      claim();
    },
    /**
     * The caller's `cancel_handoff`, by the rule of `cancelHandoff`: it holds
     * while the seat rings, until the takeover has begun
     * (target-voice-dialogue-and-tool-contracts.md 8.2 and 8.3).
     */
    withdraw() {
      const queueStatus = item.status;
      if (
        session.owner !== "ai" ||
        session.dialog === "closed" ||
        ["connecting", "connected"].includes(item.handoffStatus)
      )
        return { accepted: false, queueStatus };
      pass({ dialog: "collecting", mode: "active" });
      move("cancelled", { agent: null });
      return { accepted: true, queueStatus };
    },
    /** @param by "worker", or "boundary" for a request that is sent again. */
    handle(url, init, by = "worker") {
      const method = init?.method ?? "GET";
      const path = new URL(String(url)).pathname.replace(
        /^.*\/callcenter\/voice\//u,
        "",
      );
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const atMs = now(); // Before anything that it changes.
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
      requests.push({ action, method, path, status, body, by, atMs });
      return { ...result, status };
    },
  };
}

/** A real PBX socket whose frames the observer sees before the Worker does. */
function observedSocket(socket, onMessage, onOpen) {
  const listeners = [];
  const deliver = (event) => {
    if (typeof event.data === "string") onMessage?.(event.data);
    for (const listener of listeners) listener(event);
  };
  socket.addEventListener("message", deliver);
  return {
    /** Hands the Worker one more message, the way the PBX would. */
    deliver: (data) => deliver({ data }),
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
    addEventListener(type, listener) {
      if (type === "message") return void listeners.push(listener);
      socket.addEventListener(type, (event) => {
        if (type === "open") onOpen?.();
        listener(event);
      });
    },
  };
}

/**
 * @param first Who hangs up after the talk: "caller" or "seat".
 * @param path What happens to the handoff, see PATHS.
 */
export function formalHandoff(
  boundary = nativeBoundary(),
  { first = "caller", path = "connected" } = {},
) {
  const plan = PATHS[path];
  let call;
  let options;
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
  const seatChannels = new Map(); // When the PBX made and ended each of them.
  const gatewayErrors = [];
  const firstSent = new Map(); // The Worker's first request of each kind.
  const inbound = []; // What the Worker's AI side got from the caller.
  let stream;
  let relay;
  let lateSaid; // What the AI said while it was shut out.
  let withdrawing;
  let withdrawal;
  // What the caller said and heard after the ACK, or with the AI after the
  // handoff had failed. That is no part of the case, so it is kept apart from
  // what the case played and heard.
  const stretches = new Map();
  let phase = { played: [], heard: [] };
  let apart = false;
  let talkClip;
  let callerLeftAtMs = null;

  const byWorker = (action) =>
    standIn.api.requests.filter(
      (request) => request.action === action && request.by === "worker",
    );
  const answeredBy = (action) =>
    byWorker(action).some(({ status }) => status < 300);
  const agentChannelId = () =>
    standIn.api?.attempts.at(-1)?.origin?.agentChannelId;
  const acknowledged = () => call?.seen("handoff_media_ack") ?? false;
  const drops = () =>
    byWorker("pbx-drop").map(({ body, status }) => ({
      leg: body.leg,
      accepted: status < 300,
    }));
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

  /** What the seat does each time that it rings. */
  async function pickUp(afterMs, nth) {
    await seat.until("ringing", 90_000, nth);
    if (plan.aiSpeaksMs) {
      apart = true; // It is no prompt of the case.
      sayAsAi({ ...AI_TONE, ms: plan.aiSpeaksMs });
    }
    if (afterMs === null) return;
    if (afterMs > 0) await pause(afterMs);
    pickUpNow();
  }
  function pickUpNow() {
    seat.answer(plan.seatSpeaksAtOnce ? SEAT_TONE : undefined);
  }

  /**
   * The link that carries the seat's audio breaks after the API has taken the
   * bridge as complete and before the Worker has connected the caller to it.
   * The seat is speaking into it, so a caller who was connected would hear it.
   * The AI speaks too: it is still shut out until the seat has been taken down.
   */
  async function breakRelay() {
    await eventually(() => relay.seat_spoke, 1000);
    relay.broken_at_ms = call.clock.now();
    relay.socket.close();
    await within(relay.ended, 5000, "end of the relay's media link");
    lateSaid = sayAsAi(LATE_AI);
  }

  async function createPeer(given) {
    options = given;
    const { app, ariConfig, wsBaseUrl, sessionId, clock } = options;
    seat = boundary.startSeat(clock, options.directory);
    await seat.until("listening");
    for (const [i, afterMs] of plan.answersAfterMs.entries())
      pickUp(afterMs, i + 1).catch(() => {}); // Never called. The steps say so.
    standIn.api = standInVoiceApi(sessionId, handoffId, clock.now);
    const api = new VoiceApiClient(
      {
        baseUrl: "http://voice-api.stand-in/api",
        async fetchImpl(url, init) {
          const action = new URL(String(url)).pathname.split("/").at(-1);
          if (!firstSent.has(action)) firstSent.set(action, { url, init });
          if (
            path === "relay_lost" &&
            String(url).endsWith("/pbx-owner/verify") &&
            !relay.broken_at_ms
          )
            await breakRelay();
          return send(url, init);
        },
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
          atMs: clock.now(),
        });
        return response;
      },
    });
    const admissionPort = {
      async admitCall(admission) {
        const result = await api.admitPbxCall(admission);
        return {
          sessionId: result.sessionId,
          carrierLegId: result.carrierLegId,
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
      const mediaLinks = sockets.filter((other) => other.includes("/media/"));
      sockets.push(url);
      const socket = boundary.webSocket(url);
      if (!new URL(url).pathname.endsWith("/events")) {
        // The caller's own link is the first one. Each later one is a relay's.
        if (mediaLinks.length > 0) {
          const { promise: ended, resolve } = Promise.withResolvers();
          socket.addEventListener("close", resolve);
          relay = { socket, ended, seat_spoke: false, broken_at_ms: null };
          socket.addEventListener("message", ({ data }) => {
            if (typeof data !== "string")
              relay.seat_spoke ||= isLoud(Buffer.from(data));
          });
        }
        return socket;
      }
      // The only event connection of this application name: the Worker's. The
      // observer reads its raw messages instead of opening a second one.
      stream = observedSocket(
        socket,
        (message) => {
          events.push(message);
          options.onEvent(message);
          const { type, channel } = JSON.parse(message);
          if (channel?.name?.startsWith(`PJSIP/${SEAT}-`)) {
            const { id } = channel;
            if (!seatChannels.has(id))
              seatChannels.set(id, { id, from_ms: clock.now(), to_ms: null });
            if (["StasisEnd", "ChannelDestroyed"].includes(type))
              seatChannels.get(id).to_ms ??= clock.now();
          }
          if (type === "StasisEnd" && channel?.id === carrierId) {
            callerLeftAtMs ??= clock.now();
            left.resolve();
          }
        },
        () => opened.resolve(),
      );
      return stream;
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
    gateway.on("audio.inbound", ({ chunk }) => {
      options.hear({ data: chunk });
      inbound.push(Buffer.from(chunk));
    });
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

  const send = (url, init, by) =>
    options.voiceApi(url, { ...init, ...standIn.api.handle(url, init, by) });

  /** AI audio takes the way of the prompt that the caller did hear before. */
  function sayAsAi({ hz, ms }) {
    const said = {
      hz,
      ms,
      requestedAtMs: options.clock.now(),
      transmitted: 0,
      discarded: 0,
    };
    gateway.sendAudio(
      options.sessionId,
      tone(hz, ms),
      () => said.transmitted++,
      () => said.discarded++,
    );
    return said;
  }

  /** What is played and heard from here on belongs to a step of its own. */
  function nextPhase() {
    apart = true;
    phase = { played: [], heard: [] };
    return phase;
  }

  async function callerSays(ua, clip) {
    const { played } = phase;
    ua.play({ transcoded_sha256: clip.sha256, overlays: [] });
    await eventually(() => played.length > 0, clip.ms + 5000);
    await pause(SETTLE_MS);
  }

  /** Late AI audio, while nobody else speaks until it would be over. */
  async function lateAi() {
    const late = sayAsAi(LATE_AI);
    await pause(LATE_AI.ms + SETTLE_MS);
    late.quietUntilMs = call.clock.now();
    return late;
  }

  /**
   * One after the other, so that each sound on a line has one possible source.
   * A step that does not happen is left for the judgement to find.
   */
  async function talk(ua, clip) {
    const { played, heard } = nextPhase();
    const late = await lateAi();
    await callerSays(ua, clip);
    // Something heard before the seat speaks must not cut the seat's turn.
    const before = heard.length;
    seat.play(SEAT_TONE);
    await seat.until("played", SEAT_TONE.ms + 5000).catch(() => {});
    await eventually(() => heard.length > before, 3 * SETTLE_MS);
    if (first === "seat") await seatLeaves();
    return {
      late_ai: late,
      caller_played: played,
      caller_heard: heard,
      caller_still_there: !call.seen("sip_bye"),
    };
  }

  /** The AI and the caller say one thing each, and each may only hear the other. */
  async function withAi(ua, clip) {
    const { played, heard } = nextPhase();
    const said = sayAsAi(AI_TONE);
    await eventually(() => heard.length > 0, AI_TONE.ms + 3000);
    if (!ua) return { ai_said: said, caller_heard: heard };
    const from = inbound.length;
    await callerSays(ua, clip);
    const pcm = decodeUlaw(Buffer.concat(inbound.slice(from)));
    return {
      ai_said: said,
      caller_heard: heard,
      caller_played: played,
      ai_heard: keepRecording(options.directory, "ai-heard.wav", pcm),
    };
  }

  /** The caller says and does nothing while the Worker deals with it. */
  async function seatLeaves() {
    seat.hangup();
    await seat.until("ended");
    const { atMs } = seat.frames.find(({ type }) => type === "ended");
    await eventually(() => drops().length > 0, 8000);
    await pause(atMs + CALLER_STAYS_MS + SETTLE_MS - call.clock.now());
  }

  async function withdraw() {
    await seat.until("ringing", 60_000);
    await pause(plan.withdrawnAfterMs);
    withdrawal = {
      at_ms: call.clock.now(),
      seat_answered_before: seat.seen("answered"),
      seat_ended_before: seat.seen("ended"),
      ...standIn.api.withdraw(),
    };
    if (plan.answersWithdrawal) pickUpNow();
    await call.tool("cancel_handoff", {
      handoff_ref: handoffId,
      status: "cancelled",
    });
  }

  /** A seat that is still there is for the judgement to find. */
  const seatEnded = (ms = 5000) => seat.until("ended", ms).catch(() => {});

  /** What nobody of the first attempt may still say about the second one. */
  async function lateFromFirstAttempt() {
    const [{ origin }] = standIn.api.attempts;
    const { channel, application, timestamp } = events
      .map((message) => JSON.parse(message))
      .findLast((event) => event.channel?.id === origin.agentChannelId);
    const late = { at_ms: call.clock.now(), agent_channel_id: channel.id };
    stream.deliver(
      JSON.stringify({
        type: "ChannelStateChange",
        application,
        timestamp,
        channel: { ...channel, state: "Up" },
      }),
    );
    late.replies = [];
    for (const action of ["pbx-dial-origin", "pbx-dial-failure"]) {
      const { url, init } = firstSent.get(action);
      const { status } = await send(url, init, "boundary");
      late.replies.push({ action, status });
    }
    return late;
  }

  /** What happens on each path until the caller hangs up. */
  const failing = {
    async no_answer(ua, clip) {
      await eventually(() => answeredBy("pbx-dial-failure"), 10_000);
      await seatEnded();
      return {
        in_call: await call.inventory(),
        with_ai: await withAi(ua, clip),
      };
    },
    async second_attempt(ua, clip) {
      const attempt = await failing.no_answer(ua, clip);
      attempt.over_at_ms = call.clock.now();
      standIn.api.claim();
      await seat.until("ringing", 10_000, 2).catch(() => {});
      if (seat.seen("ringing", 2)) attempt.late = await lateFromFirstAttempt();
      await eventually(acknowledged, 10_000);
      return attempt;
    },
    // The case has waited for an ACK in vain, for more than one poll.
    async relay_lost(ua, clip) {
      await eventually(() => drops().length > 0, 10_000);
      await seatEnded();
      if (lateSaid) {
        // A false ACK stops the case at once, before that audio would be over.
        const over = lateSaid.requestedAtMs + LATE_AI.ms + SETTLE_MS;
        await pause(Math.max(0, over - call.clock.now()));
        lateSaid.quietUntilMs = call.clock.now();
      }
      return {
        in_call: await call.inventory(),
        late_ai: lateSaid,
        caller_heard: phase.heard,
        with_ai: await withAi(ua, clip),
      };
    },
    async withdrawn(ua, clip) {
      await withdrawing;
      const with_ai = await withAi(ua, clip);
      // A seat that rings on is waited for, to know for how long it did.
      await seatEnded(
        plan.answersWithdrawal ? 5000 : (WORKER_RING_SECONDS + 5) * 1000,
      );
      await pause(SETTLE_MS); // For what the Worker reports about it.
      return {
        with_ai,
        in_call: await call.inventory(),
        // Taking the seat down must not have taken the caller's line with it.
        with_ai_afterwards: await withAi(),
      };
    },
  };
  failing.withdrawn_answered = failing.withdrawn;

  const self = {
    first,
    path,
    prompts: { utt_h08_01: 450 },
    handoff: {
      queueId: "stand-in-queue",
      ringTimeoutMs: WORKER_RING_SECONDS * 1000,
    },
    caseStepMs: plan.caseStepMs,
    verify: {
      handoff: { expectedOutcome: plan.expectedOutcome ?? "connected" },
    },
    createPeer,
    async ready(peer, _api, context) {
      call = context;
      if (plan.withdrawnAfterMs) {
        withdrawing = withdraw();
        withdrawing.catch(() => {}); // `finish` reports it.
      }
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
    /** Takes a frame of the caller UA that is no part of the case. */
    overheard(frame) {
      if (frame.type === "played" && frame.sha256 === talkClip) {
        const { sha256, startedAtMs, atMs } = frame;
        phase.played.push({ sha256, startedAtMs, endedAtMs: atMs });
        return true;
      }
      if (frame.type === "speech_started" && (apart || acknowledged()))
        stretches.set(frame.id, frame.atMs);
      const startedAtMs = stretches.get(frame.id);
      if (startedAtMs === undefined) return false;
      if (frame.type === "speech_ended")
        phase.heard.push({
          ...frame.audio,
          startedAtMs,
          endedAtMs: frame.atMs,
        });
      return true;
    },
    /**
     * After the case stopped. The Worker still owns every resource.
     * @param clip `{ sha256, ms }` of a corpus clip for the caller to say.
     * Without it nobody talks and nobody but the caller hangs up.
     */
    async finish(ua, clip) {
      await dialing;
      if (!clip) return facts();
      talkClip = clip.sha256;
      const failure = await failing[path]?.(ua, clip);
      const talked = acknowledged() ? await talk(ua, clip) : undefined;
      return {
        ...facts(),
        ...(failure && { failure }),
        ...(talked && { talk: talked }),
      };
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
      if (seen.talk || seen.failure) {
        // The Worker tells the API that the caller has left.
        await eventually(
          () =>
            answeredBy("pbx-handoff-carrier-close") ||
            drops().some(({ leg }) => leg === "caller"),
          8000,
        );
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
      const completion = byWorker("pbx-completion").find(
        ({ status }) => status < 300,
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
    /** Everything that the Worker asked of the API and the PBX about a seat. */
    conduct() {
      const wanted =
        /^pbx-(dial|takeover|completion|owner|media|drop|handoff-carrier)/u;
      return {
        handoffId,
        reports: standIn.api.requests
          .filter(({ action, by }) => by === "worker" && wanted.test(action))
          .map(({ action, status, atMs, body }) => ({
            action,
            accepted: status < 300,
            atMs,
            attempt: body.expectedBridgeAttempt ?? null,
            reason: body.reason ?? body.leg ?? null,
          })),
        statuses: standIn.api.statuses,
        callerLeftAtMs,
        seatChannels: [...seatChannels.values()],
        // The Worker reports no failure while the PBX still knows the channel.
        seatRequests: ari
          .filter(({ path }) =>
            seatChannels.has(path.split("?")[0].split("/")[3]),
          )
          .map(({ method, path, status, atMs }) => ({
            method,
            action: path.split("?")[0].split("/")[4] ?? null,
            status,
            atMs,
          })),
        relayBrokenAtMs: relay?.broken_at_ms ?? null,
        withdrawal: withdrawal ?? null,
      };
    },
  };
  return self;
}

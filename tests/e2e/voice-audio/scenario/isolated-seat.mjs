import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  AriHttpClient,
  PbxAgentLegs,
  VoiceApiClient,
} from "./formal-worker.mjs";

// VA-H08 against a real isolated seat UA, as scripts for isolated-call.mjs.
//
// - `seatCall` dials the seat with one originate request. The formal gateway
//   does not dial this way. It shows that the seat UA and the observation in
//   call-source.mjs work, and nothing about the product's handoff.
// - `formalHandoff` dials it as PbxGateway does: create the channel, record its
//   origin, then /dial. It reports how far the Worker's own code got.
//
// The Voice API replies are stand-ins. There is none for `pbx-media-ack`: only
// the formal Worker may report that ACK, and a made-up one would be an injected
// success. A seat UA is never a human agent.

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

function startSeat(clock) {
  const script = fileURLToPath(new URL("seat_ua.py", import.meta.url));
  const child = spawn("python3", ["-B", script], {
    stdio: ["pipe", "pipe", "pipe"],
  });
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
    const { at_us: atUs, ...frame } = JSON.parse(text);
    frames.push({ ...frame, atMs: clock.fromMonotonicUs(atUs) });
    for (const { type, resolve } of waiting)
      if (type === frame.type) resolve(frame);
  });
  return {
    frames,
    seen: (type) => frames.some((frame) => frame.type === type),
    async until(type) {
      if (this.seen(type)) return;
      const { promise, resolve } = Promise.withResolvers();
      waiting.push({ type, resolve });
      await within(promise, 10_000, `"${type}" from the seat UA`);
    },
    answer: () => child.stdin.write("answer\n"),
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
    observe: (event) => self.legs?.observe(event),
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
      self.legs = new PbxAgentLegs(ari, call.app);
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
      legs: self.legs,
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

export const formalHandoff = () =>
  script("connected", async (line) => {
    const { legs, call, seat, signal, reservation, agentChannelId } = line;
    const reached = new Set();
    const dialed = legs.dial(
      call.sessionId,
      call.carrierId,
      reservation.endpointName,
      () => true,
      signal,
      RING_SECONDS,
      {
        channelId: agentChannelId,
        async recordOrigin(origin) {
          const recorded = await line.recordOrigin(origin);
          if (recorded) reached.add("origin_recorded");
          return recorded;
        },
      },
    );
    const rang = seat.until("ringing").then(
      () => seat.answer(),
      () => {}, // The seat was never called. The steps below say so.
    );
    const { status, leg } = await dialed;
    if (line.accepted.some((request) => request.endsWith("/dial")))
      reached.add("dial_accepted");
    if (seat.seen("ringing")) reached.add("seat_rang");
    if (leg) {
      reached.add("seat_answered");
      if (await legs.prepareBridge(leg, "ulaw", signal))
        reached.add("seat_bridge_prepared");
    }
    await legs.cancelSession(call.sessionId);
    if (seat.seen("ringing")) await rang;
    // This driver has no PbxGateway, so it cannot reach the last step itself.
    if (call.seen("handoff_media_ack")) reached.add("media_ack");
    return {
      dial: "formal",
      dial_status: status,
      reached: STEPS.filter((step) => reached.has(step)),
      missing: STEPS.find((step) => !reached.has(step)) ?? null,
    };
  });

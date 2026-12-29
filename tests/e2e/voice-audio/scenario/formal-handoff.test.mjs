import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createCallSource, createRunClock } from "./call-source.mjs";
import { AriHttpClient, PbxGateway, VoiceApiClient } from "./formal-worker.mjs";
import { formalReply } from "./formal-wire.mjs";
import { formalHandoff } from "./isolated-seat.mjs";
import {
  decodeUlaw,
  isLoud,
  reportCall,
  reportFailedCall,
  tone,
} from "./seat-audio.mjs";
import { compileCase, indexPlaybackAssets } from "./timeline.mjs";
import {
  executeAndVerifyCase,
  verifyHandoffLifecycle,
} from "./verification.mjs";

// Offline. The formal PbxGateway, StasisCallController, PbxAgentLegs,
// AriHttpClient, VoiceApiClient and attachPbxHandoffWorker run, loaded from
// their source by formal-worker.mjs, and so do the script's own formalHandoff,
// createCallSource and the VA-H08 verification. Only three edges are stand-ins:
// the ARI HTTP replies (and the PBX behind them), the ARI and media
// WebSockets, and the Voice API replies. The seat UA is a stand-in too, and
// nothing here is a hosted call or a human agent.
//
// The PBX stand-in keeps the order seen on Asterisk 22.12.0: a server-mode
// WebSocket channel enters Stasis only after its media client has connected, and
// it ends with that client's connection. A later DELETE of it gets a 404.

const APP = "media-spike";
const SESSION = "stand-in";
const CALL_ID = "formal-handoff@scenario";
const CARRIER = "carrier-1";
const CARRIER_ENDPOINT = "spike-endpoint";
const LINE = "http://voice-api.stand-in/api/callcenter/voice";
const hashId = (domain, value) =>
  createHash("sha256").update(`${domain}\0${value}`).digest("hex");

// ---- the PBX ---------------------------------------------------------------

function socket(url) {
  const listeners = new Map();
  const self = {
    url,
    sent: [],
    closes: 0,
    send(data) {
      self.sent.push(data);
      if (typeof data === "string") self.onText?.(data);
      else self.onAudio?.(Buffer.from(data));
    },
    close() {
      if (self.closes++ > 0) return;
      self.onClose?.();
      setImmediate(() =>
        listeners.get("close")?.forEach((listen) => listen({})),
      );
    },
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    open: () => listeners.get("open")?.forEach((listen) => listen({})),
    receive: (data) =>
      listeners.get("message")?.forEach((listen) => listen({ data })),
  };
  return self;
}

/**
 * @param seat "answers", "no_answer" or "silent": what the seat does once the
 * PBX dials it. "rings" leaves that to the seat, for as long as `ringMs` says,
 * which has one entry for each time that the PBX calls it.
 * @param relay "after_media_connect" (Asterisk's order) or "never".
 */
function createPbx({
  seat = "answers",
  relay = "after_media_connect",
  ringMs = [],
} = {}) {
  // The whole call has this one clock. A time of another clock is a millisecond
  // off after rounding, and the judge compares what came first.
  const clock = createRunClock();
  const timeline = [];
  const requests = []; // { by, method, path }
  const byes = []; // [from, to, when], as the SIP legs would show them
  const legs = []; // Each INVITE to a seat that rings, and how it ended
  const bridges = new Map();
  const channels = new Map();
  const sockets = [];
  let callerGone = false;
  let relayArgs = [];
  let eventSocket;
  const api = {};

  const carrier = {
    id: CARRIER,
    name: `PJSIP/${CARRIER_ENDPOINT}-00000001`,
    creationtime: "2026-05-01T12:00:00Z",
    protocol_id: CALL_ID,
  };
  const event = (fields) =>
    eventSocket.receive(
      JSON.stringify({
        application: APP,
        timestamp: "2026-12-24T00:00:00.000+0000",
        ...fields,
      }),
    );
  const channelOf = (id) => (id === CARRIER ? carrier : channels.get(id));

  /** A seat that rings until it picks up, or the ring time is over. */
  function ring(agent) {
    const leg = {
      id: agent.id,
      invitedAtMs: clock.now(),
      rangAtMs: clock.now(),
      answeredAtMs: null,
      endedAtMs: null,
      ended: null,
    };
    legs.push(leg);
    leg.timer = setTimeout(
      () => endLeg(agent, "cancelled", 19),
      ringMs[legs.length - 1],
    );
    api.seatDialed(() => {
      if (leg.ended || leg.answeredAtMs) return false;
      clearTimeout(leg.timer);
      leg.answeredAtMs = clock.now();
      agent.state = "Up";
      // Before any timer that is due as well, like the Worker's next look at the
      // call: the seat has picked up first, however late this process is.
      queueMicrotask(() =>
        event({ type: "ChannelStateChange", channel: { ...agent } }),
      );
      return true;
    });
  }
  function endLeg(agent, ended, cause = 16) {
    const leg = legs.find(({ id }) => id === agent.id);
    if (!leg || leg.ended) return;
    clearTimeout(leg.timer);
    Object.assign(leg, { ended, endedAtMs: clock.now() });
    channels.delete(agent.id);
    api.seatEnded?.();
    // Whoever ended it, the Worker reads the first of these.
    for (const type of ["ChannelDestroyed", "StasisEnd"])
      event({ type, channel: agent, cause });
  }

  function http(by) {
    return async (input, init = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      const path = url.pathname.replace("/ari", "");
      const query = url.searchParams;
      const done = () => new Response(null, { status: 204 });
      requests.push({ by, method, path: `${path}${url.search}` });
      if (method === "DELETE") {
        const [, kind, id] = path.split("/");
        if (kind === "channels" && !channelOf(id))
          return new Response(null, { status: 404 });
        if (kind === "bridges") bridges.delete(id);
        else {
          // Asterisk ends the SIP dialog of a seat channel it hangs up.
          const channel = channels.get(id);
          if (channel?.name.startsWith("PJSIP/seat")) {
            const leg = legs.find((each) => each.id === id);
            if (leg && leg.answeredAtMs === null) endLeg(channel, "cancelled");
            else {
              byes.push(["pbx", "seat", clock.now()]);
              if (leg) endLeg(channel, "pbx_bye");
              else api.seatEnded?.();
            }
          }
          channels.delete(id);
        }
        timeline.push(`${by} deletes ${id}`);
        return done();
      }
      if (path === "/bridges" && method === "POST") {
        const id = query.get("bridgeId");
        bridges.set(id, new Set());
        return Response.json({ id, bridge_type: "mixing" });
      }
      if (path.endsWith("/addChannel")) {
        const id = path.split("/")[2];
        for (const channel of query.get("channel").split(",")) {
          bridges.get(id)?.add(channel);
          timeline.push(`${channel} joins ${id}`);
          event({
            type: "ChannelEnteredBridge",
            channel: channelOf(channel),
            bridge: { id },
          });
        }
        return done();
      }
      if (path.startsWith("/bridges/") && method === "GET") {
        const id = path.split("/")[2];
        return bridges.has(id)
          ? Response.json({
              id,
              bridge_type: "mixing",
              channels: [...bridges.get(id)],
            })
          : new Response(null, { status: 404 });
      }
      if (path === "/channels/externalMedia") {
        const data = query.get("data");
        const id = query.get("channelId") ?? "carrier-media-channel";
        const relayChannel = data !== SESSION;
        const connection = relayChannel ? "agent-relay" : "carrier-media";
        const channel = {
          id,
          name: `WebSocket/${connection}/${relayChannel ? 2 : 1}`,
          creationtime: "2026-05-01T12:00:02Z",
          channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: connection },
        };
        channels.set(id, channel);
        if (relayChannel) relayArgs = [data];
        return Response.json(channel);
      }
      if (method === "POST" && path === "/channels/create") {
        const endpoint = query.get("endpoint");
        const channel = {
          id: query.get("channelId"),
          name: `${endpoint}-00000002`,
          creationtime: "2026-05-01T12:00:01Z",
          state: "Down",
        };
        channels.set(channel.id, channel);
        timeline.push("seat channel created");
        event({
          type: "StasisStart",
          channel,
          args: query.get("appArgs").split(","),
        });
        return Response.json(channel);
      }
      if (method === "POST" && path.endsWith("/dial")) {
        const agent = channels.get(path.split("/")[2]);
        timeline.push("seat dialed");
        setImmediate(() => {
          if (seat === "rings") {
            ring(agent);
          } else if (seat !== "no_answer") {
            api.seatDialed(() => {
              if (seat !== "answers") return false;
              agent.state = "Up";
              setImmediate(() =>
                event({ type: "ChannelStateChange", channel: { ...agent } }),
              );
              return true;
            });
          } else {
            event({ type: "ChannelDestroyed", channel: agent, cause: 19 });
          }
        });
        return done();
      }
      if (method === "GET" && path.startsWith("/channels/")) {
        const channel = channelOf(path.split("/")[2]);
        return channel && !(channel === carrier && callerGone)
          ? Response.json({ state: "Up", ...channel })
          : new Response(null, { status: 404 });
      }
      return done(); // answer, variable
    };
  }

  function webSocket(url) {
    const { pathname } = new URL(url);
    const made = socket(url);
    sockets.push(made);
    if (pathname === "/ari/events") {
      // Asterisk drops the older connection of an application name.
      if (eventSocket)
        eventSocket.receive(
          JSON.stringify({ type: "ApplicationReplaced", application: APP }),
        );
      eventSocket = made;
      setImmediate(() => made.open());
      return made;
    }
    const connection = pathname.replace("/media/", "");
    const isRelay = connection === "agent-relay";
    // What the Worker sends into a leg is what that party hears.
    const hearer = isRelay ? "seat" : "caller";
    made.onAudio = (bytes) => api.heard?.(hearer, bytes);
    made.onText = (text) => {
      if (text === "FLUSH_MEDIA") api.flushed?.(hearer);
    };
    made.onClose = () => {
      for (const [id, { name }] of channels)
        if (name.startsWith(`WebSocket/${connection}/`)) channels.delete(id);
    };
    setImmediate(() => {
      made.open();
      timeline.push(`${connection} socket opened`);
      made.receive(
        `MEDIA_START ${Object.entries({
          connection_id: connection,
          channel: `WebSocket/${connection}/${isRelay ? 2 : 1}`,
          channel_id: "1798052089.1",
          format: "ulaw",
          optimal_frame_size: "160",
          ptime: "20",
          passthrough: "false",
          unbuffered: "false",
        })
          .map(([name, value]) => `${name}:${value}`)
          .join(" ")}`,
      );
      if (!isRelay)
        event({
          type: "StasisStart",
          channel: channels.get("carrier-media-channel"),
          args: [SESSION],
        });
      else if (relay === "after_media_connect") {
        timeline.push("relay StasisStart");
        event({
          type: "StasisStart",
          channel: [...channels.values()].find(
            ({ name }) => name === "WebSocket/agent-relay/2",
          ),
          args: relayArgs,
        });
      }
    });
    return made;
  }

  return {
    clock,
    seatMode: seat,
    onSeatDialed(listener) {
      api.seatDialed = listener;
    },
    onSeatEnded(listener) {
      api.seatEnded = listener;
    },
    /** `listener(party, bytes)` for all audio that the Worker sends. */
    onHeard(listener) {
      api.heard = listener;
    },
    /** `listener(party)` when the Worker throws away what is not played yet. */
    onFlushed(listener) {
      api.flushed = listener;
    },
    /** The same view that isolated-call.mjs reads over ARI. */
    inventory: () => ({
      channels: [...(callerGone ? [] : [carrier]), ...channels.values()].map(
        ({ id, name, state = "Up" }) => ({
          name,
          state,
          caller: id === CARRIER,
        }),
      ),
      bridges: [...bridges.values()].map(({ size }) => size),
    }),
    /** What a party says reaches the Worker as 20 ms frames on its own leg. */
    says(party, bytes) {
      const leg = party === "seat" ? "agent-relay" : "carrier-media";
      const media = sockets.findLast(({ url }) => url.endsWith(leg));
      if (!media || media.closes > 0) return;
      for (let at = 0; at < bytes.length; at += 160)
        media.receive(bytes.subarray(at, at + 160));
    },
    seatHangsUp() {
      const [agent] = [...channels.values()].filter(({ name }) =>
        name.startsWith("PJSIP/seat"),
      );
      byes.push(["seat", "pbx", clock.now()]);
      channels.delete(agent.id);
      for (const type of ["StasisEnd", "ChannelDestroyed"])
        event({ type, channel: agent, cause: 16 });
    },
    timeline,
    requests,
    byes,
    legs,
    sockets,
    bridges,
    channels,
    http,
    webSocket,
    event,
    callerArrives: () =>
      event({ type: "StasisStart", channel: carrier, args: ["caller"] }),
    callerHangsUp() {
      callerGone = true;
      byes.push(["caller", "pbx", clock.now()]);
      event({ type: "StasisEnd", channel: carrier });
    },
    ofKind: (kind) => sockets.filter(({ url }) => url.includes(kind)),
  };
}

// ---- the call --------------------------------------------------------------

const testIndex = indexPlaybackAssets(
  compileCase("VA-H08")
    .steps.filter((step) => step.turn_id)
    .map(({ turn_id }) => ({
      case_id: "VA-H08",
      turn_id,
      partition: "dev_tuning",
      source_type: "synthetic_tts",
      utterance_id: `test-${turn_id}`,
      original: { sha256: `original-${turn_id}` },
      transcoded: { sha256: `ulaw-${turn_id}` },
    })),
);

/** The seat UA's side of the boundary. It answers when told to. */
function fakeSeat(clock) {
  const frames = [];
  const waiting = [];
  const emit = (type) => {
    const frame = { type, atMs: clock.now() };
    frames.push(frame);
    for (const entry of [...waiting])
      if (entry.type === type) entry.resolve(frame);
  };
  setImmediate(() => emit("listening"));
  const self = {
    frames,
    seen: (type, nth = 1) =>
      frames.filter((frame) => frame.type === type).length >= nth,
    async until(type, ms = 10_000, nth = 1) {
      while (!self.seen(type, nth)) await self.next(type, ms);
    },
    async next(type, ms) {
      const { promise, resolve, reject } = Promise.withResolvers();
      waiting.push({ type, resolve });
      const timer = setTimeout(() => reject(new Error(`No ${type}`)), ms);
      timer.unref();
      await promise.finally(() => clearTimeout(timer));
    },
    answer(tone) {
      if (!self.pick?.()) return;
      emit("answered");
      if (tone) self.play(tone);
    },
    ring: () => emit("ringing"),
    end() {
      self.keep?.();
      emit("ended");
    },
    close: async () => ({ code: 0 }),
  };
  return self;
}

/**
 * Runs the formal-handoff script as isolated-call.mjs runs it, with the stand
 * edges above. `voiceApiEdge` can delay or refuse the Voice API's replies.
 */
async function run({
  pbx = createPbx(),
  voiceApiEdge,
  afterHandoffAsked,
  timeoutMs = 20_000,
  first,
  path,
  directory,
  observedRingMs,
} = {}) {
  const { clock } = pbx;
  let seat;
  const edges = {
    fetch: pbx.http("worker"),
    webSocket: pbx.webSocket,
    startSeat(seatClock) {
      seat = fakeSeat(seatClock);
      pbx.onSeatEnded(() => seat.end());
      // The seat rings once the PBX has dialed it, as a UA does on an INVITE.
      // A seat that does not answer never gets the INVITE through: the PBX
      // destroys the channel with cause 19, so its UA neither rings nor answers.
      pbx.onSeatDialed((pick) => {
        seat.pick = pick;
        seat.ring();
      });
      return seat;
    },
  };
  const script = formalHandoff(edges, { first, path });
  // A real seat rings for 20 s. The stand-in PBX is not that patient. The
  // observer reads its limit when the Worker reserves the next call of the seat.
  if (observedRingMs)
    Object.defineProperty(script.handoff, "ringTimeoutMs", {
      get: () => observedRingMs[pbx.legs.length],
    });
  const controller = new AbortController();
  const ua = { hangups: 0, dialed: Promise.withResolvers() };
  const line = createCallSource({
    caseId: "VA-H08",
    playbackIndex: testIndex,
    callId: CALL_ID,
    hashId,
    clock,
    ua: {
      dial: (callId) => ua.dialed.resolve(callId),
      play: () => {},
      hangup: () => ua.hangups++,
    },
    handoff: script.handoff,
    selectTurn: ({ audio }) => ({
      turnId: audio.prompts,
      reason: "test prompt",
    }),
  });
  const voiceRequests = [];
  const voiceApi = line.observeFetch(async (url, init) => {
    voiceRequests.push(String(url));
    const edge = await voiceApiEdge?.(url, init);
    return edge ?? formalReply(init.reply, init.status);
  });
  const api = (path, body, reply) =>
    voiceApi(`${LINE}/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
      reply,
    });
  const tool = (name, data) =>
    api(
      `sessions/${SESSION}/tool-executions`,
      {
        toolCall: { name, args: {} },
        trustedContext: { providerCallId: `stand-in-${name}` },
      },
      { outcome: "ok", data },
    );

  const rawEvents = [];
  const peer = await script.createPeer({
    app: APP,
    directory,
    ariConfig: {
      baseUrl: "http://ari.invalid",
      ariUsername: APP,
      ariPassword: "stand-in-password",
    },
    wsBaseUrl: "ws://ari.invalid",
    sessionId: SESSION,
    clock,
    voiceApi,
    onEvent(message) {
      rawEvents.push(message);
      line.observeAri(message);
    },
    tone: (hz, ms) => (path ? tone(hz, ms) : new Uint8Array(ms * 8)),
    hear: () => {},
  });
  const done = executeAndVerifyCase(
    {
      caseId: "VA-H08",
      playbackIndex: testIndex,
      callIdHash: line.callIdHash,
      source: line.source,
      send: line.send,
      clock,
      timeoutMs,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
    },
    script.verify,
  );
  await ua.dialed.promise;
  line.observeUa({ type: "calling", callId: CALL_ID, atMs: clock.now() });
  pbx.callerArrives();
  const { carrierId, left } = await peer.answer();
  line.observeUa({ type: "answered", status: 200, atMs: clock.now() });
  line.observeUa({
    type: "rtp",
    direction: "ua_to_pbx_rtp",
    atMs: clock.now(),
  });
  line.observeProvider({
    event_type: "provider_connected",
    provider: "openai",
    connection_sha256: "0".repeat(64),
  });
  await script.ready(peer, api, {
    app: APP,
    carrierId,
    clock,
    inventory: async () => pbx.inventory(),
    seen: (type) => line.recording().some((entry) => entry.type === type),
    sessionId: SESSION,
    tool,
    voiceApi,
  });
  // The caller hears the 450 Hz prompt and answers it.
  line.observeUa({
    type: "rtp",
    direction: "pbx_to_ua_rtp",
    atMs: clock.now(),
  });
  line.observeUa({ type: "speech_started", id: 1, atMs: clock.now() });
  await new Promise((resolve) => setTimeout(resolve, 20));
  line.observeUa({
    type: "speech_ended",
    id: 1,
    atMs: clock.now(),
    audio: { sha256: "heard-1", prompts: "utt_h08_01" },
  });
  script.callerSpoke(peer);
  await afterHandoffAsked?.({ pbx, seat: () => seat, line });

  /** @param leaves The number of things that a broken Worker leaves behind. */
  const finish = async (caller, clip, leaves = 0) => {
    if (!path) controller.abort();
    const { execution, verification } = await done;
    const seen = await script.finish(caller, clip);
    pbx.callerHangsUp();
    await left;
    const live = () => [
      ...pbx.channels.keys(),
      ...pbx.bridges.keys(),
      ...pbx
        .ofKind("/media/")
        .filter((s) => s.closes === 0)
        .map((s) => s.url),
    ];
    await waitFor(
      () => live().length === 0,
      "the clean-up of the Worker",
      leaves > 0 ? 1000 : 5000,
    ).catch(() => {});
    assert.equal(live().length, leaves, `left by the Worker: ${live()}`);
    const closed = await script.closed(seen);
    await peer.release();
    return { execution, verification, seat: closed };
  };
  return {
    voiceRequests,
    pbx,
    seat: () => seat,
    line,
    rawEvents,
    finish,
    script,
    clock,
  };
}

const waitFor = async (condition, what, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
// ---- what the Worker sent ---------------------------------------------------

const handoffVerdict = ({ handoff }) => ({
  passed: handoff.passed,
  state: handoff.observedState,
  human: handoff.humanServiceCredit.countsAsHumanService,
});

/** The case ended with every requested ACK check, and the step after it. */
function stopsAtTwoWay({ execution }) {
  assert.equal(execution.gaps[0]?.event_ref, "evt_h08_two_way");
}

// ---- tests ------------------------------------------------------------------

test("the script transfers through PbxGateway and the handoff Worker, not PbxAgentLegs", () => {
  const seatSource = readFileSync(
    new URL("isolated-seat.mjs", import.meta.url),
    "utf8",
  );
  const formal = seatSource.slice(
    seatSource.indexOf("// ---- The formal handoff"),
  );
  assert.ok(formal.length > 1000);
  // No path of the formal section dials, bridges, cleans or acknowledges.
  for (const forbidden of [
    "PbxAgentLegs",
    "prepareBridge",
    "cancelSession",
    "originateHandoffChannel",
    "hangupChannel",
    "recordPbxMediaAck",
  ])
    assert.equal(formal.includes(forbidden), false, forbidden);
  assert.equal(seatSource.includes("PbxAgentLegs"), false);
  // Its only AriHttpClient is the Worker's own, built for the gateway.
  assert.equal(formal.match(/new AriHttpClient\(/gu).length, 1);
  // The only `pbx-media-ack` strings are the stand-in's check of a request and
  // the observation of its reply, never a request of the script's.
  const code = formal
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/u.test(line));
  for (const line of code.filter((l) => l.includes("pbx-media-ack")))
    assert.match(line, /action === |answeredBy\(/u);
  for (const required of [
    "new PbxGateway(",
    "attachPbxHandoffWorker(gateway, api)",
    "gateway.start()",
  ])
    assert.ok(formal.includes(required), required);
  const callSource = readFileSync(
    new URL("isolated-call.mjs", import.meta.url),
    "utf8",
  );
  // The other seven calls keep their stand-in peer. Only these two are formal.
  assert.match(
    callSource,
    /call\(\s*"formal-handoff",\s*"VA-H08",\s*formalHandoff\(\)\s*\)/u,
  );
  assert.match(
    callSource,
    /call\(\s*"formal-handoff-seat-hangs-up",\s*"VA-H08",\s*formalHandoff\(nativeBoundary\(\), \{ first: "seat" \}\),\s*\)/u,
  );
  // The third place makes the five handoffs that have to fail, one for each path.
  assert.equal(callSource.match(/formalHandoff\(/gu).length, 3);
  assert.match(
    callSource,
    /call\(name, "VA-H08", formalHandoff\(nativeBoundary\(\), \{ path \}\)\)/u,
  );
  assert.match(callSource, /process\.exitCode = 3/u);
  const runner = readFileSync(
    new URL("run-isolated.sh", import.meta.url),
    "utf8",
  );
  assert.match(runner, /status != 0 && status != 3/u);
  assert.match(runner, /status == 3/u);
  // The package is checked by the one pin that follows the module list, before
  // it is unpacked. The runner has no other check and no digest of its own.
  const check =
    'python3 -B tests/e2e/voice-audio/asterisk/isolated/verify_pbx.py /drts-pbx.tar.gz >"$evidence/pbx-package.json"';
  assert.equal(runner.split(check).length, 2);
  assert.ok(runner.indexOf(check) < runner.indexOf("tar -xzf"));
  assert.doesNotMatch(runner, /verify_capture|[0-9a-f]{64}/u);
  // That check reads the build's lock, so the container needs it as well.
  const [, lock] = /^LOCK = ROOT \/ "(.+)"$/mu.exec(
    readFileSync(
      new URL("../asterisk/isolated/verify_pbx.py", import.meta.url),
      "utf8",
    ),
  );
  const [, checkout] = /git sparse-checkout set ((?:.*\\\n)*.*)\n/u.exec(
    runner,
  );
  assert.ok(
    checkout.split(/[\s\\]+/u).some((path) => lock.startsWith(`${path}/`)),
    `${lock} is not in the sparse checkout`,
  );
});

test(
  "the formal Worker takes the call from admission to the media ACK",
  { timeout: 60_000 },
  async () => {
    const run1 = await run();
    await waitFor(
      () =>
        run1.line.recording().some(({ type }) => type === "handoff_media_ack"),
      "handoff_media_ack",
      12000,
    );
    const { execution, verification, seat } = await run1.finish();

    // Every step is reached by code of the Worker.
    assert.deepEqual(seat.reached, [
      "origin_recorded",
      "dial_accepted",
      "seat_rang",
      "seat_answered",
      "seat_bridge_prepared",
      "media_ack",
    ]);
    assert.equal(seat.missing, null);
    assert.deepEqual(seat.unexpected_requests, []);
    assert.deepEqual(seat.gateway_errors, []);
    const { timeline } = run1.pbx;
    assert.ok(
      timeline.indexOf("relay StasisStart") >
        timeline.indexOf("agent-relay socket opened") &&
        timeline.indexOf("agent-relay socket opened") >= 0,
      timeline.join(),
    );
    // VA-H08 still stops at the two-way step, and a valid ACK is no human.
    stopsAtTwoWay({ execution });
    assert.equal(execution.reason, "unsupported_event_ref");
    assert.deepEqual(handoffVerdict(verification), {
      passed: true,
      state: "connected",
      human: false,
    });
    assert.deepEqual(execution.rejections, []);
    assert.equal(run1.line.diagnostics().failure, null);
  },
);

test(
  "pbx-media-ack comes only from the Worker's VoiceApiClient call in processHandoff",
  { timeout: 60_000 },
  async () => {
    const stacks = [];
    const original = VoiceApiClient.prototype.recordPbxMediaAck;
    VoiceApiClient.prototype.recordPbxMediaAck = function (...args) {
      stacks.push(new Error("ack").stack);
      return original.apply(this, args);
    };
    try {
      const sent = [];
      const run1 = await run({
        voiceApiEdge(url, init) {
          if (String(url).endsWith("/pbx-media-ack"))
            sent.push({
              body: JSON.parse(String(init.body)),
              stack: stacks.length,
            });
        },
      });
      await waitFor(() => sent.length > 0, "the ACK request");
      const { seat } = await run1.finish();
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].body, { mediaAckVersion: 1 });
      // The request left through VoiceApiClient, called by processHandoff.
      assert.equal(stacks.length, 1);
      assert.match(stacks[0], /pbx-handoff-worker\.ts/u);
      assert.doesNotMatch(stacks[0], /isolated-seat\.mjs/u);
      assert.ok(seat.reached.includes("media_ack"));
    } finally {
      VoiceApiClient.prototype.recordPbxMediaAck = original;
    }
  },
);

test(
  "there is one ARI event connection, and the observer reads its raw messages",
  { timeout: 60_000 },
  async () => {
    const run1 = await run();
    await waitFor(
      () =>
        run1.line.recording().some(({ type }) => type === "handoff_media_ack"),
      "handoff_media_ack",
    );
    const { seat } = await run1.finish();
    assert.equal(seat.ari_event_connections, 1);
    assert.equal(run1.pbx.ofKind("/ari/events").length, 1);
    // The observer saw this connection's messages, byte for byte, in order.
    assert.ok(run1.rawEvents.length > 5);
    const delivered = run1.pbx.ofKind("/ari/events")[0];
    assert.ok(delivered);
    const types = run1.rawEvents.map((message) => JSON.parse(message).type);
    assert.ok(types.includes("StasisStart") && types.includes("StasisEnd"));
    assert.equal(types.includes("ApplicationReplaced"), false);
    assert.equal(run1.line.diagnostics().failure, null);
    // The bridge and the seat's answer were read from that same connection.
    assert.ok(types.includes("ChannelEnteredBridge"));
    assert.ok(run1.line.recording().some(({ type }) => type === "bridge_join"));
    assert.ok(
      run1.line.recording().some(({ type }) => type === "handoff_connected"),
    );
  },
);

test("a second event connection for the application is reported as a replaced stream", async () => {
  const pbx = createPbx();
  const first = pbx.webSocket("ws://ari.invalid/ari/events?app=media-spike");
  pbx.webSocket("ws://ari.invalid/ari/events?app=media-spike");
  const seen = [];
  first.addEventListener("message", ({ data }) => seen.push(JSON.parse(data)));
  // The listener was added after the replacement notice, so look at the PBX
  // itself: a second connection is a different socket and sends the notice.
  assert.equal(pbx.ofKind("/ari/events").length, 2);
  const line = createCallSource({
    caseId: "VA-H08",
    playbackIndex: testIndex,
    callId: CALL_ID,
    hashId,
    clock: createRunClock(),
    ua: { dial() {}, play() {}, hangup() {} },
    handoff: { queueId: "q", ringTimeoutMs: 20_000 },
  });
  line.observeAri(JSON.stringify({ type: "ApplicationReplaced" }));
  assert.equal(line.diagnostics().failure, "ari_stream_replaced");
});

test(
  "the Worker cleans the seat, relay, bridges and sockets, and the test can tell who did",
  { timeout: 60_000 },
  async () => {
    const run1 = await run();
    await waitFor(
      () =>
        run1.line.recording().some(({ type }) => type === "handoff_media_ack"),
      "handoff_media_ack",
    );
    const { seat } = await run1.finish();
    const agent = seat.agent_channel_id;
    const deletes = run1.pbx.requests.filter(
      ({ method }) => method === "DELETE",
    );
    assert.ok(deletes.length >= 3);
    assert.ok(deletes.every(({ by }) => by === "worker"));
    for (const resource of [
      agent,
      ...seat.cleanup.created.map((r) => r.split(":")[1]),
    ])
      assert.ok(
        deletes.some(({ path }) => path.endsWith(`/${resource}`)),
        `${resource} was not cleaned`,
      );
    assert.deepEqual(seat.cleanup.left_behind, []);
    // The relay ended with its media socket, before the Worker's DELETE.
    const [relay, ...others] = seat.cleanup.already_gone;
    assert.deepEqual(others, []);
    assert.ok(relay?.startsWith("channel:") && !relay.endsWith(agent));
    assert.ok(
      seat.cleanup.created.some((resource) => resource.startsWith("bridge:")),
    );
    // Every WebSocket the Worker opened was closed by it.
    assert.ok(run1.pbx.sockets.length >= 3);
    for (const made of run1.pbx.sockets) assert.ok(made.closes > 0, made.url);
    assert.equal(run1.pbx.channels.has(agent), false);
  },
);

test("a clean-up by the script would show as the script's", async () => {
  const pbx = createPbx();
  const scriptSide = pbx.http("script");
  const workerSide = pbx.http("worker");
  await scriptSide("http://ari.invalid/ari/channels/seat-1", {
    method: "DELETE",
  });
  await workerSide("http://ari.invalid/ari/channels/relay-1", {
    method: "DELETE",
  });
  const by = (who) =>
    pbx.requests
      .filter((request) => request.by === who)
      .map(({ path }) => path);
  assert.deepEqual(by("script"), ["/channels/seat-1"]);
  assert.deepEqual(by("worker"), ["/channels/relay-1"]);
});

// ---- the talk after the ACK ------------------------------------------------

const assetRoot = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const { transcoded } = JSON.parse(
  readFileSync(new URL("manifest.json", assetRoot), "utf8"),
).utterances.find(({ turn_id }) => turn_id === "utt_c04_01");
const clipBytes = readFileSync(new URL(transcoded.location, assetRoot));
const clip = {
  sha256: transcoded.sha256,
  ms: transcoded.duration_ms,
  pcm: decodeUlaw(clipBytes),
};

/** A private directory that the test removes again. */
function privateDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "formal-talk-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/**
 * Lets both UAs talk and keeps what each heard. The audio itself goes through
 * the formal PbxGateway: what a party hears is what the Worker sent to its leg.
 *
 * @param deaf The party that the PBX sends no audio to.
 * @param echo The PBX returns each party its own audio and nothing else.
 * @param paced The PBX plays 20 ms of the Worker's audio every 20 ms, and
 * forgets the rest when the Worker says so. Without it all is played at once.
 */
function letThemTalk(t, run1, directory, { deaf, echo, paced } = {}) {
  const { pbx, clock, script, line } = run1;
  function keep(name, frames) {
    const pcm = Buffer.concat(frames.map((frame) => Buffer.from(frame.buffer)));
    const path = join(directory, name);
    const file = Buffer.concat([Buffer.alloc(44), pcm]); // Header and samples.
    writeFileSync(path, file, { flag: "wx" });
    return { path, sha256: createHash("sha256").update(file).digest("hex") };
  }
  const deliver = (frame) => script.overheard(frame) || line.observeUa(frame);
  const rtp = { toSeat: [], toCaller: [], fromSeat: [], fromCaller: [] };
  let id = 1; // The prompt before the handoff was the first stretch.
  let stretch;
  function hears(party, bytes) {
    if (party === deaf) return;
    const leg = party === "seat" ? rtp.toSeat : rtp.toCaller;
    for (let at = 0; at < bytes.length; at += 160) {
      const pcm = decodeUlaw(bytes.subarray(at, at + 160));
      leg.push({ atMs: clock.now(), pcm });
      if (party === "seat" || !isLoud(bytes.subarray(at, at + 160))) continue;
      if (!stretch) {
        stretch = { id: ++id, frames: [] };
        deliver({ type: "speech_started", id, atMs: clock.now() });
      }
      stretch.frames.push(pcm);
    }
    if (!stretch) return;
    stretch.quietTicks = 0;
    if (paced) return;
    clearTimeout(stretch.timer);
    stretch.timer = setTimeout(endStretch, 30);
  }
  function endStretch() {
    const audio = keep(`heard-${stretch.id}.wav`, stretch.frames);
    const ended = { type: "speech_ended", id: stretch.id, audio };
    stretch = undefined;
    deliver({ ...ended, atMs: clock.now() });
  }
  const waiting = { seat: [], caller: [] };
  if (paced) {
    // A stretch is over after 200 ms of quiet. They are counted in packets: when
    // this process stops for a while, nothing is played and no quiet goes by.
    const timer = setInterval(() => {
      for (const party of ["seat", "caller"]) {
        const frame = waiting[party].shift();
        if (frame) hears(party, frame);
      }
      if (stretch && ++stretch.quietTicks > 10) endStretch();
    }, 20);
    t.after(() => clearInterval(timer));
    pbx.onFlushed((party) => (waiting[party].length = 0));
  }
  pbx.onHeard((party, bytes) => {
    if (!paced) return hears(party, bytes);
    for (let at = 0; at < bytes.length; at += 160)
      waiting[party].push(Buffer.from(bytes.subarray(at, at + 160)));
  });
  const says = (party, bytes) =>
    echo ? hears(party, bytes) : pbx.says(party, bytes);

  const caller = {
    play({ transcoded_sha256: sha256, overlays }) {
      assert.deepEqual([sha256, overlays], [clip.sha256, []]);
      const startedAtMs = clock.now();
      says("caller", clipBytes);
      deliver({ type: "played", sha256, startedAtMs, atMs: clock.now() });
    },
  };
  const seat = run1.seat();
  seat.play = async ({ hz, ms }) => {
    const bytes = tone(hz, ms);
    if (!paced) says("seat", bytes);
    for (let at = 0; paced && at < bytes.length; at += 160) {
      if (pbx.legs.at(-1)?.ended) return;
      const frame = bytes.subarray(at, at + 160);
      rtp.fromSeat.push({ atMs: clock.now(), pcm: decodeUlaw(frame) });
      says("seat", frame);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    seat.frames.push({ type: "played", hz, atMs: clock.now() });
  };
  seat.keep = () => {
    if (!seat.seen("answered")) return;
    const frames = rtp.toSeat.map(({ pcm }) => pcm);
    seat.frames.push({ type: "recorded", ...keep("seat-heard.wav", frames) });
    delete seat.keep;
  };
  seat.hangup = () => {
    pbx.seatHangsUp();
    seat.end();
  };
  return { caller, rtp };
}

/** One call with both UAs talking, and its report. */
async function talkingCall(t, { first = "caller", deaf, echo } = {}) {
  const directory = privateDirectory(t);
  const run1 = await run({ first });
  const { pbx, script, line } = run1;
  await waitFor(
    () => line.recording().some(({ type }) => type === "handoff_media_ack"),
    "handoff_media_ack",
  );
  const { caller, rtp } = letThemTalk(t, run1, directory, { deaf, echo });

  const result = await run1.finish(caller, clip);
  const report = reportCall({
    first,
    seat: result.seat,
    attempt: script.attempt(),
    recording: line.recording(),
    hashId,
    clip,
    rtp,
    byes: pbx.byes.map(([from, to, atMs]) => {
      return { atMs, from, to, answered: true };
    }),
    remaining: { channels: pbx.channels.size, bridges: pbx.bridges.size },
  });
  // Whatever was heard, the case did not get past its two-way step, nothing of
  // the talk is in the case's own record, and no human served anybody.
  stopsAtTwoWay(result);
  assert.equal(result.execution.reason, "unsupported_event_ref");
  assert.deepEqual(handoffVerdict(result.verification), {
    passed: true,
    state: "connected",
    human: false,
  });
  assert.equal(result.seat.missing, null);
  assert.deepEqual(line.diagnostics().played, []);
  assert.equal(line.diagnostics().turnChoices.length, 1);
  assert.equal(result.seat.ari_event_connections, 1);
  assert.deepEqual(result.seat.unexpected_requests, []);
  assert.deepEqual(result.seat.cleanup.left_behind, []);
  assert.equal(report.human_agents, 0);
  assert.equal(report.seat, "simulator");
  assert.equal(report.voice_api, "stand_in");
  return { ...result, report, run: run1 };
}

// Preserve the original strict threshold of more than 100 of 142 frames.
function hasCallerCoverage(received, frames) {
  return (
    Number.isSafeInteger(frames) &&
    frames > 0 &&
    Number.isSafeInteger(received) &&
    received * 142 > frames * 100
  );
}

test("the C04 caller packet threshold scales with whole 20 ms frames", () => {
  assert.equal(hasCallerCoverage(100, 142), false);
  assert.equal(hasCallerCoverage(101, 142), true);
  assert.equal(hasCallerCoverage(57, 81), false);
  assert.equal(hasCallerCoverage(58, 81), true);
  assert.equal(hasCallerCoverage(58, 80.5), false);
  assert.equal(hasCallerCoverage(57.5, 81), false);
  assert.equal(hasCallerCoverage(0, 0), false);
});

describe(
  "after the ACK, through the formal gateway",
  {
    concurrency: true,
  },
  () => {
    test("both hear each other, and the seat gets the caller's BYE", async (t) => {
      const { report, seat, run: run1 } = await talkingCall(t);
      assert.deepEqual(report.audio.reasons, []);
      assert.deepEqual(report.connection_reasons, []);
      assert.deepEqual(report.hangup.reasons, []);
      assert.equal(report.passed, true);
      assert.equal(report.audio.agentToCallerPackets, 75);
      const heardPackets = report.audio.callerToAgentPackets;
      const frames = clip.ms / 20;
      assert.equal(clipBytes.length, frames * 160);
      assert.ok(hasCallerCoverage(heardPackets, frames), String(heardPackets));
      // The late AI audio was handed to the Worker, and the Worker dropped it.
      assert.equal(seat.talk.late_ai.transmitted, 0);
      assert.equal(seat.talk.late_ai.discarded, 1);
      // The identifiers are those of the attempt that got the ACK.
      const ack = run1.line
        .recording()
        .find(({ type }) => type === "handoff_media_ack");
      assert.equal(report.attempt_id_hash, ack.attemptIdHash);
      assert.equal(report.connection.leaseIdHash, ack.leaseIdHash);
      assert.equal(
        report.connection.agentChannelIdHash,
        hashId("channel", seat.agent_channel_id),
      );
      assert.deepEqual(report.hangup.drops, [
        { leg: "caller", accepted: true },
      ]);
    });

    test("the caller stays when the seat hangs up, and that is reported once", async (t) => {
      const {
        report,
        seat,
        run: run1,
      } = await talkingCall(t, { first: "seat" });
      assert.deepEqual(report.audio.reasons, []);
      assert.deepEqual(report.connection_reasons, []);
      assert.deepEqual(report.hangup.reasons, []);
      assert.equal(report.passed, true);
      assert.equal(seat.talk.caller_still_there, true);
      assert.deepEqual(report.hangup.drops, [{ leg: "agent", accepted: true }]);
      const sent = run1.voiceRequests.filter((url) =>
        url.endsWith("/pbx-drop"),
      );
      assert.equal(sent.length, 1);
    });

    test("an ACK with audio in one direction only is refused", async (t) => {
      const { report } = await talkingCall(t, { deaf: "caller" });
      assert.deepEqual(report.audio.reasons, [
        "caller_did_not_hear_seat",
        "no_agent_to_caller_packets",
      ]);
      assert.deepEqual(report.connection_reasons, [
        "connection.agentToCallerPackets:invalid_integer",
      ]);
      assert.equal(report.passed, false);
    });

    test("an ACK where each party hears only itself is refused", async (t) => {
      const { report } = await talkingCall(t, { echo: true });
      assert.deepEqual(report.audio.reasons, [
        "seat_did_not_hear_caller",
        "no_caller_to_agent_packets",
        "seat_heard_itself",
        "caller_did_not_hear_seat",
        "no_agent_to_caller_packets",
        "caller_heard_itself",
      ]);
      assert.equal(report.passed, false);
    });
  },
);

test("late AI audio is found when the gateway lets it through", async (t) => {
  const original = PbxGateway.prototype.sendAudio;
  PbxGateway.prototype.sendAudio = function (sessionId, chunk, sent, lost) {
    const connection = this.sessionToConnection.get(sessionId);
    return this.mediaSockets.get(connection).sendAudio(chunk, sent, lost);
  };
  t.after(() => (PbxGateway.prototype.sendAudio = original));
  const { report, seat } = await talkingCall(t);
  assert.equal(seat.talk.late_ai.transmitted, 1);
  assert.deepEqual(report.audio.reasons, [
    "caller_heard_late_ai",
    "sound_in_quiet_window",
  ]);
  assert.equal(report.passed, false);
});

// ---- cases that must not produce an ACK ------------------------------------

async function refusedCase(options, until) {
  const run1 = await run(options);
  await waitFor(() => until(run1), "the case's end state", 30_000);
  const result = await run1.finish();
  const { seat, verification } = result;
  assert.equal(seat.reached.includes("media_ack"), false);
  assert.equal(
    run1.line.recording().some(({ type }) => type === "handoff_media_ack"),
    false,
  );
  assert.equal(
    run1.voiceRequests.some((url) => url.endsWith("/pbx-media-ack")),
    false,
  );
  assert.equal(verification.handoff.passed, false);
  assert.equal(
    verification.handoff.humanServiceCredit.countsAsHumanService,
    false,
  );
  return { ...result, run: run1 };
}
test(
  "a seat that does not answer produces no ACK",
  { timeout: 60_000 },
  async () => {
    const { seat } = await refusedCase(
      { pbx: createPbx({ seat: "no_answer" }) },
      (run1) =>
        run1.pbx.timeline.includes("seat dialed") &&
        run1.line.diagnostics().dialFailures.length >= 0 &&
        run1.pbx.requests.length > 0 &&
        run1.pbx.timeline.filter((entry) => entry.startsWith("worker deletes"))
          .length > 0,
    );
    assert.equal(seat.reached.includes("seat_answered"), false);
    assert.equal(seat.dial_status, "no_answer");
  },
);

test(
  "a caller who hangs up first produces no ACK",
  { timeout: 60_000 },
  async () => {
    const { seat } = await refusedCase(
      {
        pbx: createPbx({ seat: "silent" }),
        afterHandoffAsked: async ({ pbx }) => {
          await waitFor(
            () => pbx.timeline.includes("seat dialed"),
            "the seat dialed",
          );
          pbx.callerHangsUp();
        },
      },
      (run1) =>
        run1.pbx.timeline.some((entry) => entry.startsWith("worker deletes")),
    );
    assert.equal(seat.reached.includes("seat_bridge_prepared"), false);
    assert.deepEqual(
      seat.cleanup.left_behind.filter((id) => id.startsWith("channel:")),
      [],
    );
  },
);

test(
  "an answered seat whose lease runs out produces no ACK",
  { timeout: 60_000 },
  async () => {
    const stalled = Promise.withResolvers();
    const { seat } = await refusedCase(
      {
        // The API never answers the takeover, so the 10 s lease decides.
        voiceApiEdge: (url) =>
          String(url).endsWith("/pbx-takeover") ? stalled.promise : undefined,
      },
      (run1) =>
        run1.pbx.requests.some(
          ({ by, method, path }) =>
            by === "worker" &&
            method === "DELETE" &&
            path.includes("/channels/") &&
            run1.pbx.timeline.includes("seat dialed"),
        ),
    );
    stalled.resolve();
    assert.ok(seat.reached.includes("seat_answered"));
    assert.equal(seat.reached.includes("seat_bridge_prepared"), false);
  },
);

test(
  "a relay that never enters Stasis stops before the bridge is prepared",
  { timeout: 60_000 },
  async () => {
    const { seat } = await refusedCase(
      { pbx: createPbx({ relay: "never" }) },
      (run1) =>
        run1.pbx.requests.some(
          ({ method, path }) =>
            method === "DELETE" &&
            path.includes("/channels/") &&
            run1.pbx.timeline.includes("agent-relay socket opened"),
        ),
    );
    assert.ok(seat.reached.includes("seat_answered"));
    assert.equal(seat.missing, "seat_bridge_prepared");
  },
);

test(
  "a relay whose owner check is refused is not activated and gets no ACK",
  { timeout: 60_000 },
  async () => {
    const { seat } = await refusedCase(
      {
        voiceApiEdge: (url) =>
          String(url).endsWith("/pbx-owner/verify")
            ? Response.json(
                { error: { code: "VOICE_REFUSED" } },
                { status: 409 },
              )
            : undefined,
      },
      (run1) =>
        run1.pbx.requests.filter(({ method }) => method === "DELETE").length >
        2,
    );
    assert.ok(seat.reached.includes("seat_bridge_prepared"));
    assert.equal(seat.missing, "media_ack");
  },
);

// ---- a handoff that fails --------------------------------------------------

const { cases } = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/voice-customer-service/cases-86.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const effectsOf = (caseId) =>
  cases.find(({ case_id }) => case_id === caseId).expected_effects;

/**
 * How long the PBX lets the seat ring, for each call of it. The Worker's own
 * limit is 20 s. It is short only where nobody picks up and the test waits for
 * the end of it. A seat that is picked up has to get its media ACK within the
 * same limit, and judging another call can stop this process for a second. So
 * the limit of such a seat is far away.
 */
const RING_MS = {
  no_answer: [2500],
  second_attempt: [2500, 10_000],
  relay_lost: [10_000],
  withdrawn: [60_000],
  withdrawn_answered: [10_000],
};

/** One formal call on a failing path, judged the way isolated-call.mjs does. */
async function failingCall(t, path, { leaves, watch } = {}) {
  const directory = privateDirectory(t);
  const ringMs = RING_MS[path];
  const pbx = createPbx({ seat: "rings", ringMs });
  watch?.(pbx);
  const run1 = await run({
    path,
    directory,
    timeoutMs: path === "relay_lost" ? 4000 : 15_000,
    observedRingMs: path.startsWith("withdrawn") ? undefined : ringMs,
    pbx,
  });
  const { script, line } = run1;
  const { caller, rtp } = letThemTalk(t, run1, directory, { paced: true });
  const result = await run1.finish(caller, clip, leaves);
  const wire = {
    rtp,
    byes: pbx.byes.map(([from, to, atMs]) => {
      return { atMs, from, to, answered: true };
    }),
    legs: pbx.legs.map((leg) => ({
      invitedAtMs: leg.invitedAtMs,
      rangAtMs: leg.rangAtMs,
      answeredAtMs: leg.answeredAtMs,
      endedAtMs: leg.endedAtMs,
      ended: leg.ended,
    })),
    remaining: { channels: pbx.channels.size, bridges: pbx.bridges.size },
  };
  const conduct = script.conduct();
  const recording = line.recording();
  const first = hashId("handoff_attempt", `${conduct.handoffId}/1`);
  const connected =
    result.seat.talk &&
    reportCall({
      first: "caller",
      seat: result.seat,
      attempt: script.attempt(),
      recording: recording.filter((event) => event.attemptIdHash !== first),
      hashId,
      clip,
      ...wire,
    });
  if (connected)
    connected.bridge_attempt = script.attempt().completion?.bridgeAttempt;
  const report = reportFailedCall({
    path,
    seat: result.seat,
    conduct,
    clip,
    ...wire,
    effectsOf,
    connected,
  });
  assert.equal(report.human_agents, 0);
  assert.equal(result.seat.ari_event_connections, 1);
  assert.deepEqual(result.seat.unexpected_requests, []);
  return { ...result, report, connected, conduct, recording, run: run1 };
}

const reportsOf = ({ conduct }, action) =>
  conduct.reports.filter((report) => report.action === action);
/** The parts of cases-86.json that were not so in this call. */
const differs = ({ report }) =>
  report.expectations
    .filter(({ met }) => met === false)
    .map(({ case_id, effect }) => `${case_id}.${effect}`);

describe(
  "a handoff that does not connect, through the formal gateway",
  { concurrency: true },
  () => {
    test("nobody answers: reported once, and the caller is still with the AI", async (t) => {
      const run1 = await failingCall(t, "no_answer");
      const { report, seat, recording } = run1;
      assert.deepEqual(report.reasons, []);
      assert.equal(run1.execution.reason, "no_answer");
      assert.deepEqual(handoffVerdict(run1.verification), {
        passed: true,
        state: "expired",
        human: false,
      });
      assert.deepEqual(
        run1.conduct.reports.map(({ action, accepted, reason }) => [
          action,
          accepted,
          reason,
        ]),
        [
          ["pbx-dial-origin", true, null],
          ["pbx-dial-failure", true, "no_answer"],
          ["pbx-handoff-carrier-close", true, null],
        ],
      );
      assert.equal(report.rtp_packets_to_seat, 0);
      assert.equal(seat.dial_status, "no_answer");
      assert.equal(
        recording.some(({ type }) => type === "handoff_media_ack"),
        false,
      );
      assert.deepEqual(differs(run1), []);
    });

    test("called again: the second attempt gets the ACK, and the first one no more", async (t) => {
      const run1 = await failingCall(t, "second_attempt");
      const { report, connected, conduct, seat, recording } = run1;
      assert.deepEqual(report.reasons, []);
      assert.equal(run1.execution.reason, "no_answer");
      const { audio, connection_reasons, hangup } = connected;
      assert.deepEqual(
        [...audio.reasons, ...connection_reasons, ...hangup.reasons],
        [],
      );
      assert.equal(connected.bridge_attempt, 2);
      const attemptHash = (number) =>
        hashId("handoff_attempt", `${conduct.handoffId}/${number}`);
      assert.equal(connected.attempt_id_hash, attemptHash(2));
      const second = verifyHandoffLifecycle({
        events: recording,
        callIdHash: recording[0].callIdHash,
        attemptIdHash: attemptHash(2),
        expectedOutcome: "connected",
        caseId: "VA-H08",
      });
      assert.deepEqual(
        [second.passed, second.observedState, second.reasons],
        [true, "connected", []],
      );
      // An "Up" of the first channel and both of its requests came late.
      assert.deepEqual(
        seat.failure.late.replies.map(({ status }) => status),
        [409, 409],
      );
      assert.deepEqual(
        recording
          .filter(({ type }) =>
            ["handoff_connected", "handoff_media_ack"].includes(type),
          )
          .map(({ attemptIdHash }) => attemptIdHash),
        [attemptHash(2), attemptHash(2)],
      );
      assert.deepEqual(differs(run1), []);
    });

    test("VA-H07: a relay that breaks after the completion gets no ACK, and the AI comes back", async (t) => {
      const run1 = await failingCall(t, "relay_lost");
      const { report, conduct, seat, recording } = run1;
      assert.deepEqual(report.reasons, []);
      assert.equal(run1.execution.reason, "event_timeout");
      assert.equal(run1.verification.handoff.passed, false);
      assert.equal(seat.missing, "media_ack");
      const [completion] = reportsOf(run1, "pbx-completion");
      const [drop, ...others] = reportsOf(run1, "pbx-drop");
      assert.ok(completion.accepted && drop.accepted);
      assert.ok(completion.atMs <= conduct.relayBrokenAtMs);
      assert.ok(conduct.relayBrokenAtMs <= drop.atMs);
      assert.deepEqual([drop.reason, others], ["agent", []]);
      // The owner check itself was accepted. Only the media had gone.
      assert.equal(reportsOf(run1, "pbx-owner/verify")[0].accepted, true);
      assert.equal(
        recording.some(({ type }) => type === "handoff_media_ack"),
        false,
      );
      assert.deepEqual(
        [seat.failure.late_ai.transmitted, seat.failure.late_ai.discarded],
        [0, 1],
      );
      assert.deepEqual(
        conduct.statuses
          .filter(({ atMs }) => atMs >= drop.atMs)
          .map(({ status }) => status),
        ["recovering"],
      );
      assert.deepEqual(differs(run1), []);
    });

    test("withdrawn while it rings: the seat stops long before the ring time is over", async (t) => {
      const run1 = await failingCall(t, "withdrawn");
      const { report, conduct } = run1;
      assert.deepEqual(report.reasons, []);
      assert.equal(run1.execution.reason, "handoff_withdrawn");
      assert.deepEqual(handoffVerdict(run1.verification), {
        passed: true,
        state: "cancelled",
        human: false,
      });
      assert.equal(conduct.withdrawal.queueStatus, "bridging");
      assert.ok(report.withdrawal_to_leg_end_seconds >= 0);
      // Nothing that the Worker still says about the old attempt counts.
      const about = ["pbx-dial-failure", "pbx-takeover", "pbx-drop"];
      assert.deepEqual(
        about.flatMap((action) =>
          reportsOf(run1, action).filter(({ accepted }) => accepted),
        ),
        [],
      );
      assert.deepEqual(differs(run1), []);
    });

    test("withdrawn and then picked up: the takeover is refused and nobody is heard", async (t) => {
      const run1 = await failingCall(t, "withdrawn_answered");
      const { report } = run1;
      assert.deepEqual(report.reasons, []);
      assert.equal(run1.execution.reason, "handoff_withdrawn");
      assert.deepEqual(
        reportsOf(run1, "pbx-takeover").map(({ accepted }) => accepted),
        [false],
      );
      assert.equal(report.seat_legs[0].ended, "pbx_bye");
      assert.deepEqual(differs(run1), []);
    });
  },
);

// A formal class that is broken on purpose, for the length of one call.
describe("a Worker that fails in the wrong way is found", () => {
  function broken(t, { prototype }, method, replace) {
    const original = prototype[method];
    prototype[method] = replace(original);
    t.after(() => (prototype[method] = original));
  }

  test("a failure that is reported twice", async (t) => {
    broken(t, VoiceApiClient, "reportPbxDialFailure", (original) => {
      return async function (...args) {
        await original.apply(this, args);
        return original.apply(this, args);
      };
    });
    const run1 = await failingCall(t, "no_answer");
    // The API takes the same report again, so only the count can tell.
    assert.deepEqual(
      reportsOf(run1, "pbx-dial-failure").map(({ accepted }) => accepted),
      [true, true],
    );
    assert.deepEqual(run1.report.reasons, ["failure_not_reported_once"]);
  });

  test("an old seat leg that is kept", async (t) => {
    let made;
    broken(t, AriHttpClient, "hangupChannel", (original) => {
      return async function (channelId, ...args) {
        if (channelId === made.legs[0].id) return;
        return original.call(this, channelId, ...args);
      };
    });
    const run1 = await failingCall(t, "withdrawn_answered", {
      leaves: 1,
      watch: (pbx) => (made = pbx),
    });
    assert.deepEqual(run1.report.reasons, [
      "seat_leg_remains",
      "pbx_resources_remain",
      "seat_got_no_bye",
    ]);
    assert.equal(run1.seat.cleanup.left_behind.length, 1);
  });

  test("an ACK after the failure", async (t) => {
    broken(t, PbxGateway, "activateHumanHandoffMedia", (original) => {
      return async function (...args) {
        await original.apply(this, args);
        return true;
      };
    });
    const run1 = await failingCall(t, "relay_lost");
    // The API believes it. So it does not give the caller back to the AI, and
    // the caller is left with nobody.
    assert.deepEqual(run1.report.reasons, [
      "media_ack_after_failure",
      "published_as_connected",
      "caller_did_not_hear_ai",
      "no_ai_packets",
      "ai_did_not_hear_caller",
    ]);
  });
});
